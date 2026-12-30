---
title: "Flink CDC 入门：MySQL 到数仓的实时同步"
date: 2023-09-21 12:31:00
description: "从 MySQL 二进制日志配置、Flink CDC 到下游 Kafka 写入，说明全量与增量快照的衔接原理，并整理表结构演化、检查点恢复与位点过期等故障场景。"
categories:
  - 大数据
tags:
  - Flink CDC
  - 实时同步
cover: /img/covers/flink-cdc-mysql-warehouse.svg
---

在 Flink CDC 2.x 之前，MySQL 到数仓的实时同步常见方案是 Canal 订阅 binlog 写 Kafka，再用 Flink 消费 Kafka 并补全字段。链路长、组件多，全量初始化还要另起一套同步工具。Flink CDC 2.x 把全量快照和增量 binlog 合并成一个 Source，用一个作业就能完成“先全量、再增量”的同步，部署和状态管理简单了不少。

实际跑起来时，问题往往集中在几处：连接 MySQL 报权限不足、全量阶段内存打满、上游加列导致作业失败。排查时需将这些现象分别关联到账号权限、快照读取方式和 schema 变更处理。这里以 Flink 1.17 搭配 Flink CDC 2.4 为例梳理配置、原理和恢复策略；2.3 及更早版本还不支持 Flink 1.17，升级前先核对版本矩阵。

<!-- more -->

## MySQL 侧的 binlog 与账号配置

Flink CDC 读取 MySQL 依赖 binlog，而且必须能拿到每一行变更前后的完整镜像。MySQL 侧至少有几个条件：开启 binlog，`binlog_format` 设为 `ROW`，`binlog_row_image` 设为 `FULL`（它是默认值，但被改过就会导致更新、删除事件缺列）；

要支持主从切换，开启 GTID，即 `gtid_mode=ON` 和 `enforce_gtid_consistency=ON`，从从库读取时还要 `log_slave_updates=ON`，保证从库也把同步来的变更写进自己的 binlog；binlog 保留时间要覆盖作业可能的最长停机时间。

同步账号需要 SELECT 读取快照、SHOW DATABASES 查看库表，以及 REPLICATION SLAVE 和 REPLICATION CLIENT 读取 binlog；关闭增量快照退回旧机制时才需要 RELOAD。Flink CDC 2.x 默认启用增量快照（`scan.incremental.snapshot.enabled=true`），快照阶段不加全局读锁。

```sql
-- MySQL 8.x 示例，my.cnf 中需已有 binlog_format=ROW、binlog_row_image=FULL
-- 建议同时配置 gtid_mode=ON、enforce_gtid_consistency=ON
CREATE USER 'cdc_reader'@'10.0.%' IDENTIFIED BY 'change-me';
GRANT SELECT, SHOW DATABASES, REPLICATION SLAVE, REPLICATION CLIENT
  ON *.* TO 'cdc_reader'@'10.0.%';
FLUSH PRIVILEGES;

SHOW VARIABLES WHERE Variable_name IN
  ('log_bin','binlog_format','binlog_row_image','gtid_mode',
   'enforce_gtid_consistency','binlog_expire_logs_seconds');
```

MySQL 8 默认认证插件是 `caching_sha2_password`，JDBC 驱动在没有 SSL 时可能报公钥相关的握手错误。处理方式有三种：给连接启用 SSL；在 Flink DDL 里通过 `'jdbc.properties.allowPublicKeyRetrieval' = 'true'`（必要时配合 `'jdbc.properties.useSSL' = 'false'`）让驱动获取公钥；或者在测试环境把账号认证方式改成兼容旧驱动的插件。

生产环境优先走 TLS，不要为了省事长期关闭 SSL 并放开公钥获取。排查这类问题时，日志里的异常提到 handshake，真正原因却在认证插件。

## 全量快照与增量 binlog 的衔接

Flink CDC 2.x 的无锁快照（incremental snapshot）不是简单地把表 `SELECT *` 一遍再切 binlog。它按主键把表切成若干 chunk，`scan.incremental.snapshot.chunk.size` 控制每个 chunk 的行数，默认 8096。

每个 chunk 的读取按“偏移信号”算法进行：先记录当前 binlog 位点作为 LOW，执行 `SELECT * FROM t WHERE id > chunk_low AND id <= chunk_high` 读出快照数据并缓冲，再记录一个 HIGH 位点，接着读取 LOW 到 HIGH 之间的 binlog 事件，按主键 upsert 进缓冲的数据，最后把这一块的结果发给下游。所有 chunk 读完后，Source 切换到单个 binlog reader，从已记录的位点继续消费增量。

这样既不锁表，也保证快照数据和增量变更的全局一致。

这解释了两个常见现象。快照阶段可以把并行度调大加速，每个并发读 chunk 的 reader 都需要独立的 `server-id`，所以 `server-id` 要写成范围且范围大小不小于并行度；进入增量阶段后，binlog 读取在单个任务里完成，继续调大并行度并不能线性提升增量吞吐。如果单库 binlog 流量很大，应该按表拆分作业。

另外，状态里保存了 chunk 进度和 binlog 位点，正确配置 checkpoint 是 exactly-once 的前提；没有 checkpoint，作业失败后只能从头再做快照。快照阶段默认每 1024 行拉一次（`scan.snapshot.fetch.size`），chunk 内部也能按块做 checkpoint，恢复时不用整表重来。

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
  'key.format' = 'json',
  'key.fields' = 'id',
  'format' = 'debezium-json'
);

