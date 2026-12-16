---
title: "Flink CDC 入门：MySQL 到数仓的实时同步"
date: 2023-09-21 12:31:00
description: "从 MySQL 二进制日志配置、Flink CDC 到下游 Kafka 写入，说明全量与增量快照的衔接原理，并总结表结构演化、检查点恢复与位点过期等故障场景。"
categories:
  - 大数据
tags:
  - Flink CDC
  - 实时同步
cover: /img/covers/flink-cdc-mysql-warehouse.svg
---

早年做 MySQL 到数仓的实时同步，常见方案是 Canal 订阅 binlog 写 Kafka，再用 Flink 消费 Kafka 并补全字段。链路长、组件多，全量初始化还要另起一套同步工具。Flink CDC 2.x 把全量快照和增量 binlog 合并成一个 Source，用一个作业就能完成“先全量、再增量”的同步，部署和状态管理简单了不少。

不过第一次跑起来并不顺利：先是连接 MySQL 报权限不足，接着全量阶段内存打满，后来又遇到上游加列导致作业失败。把这些问题归归类，其实都出在对 CDC Source 内部机制的理解不够。下面以 Flink 1.17 搭配 Flink CDC 2.3/2.4 为例，梳理配置、原理和恢复策略。

<!-- more -->

## MySQL 侧准备

Flink CDC 读取 MySQL 依赖 binlog，而且必须能拿到每一行变更前后的完整镜像。MySQL 侧至少要满足几个条件：开启 binlog，`binlog_format` 为 `ROW`，建议 `binlog_row_image` 为 `FULL`；如果要保证主从切换后位点可追踪，开启 GTID；binlog 保留时间要覆盖作业可能的最长停机时间。同步账号需要 SELECT 权限读取快照，并且需要 REPLICATION SLAVE 和 REPLICATION CLIENT 读取 binlog。

```sql
-- MySQL 8.x 示例，my.cnf 中需已有 binlog_format=ROW、gtid_mode=ON
CREATE USER 'cdc_reader'@'10.0.%' IDENTIFIED BY 'change-me';
GRANT SELECT, RELOAD, SHOW DATABASES, REPLICATION SLAVE, REPLICATION CLIENT
  ON *.* TO 'cdc_reader'@'10.0.%';
FLUSH PRIVILEGES;

SHOW VARIABLES WHERE Variable_name IN
  ('log_bin','binlog_format','binlog_row_image','gtid_mode','binlog_expire_logs_seconds');
```

MySQL 8 默认认证插件是 `caching_sha2_password`，老版本 Flink CDC 的 JDBC 驱动在没有 SSL 时可能报公钥相关错误，要么给连接启用 SSL，要么在 JDBC URL 上按要求配置公钥获取参数，或者为同步账号单独调整认证方式。这个小问题在本地测试环境里排查了很久，日志里的异常提到了 handshake，但真正原因在认证插件。

## 全量与增量是怎么衔接的

Flink CDC 2.x 的无锁快照（incremental snapshot）不是简单地把表 `SELECT *` 一遍再切 binlog。它按主键把表切成若干 chunk（通过 `scan.incremental.snapshot.chunk.size` 控制每个 chunk 的大致行数），记录切分边界对应的 binlog 位点；快照阶段并行读取各个 chunk，每读完一块就把该块的主键范围写入状态，同时过滤掉位点早于切分点的 binlog 事件。全部 chunk 读完后，Source 无缝切换到从低位点开始的 binlog 订阅，从而在不锁表的前提下得到一致的快照。

这解释了两个常见现象。第一，快照阶段可以把并行度调大加速，但进入增量阶段后，MySQL CDC Source 的 binlog 读取是单并发消费的，继续调大并行度并不能线性提升增量吞吐；如果单库流量很大，应该按表拆分作业或使用多库多表合并后按 key 分流。第二，状态里保存了 chunk 进度和 binlog 位点，因此正确配置 checkpoint 是 exactly-once 的前提。没有 checkpoint，作业失败后只能从头再做快照。

