---
title: "实时数仓 2025：Flink CDC + Paimon + StarRocks"
date: 2025-06-13 12:33:00
description: "串起变更数据捕获入湖、湖表主键合并与列式分析库查询服务，讨论分层建模、回撤语义、一致性与常见运维坑点。"
categories:
  - 大数据
tags:
  - 实时数仓
  - StarRocks
cover: /img/covers/realtime-warehouse-2025-flink-paimon-starrocks.svg
---

之前做实时报表用的是典型的 Lambda 架构：离线链路 T+1 跑批出结果，实时链路用 Flink 消费 binlog 写进 OLAP 数据库，两条链路各自维护业务口径。某次退款状态回写后，实时大屏的成交额比离线报表多了几万，排查了一下午才发现实时 SQL 少处理了一种回撤。口径分裂和双份维护的痛点促使我们转向流批一体的湖仓方案：MySQL CDC 入 Paimon，Flink 做分层计算，StarRocks 负责查询服务。

<!-- more -->

## 架构：一份数据，分层计算，统一服务

整体链路可以概括为：MySQL 业务库通过 Flink CDC 以全量加增量的方式同步到对象存储上的 Paimon ODS 层；Flink 作业从 ODS 消费变更，清洗、维表关联后写入 DWD 明细表，再按主题聚合出 DWS 汇总表；查询侧用 StarRocks 的 Paimon External Catalog 直接查询湖上表，或者把高频访问的 DWS 指标同步到 StarRocks 本地主键表里做加速。

这个分层和传统数仓一致，区别在于每层都是可更新的表而不是一次性分区文件。ODS 保留源库的变更流，可以按主键合并成最新状态；DWD 基于业务主键做去重和维度补充；DWS 做聚合。Paimon 以主键表（Primary Key Table）为核心，底层是 LSM 结构，写入先落内存缓冲和 sorted run，读取时按主键合并，后台通过 compaction 合并文件。分区一般按业务日期 `dt`，分桶按主键或高基数列，`bucket-key` 设得好可以避免数据倾斜和单桶过大的问题。

湖上数据由一份存储承担，离线回溯和实时查询看到的是同一份明细，口径统一的问题从根上少了。但“一份存储”不等于“一份服务”，StarRocks 直接查湖和同步到本地表之间仍然有取舍，后面会细说。

## Flink CDC 与回撤语义

Flink CDC 3.x 提供了 YAML 形式的整库同步 pipeline，配置好源库连接、目标 Paimon 仓库和路由规则就能跑，比起以前手写 DataStream 作业省了不少代码。一个简化示例如下：

```yaml
source:
  type: mysql
  name: mysql-orders
  hostname: 10.0.0.10
  port: 3306
  username: cdc_user
  password: ${MYSQL_PASSWORD}
  tables: app\.orders, app\.refunds
  server-id: 5400-5404
  server-time-zone: Asia/Shanghai

sink:
  type: paimon
  name: paimon-ods
  warehouse: s3://lakehouse/warehouse
  database: ods

pipeline:
  name: mysql-to-paimon
  parallelism: 4
  route:
    - source-table: app\.orders
      sink-table: ods.ods_orders
    - source-table: app\.refunds
      sink-table: ods.ods_refunds
```

目标 Paimon 表可以提前按主键和分区建好，也可以让 pipeline 根据源表结构自动建表，具体行为随版本而异，生产里我倾向于提前建表并固定参数，避免隐式 schema 变化带来意外。Flink CDC 会先做一致性快照读，再切换 binlog 增量，全程依赖 Flink checkpoint 与 Paimon 的两阶段提交实现端到端一致性；checkpoint 间隔决定了数据可见延迟，也影响小文件数量。

这里必须理解变更语义。MySQL binlog 里的更新在 Flink 中是回撤流：`+I` 插入、`-U` 更新前、`+U` 更新后、`-D` 删除。Paimon 主键表会把同一主键的变更按顺序合并成最新状态，DWD 写入主键表时不需要自己拼回撤逻辑；但如果下游是 append-only 的汇总表，就必须显式处理 `-U/-D`，否则旧值会残留在聚合结果里。比如订单从“已支付”改为“已退款”，按状态分组的计数如果不支持更新，两组数字都会错。DWD 表的 DDL 也和普通 Hive 表不同：