INSERT INTO kafka_orders SELECT * FROM mysql_orders;
```

示例先落到 Kafka，再让下游 Flink 作业或 Routine Load 写进数仓。多一段 Kafka 换来的是源库读取和仓侧写入解耦，仓侧变更不影响 CDC 任务，也方便多个下游复用同一份变更流。

这里有两个容易忽略的点：Debezium JSON 格式下，Flink 无法把一条 UPDATE 的 before/after 合并成单个事件，会拆成一条删除（UPDATE_BEFORE）和一条插入（UPDATE_AFTER）写出去，下游消费时要能按主键回放并去重；

Kafka Sink 默认的投递语义是 `at-least-once`，要拿到端到端 exactly-once，需要开启 `'sink.delivery-guarantee' = 'exactly-once'` 并配置 `'sink.transactional-id-prefix'`，同时下游消费者设置 `isolation.level=read_committed`。如果下游本身支持按主键幂等写入，保持 at-least-once 往往更简单。

`server-id` 写成范围是为了让多个并发读快照的子任务各自占用一个 ID；如果和已有 Canal、DataX 等组件冲突，MySQL 会把其中一个连接踢掉，日志里会出现反复重连。

checkpoint 需要显式开启，间隔不能太长，否则恢复时要重放更多 binlog。Flink 1.17 的配置文件还是扁平的 key: value 形式（`conf/flink-conf.yaml`）：

```yaml
# conf/flink-conf.yaml
execution.checkpointing.interval: 30s
execution.checkpointing.mode: EXACTLY_ONCE
execution.checkpointing.timeout: 10min
execution.checkpointing.min-pause: 10s
state.backend.type: rocksdb
state.checkpoint-storage: filesystem
state.checkpoints.dir: hdfs:///flink/checkpoints/cdc-orders
```

## Schema 演化与故障恢复

Flink SQL 的表结构在 `CREATE TABLE` 时固定。Flink CDC 2.x 的 Source 可以解析 DDL，并在 DataStream API 中通过 `includeSchemaChanges(true)` 输出 schema 变更记录；输出形式由反序列化器决定，选择 JSON 形式时得到字符串。Flink SQL 不会据此自动改表结构：源表加列时，新列通常被当前 DDL 忽略，需要停作业修改 DDL，再从 savepoint 或 checkpoint 恢复；

删列、改列类型、改列名风险更高，可能在反序列化或写出阶段失败，很多场景下只能人工停作业、调整 DDL、重新启动并验证历史数据。比较稳妥的做法是：DDL 走变更流程，固定先改哪一侧的顺序，并保留从 savepoint 启动的脚本；下游是 Kafka 且格式为 debezium-json 时，新列会进入消息体，消费方需要提前兼容。

故障恢复主要看 checkpoint 里的状态和 binlog 是否还在。作业停机时间超过 `binlog_expire_logs_seconds`，重启时请求的位点已被清理，就会报错或无法从原位置继续。监控上除了看作业是否存活，还要看 checkpoint 时长、checkpoint 失败次数，以及 Source 的 `currentFetchEventTimeLag` 指标（从数据库提交到进入 Source 的时间差）来判断位点延迟。

还有几类情况容易出现误判。

没有主键的表要单独处理。增量快照默认按主键切分 chunk，2.4 开始支持无主键表，必须用 `scan.incremental.snapshot.chunk.key-column` 指定一个非空列作为切分键，否则增量快照会失败，只能关闭 `scan.incremental.snapshot.enabled` 退回旧快照机制。如果切分列本身会被更新，语义会退化为 at-least-once，下游需要按主键幂等处理；核心同步链路仍应尽量要求主键。

大事务和大表要先评估内存。单个大事务可能让 binlog 缓冲膨胀；全量阶段的 chunk size 和 `scan.snapshot.fetch.size` 过大同样会增加单次拉取的内存。全量 OOM 时先减小 chunk size、fetch size 并检查并行度，不要先加 TaskManager 内存。

`scan.startup.mode` 也容易用错。首次全量用默认的 `initial`；如果只想接增量，用 `latest-offset`，但之前的数据会全部跳过。还要注意从 savepoint/checkpoint 恢复时启动模式不再生效，以状态中的位点为准。

主库切换前要有预案。MySQL 主从切换后，如果新主的 GTID 集合与位点不能衔接，CDC 可能无法继续。开启 GTID、为集群配置 VIP 或 DNS 入口，并准备从 savepoint 重启和切换演练的预案；读从库时确认 `log_slave_updates` 已开启。

账号与连接相关的参数也要提前测试。`connect.max-retries`、`connection.pool.size` 这类参数在源库抖动时会起什么作用，需要通过演练确认，连接池和重试都要留出余量。

Flink CDC 将全量与增量读取放入同一任务，“全量 + 增量”的状态管理仍需单独验证。上线检查覆盖 MySQL 权限、binlog 保留期、checkpoint 间隔和 schema 变更流程，并以位点延迟、checkpoint 失败与恢复结果确认链路状态。

## 参考文档

- [Apache Flink CDC — MySQL CDC Connector](https://nightlies.apache.org/flink/flink-cdc-docs-stable/docs/connectors/flink-sources/mysql-cdc/)
- [Flink 1.17 Documentation — Checkpoints](https://nightlies.apache.org/flink/flink-docs-release-1.17/docs/ops/state/checkpoints/)
- [Flink 1.17 Documentation — Savepoints](https://nightlies.apache.org/flink/flink-docs-release-1.17/docs/ops/state/savepoints/)
- [Debezium Documentation — MySQL Connector](https://debezium.io/documentation/reference/stable/connectors/mysql.html)
- [Ververica Blog — The Release of Flink CDC v2.3](https://www.ververica.com/blog/the-release-of-flink-cdc-2-3)