```sql
CREATE TABLE mysql_orders (
  id BIGINT,
  user_id BIGINT,
  amount DECIMAL(18, 2),
  status STRING,
  updated_at TIMESTAMP(3),
  PRIMARY KEY (id) NOT ENFORCED
) WITH (
  'connector' = 'mysql-cdc',
  'hostname' = '10.0.0.12',
  'port' = '3306',
  'username' = 'cdc_reader',
  'password' = 'change-me',
  'database-name' = 'shop',
  'table-name' = 'orders',
  'server-id' = '5401-5404',
  'scan.incremental.snapshot.chunk.size' = '50000'
);

CREATE TABLE kafka_orders (
  id BIGINT,
  user_id BIGINT,
  amount DECIMAL(18, 2),
  status STRING,
  updated_at TIMESTAMP(3),
  PRIMARY KEY (id) NOT ENFORCED
) WITH (
  'connector' = 'kafka',
  'topic' = 'ods_shop_orders',
  'properties.bootstrap.servers' = '10.0.0.30:9092',
  'format' = 'debezium-json'
);

INSERT INTO kafka_orders SELECT * FROM mysql_orders;
```

示例先落到 Kafka，再让下游 Flink 作业或 Routine Load 写进数仓。这样做多了一段 Kafka，但把源库读取和数据仓库写入解耦，仓侧变更不影响 CDC 任务，也方便多个下游复用同一份变更流。`server-id` 写成范围是为了让多个并发读快照的子任务各自占用一个 ID；如果和已有 Canal、DataX 等组件冲突，MySQL 会把其中一个连接踢掉，日志里会出现反复重连。

checkpoint 需要显式开启，间隔不能太长，否则恢复时要重放更多 binlog：

```yaml
execution:
  checkpointing:
    interval: 30s
    mode: EXACTLY_ONCE
    timeout: 10min
state:
  backend: rocksdb
  checkpoint-storage: filesystem
  checkpoints:
    dir: hdfs:///flink/checkpoints/cdc-orders
```

## Schema 演化与故障恢复

源表加列时，CDC Source 会解析 DDL 并把新 schema 更新到状态里。在 Flink SQL 场景下，如果下游 Sink 表结构没有同步变化，作业可能在写出时列数不匹配；下游是 Kafka 且格式为 debezium-json 时，新列会进入消息体，消费方需要兼容。删列、改列类型、改列名这些操作风险更高，很多 2.x 版本直接让作业失败，需要人工停作业、调整 DDL、从 savepoint 恢复。比较稳妥的做法是：DDL 走变更流程，先改源表还是先改下游要固定顺序，并保留从 savepoint 启动的脚本。

故障恢复主要看 checkpoint 里的状态和 binlog 是否还在。作业停机时间超过 `binlog_expire_logs_seconds`，重启时请求的位点已被清理，就会报错或出现数据缺失。监控上除了看作业是否存活，还要看 checkpoint 时长、checkpoint 失败次数和当前消费位点与 MySQL 最新位点的差距。

还有几个容易忽略的边界：

- **没有主键的表**：切分 chunk 依赖主键范围，无主键表只能整表作为一个块，快照无法并行，下游 upsert 也缺乏可靠键，尽量不要纳入核心同步链路。
- **大事务与大表**：单个事务过大可能撑爆 Source 内存，快照 chunk 过大同样会让单次拉取占用很多内存。全量阶段 OOM 时先减小 chunk size 并提高快照并行度，而不是先加 TaskManager 内存。
- **`scan.startup.mode` 的误用**：首次全量用默认的 initial；如果只想接增量，用 latest-offset，但这意味着之前的数据全部跳过。注意从 savepoint/checkpoint 恢复时，启动模式不再生效，以状态中的位点为准。
- **主库切换**：MySQL 主从切换后，如果新主的 GTID 集合与位点不能衔接，CDC 可能无法继续。生产上要准备好连接入口切换和从 savepoint 重启的预案，并验证切换演练流程。

Flink CDC 把 CDC 链路的门槛降低了很多，但“全量 + 增量”的状态比单纯的 binlog 消费更复杂。把 MySQL 权限和位点保留、checkpoint 间隔、schema 变更流程这三件事定清楚，再用监控盯住位点延迟，基本就能稳定跑起来。