```sql
CREATE TABLE dwd.dwd_orders (
  order_id BIGINT,
  user_id BIGINT,
  status STRING,
  pay_amount DECIMAL(12, 2),
  updated_at TIMESTAMP(3),
  PRIMARY KEY (order_id) NOT ENFORCED
) PARTITIONED BY (dt STRING)
WITH (
  'bucket' = '16',
  'bucket-key' = 'order_id',
  'changelog-producer' = 'lookup',
  'snapshot.time-retained' = '3d'
);
```

`changelog-producer` 设成 `lookup` 时，Paimon 会在读取时按需生成完整变更日志，适合下游 Flink 消费变更；不需要产生 changelog 的查询场景可以保持默认，减少后台合并压力。多个流都要补全同一张宽表的不同列时，可以考虑 Paimon 的部分更新（partial-update）合并引擎，但同一条记录不同字段的乱序覆盖问题需要设计好 sequence 字段，否则会出现旧值覆盖新值。

## StarRocks：湖上查询与本地加速

StarRocks 适合做面向 BI 和高并发的查询层。通过 External Catalog 可以直接查 Paimon 表，下面是一个示例，实际认证和 endpoint 配置按环境替换：

```sql
CREATE EXTERNAL CATALOG paimon_catalog
PROPERTIES (
  "type" = "paimon",
  "paimon.catalog.type" = "filesystem",
  "paimon.catalog.warehouse" = "s3://lakehouse/warehouse",
  "aws.s3.access_key" = "${S3_KEY}",
  "aws.s3.secret_key" = "${S3_SECRET}",
  "aws.s3.endpoint" = "http://10.0.0.10:9000"
);

SET CATALOG paimon_catalog;
SELECT dt, count(*) AS orders, sum(pay_amount) AS gmv
FROM ods.ods_orders
WHERE dt >= '2025-06-01'
GROUP BY dt;
```

直查湖上有几个优点：没有双写一致性问题，明细和汇总同源，回溯历史分区方便。但每次查询都要经过元数据解析、对象存储读取和解压，对高并发、低延迟的看板不够友好。所以我会按访问模式分层：明细排查、临时分析、低频报表直接查 Paimon；高频核心指标同步到 StarRocks 的主键表，并建好分区、前缀索引和本地物化视图。也可以把维度表和热点分区缓存到本地磁盘，减少重复读取对象存储。较新的 StarRocks 3.x 版本已经支持为部分湖格式建异步物化视图，但支持范围和刷新行为随版本差异较大，采用前需要在自己用的版本上验证，保守做法仍然是落在本地表上做加速。

如果选择同步到 StarRocks，必须面对一致性问题：Flink 写入 Paimon 和写入 StarRocks 是两套 sink，除非显式保证事务对齐，否则故障恢复时可能一边成功一边失败。使用 Flink StarRocks Connector 时，依托 checkpoint 的两阶段提交可以提高一致性，但要开启 checkpoint 并接受相应的可见性延迟，还要做好分区级对账。若团队没有强低延迟需求，直接查 Paimon、减少一条双写链路，往往更省心。

## 踩坑与运维要点

第一，小文件和 compaction 压力。高频 checkpoint 写入 Paimon 会产生大量小文件，后台 compaction 跟不上时查询和写入都会变慢，需要根据吞吐调整写入缓冲和 checkpoint 间隔，并监控待合并文件数和 compaction 耗时。第二，快照过期与回溯。`snapshot.time-retained` 设置过短，想回到几天前状态时发现快照已经没了；设得太长又会让存储和元数据膨胀，按业务回溯要求取平衡。第三，binlog 保留时间。大表全量快照可能持续数小时，MySQL 的 binlog 保留时长短于快照耗时，CDC 作业中断后就无法从断点续传，启动前要核对 binlog 过期配置。第四，Schema 演进。源库加列、改类型会经过 CDC 传到 Paimon，但 StarRocks 外部 catalog 的元数据有缓存，需要刷新或重新加载才能看到新列；重命名和删列属于高风险操作，要按变更窗口处理。第五，时区一致性。MySQL 的 server time zone、Flink 作业时区、StarRocks 会话时区和分区 `dt` 的计算规则必须统一，否则跨天数据的归属会差一小时。第六，查询优化。外部表查询务必带上分区条件，避免 `select *`，大表 join 尽量先过滤再关联，小维表放广播侧，同时监控分桶倾斜和 tablet 数量。把这些问题纳入日常巡检，这套 Flink CDC + Paimon + StarRocks 的链路才能稳定支撑实时分析。
