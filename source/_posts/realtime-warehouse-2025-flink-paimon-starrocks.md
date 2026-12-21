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

实时报表常见的 Lambda 架构是离线链路 T+1 跑批出结果，实时链路用 Flink 消费 binlog 写进 OLAP 数据库，两条链路各自维护业务口径。口径一旦分裂，常见的结果就是大屏和离线报表对不上，排查时发现实时 SQL 少处理了一种回撤，或者维表关联的版本不一致。双份维护的痛点促使很多团队转向流批一体的湖仓方案：MySQL CDC 入 Paimon，Flink 做分层计算，StarRocks 负责查询服务。

<!-- more -->

## 整条链路怎么分层

整体链路可以概括为：MySQL 业务库通过 Flink CDC 以全量加增量的方式同步到对象存储上的 Paimon ODS 层；Flink 作业从 ODS 消费变更，清洗、维表关联后写入 DWD 明细表，再按主题聚合出 DWS 汇总表；查询侧用 StarRocks 的 Paimon External Catalog 直接查询湖上表，或者把高频访问的 DWS 指标同步到 StarRocks 本地主键表里做加速。

这个分层和传统数仓一致，区别在于每层都是可更新的表而不是一次性分区文件。ODS 保留源库的变更流，可以按主键合并成最新状态；DWD 基于业务主键做去重和维度补充；DWS 做聚合。Paimon 以主键表（Primary Key Table）为核心，底层是 LSM 结构，写入先落内存缓冲和 sorted run，读取时按主键合并，后台通过 compaction 合并文件。分区一般按业务日期 `dt`，分桶按主键或高基数列，`bucket-key` 设得好可以避免数据倾斜和单桶过大的问题。新版 Paimon 默认把 `bucket` 设为 -1 的动态分桶，需要维护主键到分区的映射，适合主键跨分区更新的场景；写入模式稳定、强调吞吐的表，多数还是显式设置固定桶数，并把分区字段纳入主键，避免跨分区 upsert 的额外开销。

湖上数据由一份存储承担，离线回溯和实时查询看到的是同一份明细，口径统一的问题从根上少了。但“一份存储”不等于“一份服务”，StarRocks 直接查湖和同步到本地表之间仍然有取舍，后面会细说。

## Flink CDC 与回撤语义

Flink CDC 3.x 提供了 YAML 形式的整库同步 pipeline，配置好源库连接、目标 Paimon 仓库和路由规则就能跑，比起以前手写 DataStream 作业省了不少代码。简化后的 pipeline 配置：

```yaml
source:
  type: mysql
  name: mysql-orders
  hostname: 10.0.0.10
  port: 3306
  username: cdc_user
  password: cdc_pass
  tables: 'app\.orders, app\.refunds'
  server-id: 5400-5404
  server-time-zone: Asia/Shanghai

sink:
  type: paimon
  name: paimon-ods
  catalog.properties.metastore: filesystem
  catalog.properties.warehouse: s3://lakehouse/warehouse

route:
  - source-table: 'app\.orders'
    sink-table: ods.ods_orders
  - source-table: 'app\.refunds'
    sink-table: ods.ods_refunds

pipeline:
  name: mysql-to-paimon
  parallelism: 4
```

这里的 `route` 是顶层配置，不放在 `pipeline` 下面；Paimon sink 的仓库地址通过 `catalog.properties.*` 传入。目标 Paimon 表可以提前按主键和分区建好，也可以让 pipeline 根据源表结构自动建表，并通过 `schema.change.behavior` 控制 schema 演进行为，具体默认值随版本而异；生产里倾向于提前建表并固定参数，避免隐式 schema 变化带来意外。Flink CDC 会先做一致性快照读，再切换 binlog 增量，全程依赖 Flink checkpoint 恢复。Flink CDC 的 Paimon pipeline connector 文档写的是 at-least-once 加主键表幂等写入，并不是严格的端到端 exactly-once；如果对一致性要求更高，可以对比 Flink SQL 的 Paimon connector 或带两阶段提交的写入方式，并在自己的版本上验证故障恢复行为。checkpoint 间隔决定了数据可见延迟，也影响小文件数量。

变更语义是这条链路上最容易弄错的地方。MySQL binlog 里的更新在 Flink 中是回撤流：`+I` 插入、`-U` 更新前、`+U` 更新后、`-D` 删除。Paimon 主键表会把同一主键的变更按顺序合并成最新状态，DWD 写入主键表时不需要自己拼回撤逻辑；但如果下游是 append-only 的汇总表，就必须显式处理 `-U/-D`，否则旧值会残留在聚合结果里。比如订单从“已支付”改为“已退款”，按状态分组的计数如果不支持更新，两组数字都会错。DWD 表的主键必须包含分区字段，否则会走跨分区更新，DDL 也和普通 Hive 表不同：

```sql
CREATE TABLE dwd.dwd_orders (
  order_id BIGINT,
  user_id BIGINT,
  status STRING,
  pay_amount DECIMAL(12, 2),
  updated_at TIMESTAMP(3),
  dt STRING,
  PRIMARY KEY (order_id, dt) NOT ENFORCED
) PARTITIONED BY (dt)
WITH (
  'bucket' = '16',
  'bucket-key' = 'order_id',
  'changelog-producer' = 'lookup',
  'snapshot.time-retained' = '3d'
);
```

`changelog-producer` 默认是 `none`，下游需要流读完整变更时设成 `lookup`，Paimon 会在读取时按需合并文件生成完整 changelog，适合继续喂给下游 Flink；如果上游输入本身就是完整 binlog，`input` 成本更低；`full-compaction` 延迟更高，适用于不需要分钟级延迟的场景。只给 BI 查询、没有流式下游消费的表可以保持 `none`，减少后台合并压力。多个流都要补全同一张宽表的不同列时，可以考虑 Paimon 的部分更新（`partial-update`）合并引擎，但同一条记录不同字段的乱序覆盖问题需要设计好 sequence 字段，否则会出现旧值覆盖新值。

## StarRocks：湖上查询与本地加速

StarRocks 适合做面向 BI 和高并发的查询层。通过 External Catalog 可以直接查 Paimon 表，连接兼容 S3 的 MinIO 风格存储时，External Catalog 可以这样建，认证和 endpoint 按环境替换：

```sql
CREATE EXTERNAL CATALOG paimon_catalog
PROPERTIES (
  "type" = "paimon",
  "paimon.catalog.type" = "filesystem",
  "paimon.catalog.warehouse" = "s3://lakehouse/warehouse",
  "aws.s3.use_instance_profile" = "false",
  "aws.s3.access_key" = "${S3_KEY}",
  "aws.s3.secret_key" = "${S3_SECRET}",
  "aws.s3.endpoint" = "http://10.0.0.10:9000",
  "aws.s3.enable_ssl" = "false",
  "aws.s3.enable_path_style_access" = "true"
);

SET CATALOG paimon_catalog;
SELECT dt, count(*) AS orders, sum(pay_amount) AS gmv
FROM ods.ods_orders
WHERE dt >= '2025-06-01'
GROUP BY dt;
```

Paimon catalog 在 StarRocks 里主要定位于查询，能否写入取决于版本，而且和本地表不是一回事。直查湖上有几个优点：没有双写一致性问题，明细和汇总同源，回溯历史分区方便。但每次查询都要经过元数据解析、对象存储读取和解压，对高并发、低延迟的看板不够友好。所以一般按访问模式分层：明细排查、临时分析、低频报表直接查 Paimon；高频核心指标同步到 StarRocks 的主键表，并建好分区、前缀索引和本地物化视图。也可以把维度表和热点分区缓存到本地磁盘，减少重复读取对象存储。较新的 StarRocks 3.x 版本已经支持为部分湖格式建异步物化视图，但支持范围和刷新行为随版本差异较大，采用前需要在自己用的版本上验证，保守做法仍然是落在本地表上做加速。

如果选择同步到 StarRocks，还要处理一致性问题：Flink 写入 Paimon 和写入 StarRocks 是两套 sink，除非显式保证事务对齐，否则故障恢复时可能一边成功一边失败。使用 Flink StarRocks Connector 时，`sink.semantic` 默认是 `at-least-once`，要获得 exactly-once 需要设为 `exactly-once` 并配合 checkpoint；该模式下数据只在 checkpoint 时刷写，延迟会受到 checkpoint 间隔影响，连接器 1.2.8 之后建议配置唯一的 `sink.label-prefix` 以便清理残留事务，还要注意 PREPARED 事务超时和 label 保留时间要覆盖作业停机时长。无论如何都要做好分区级对账。若团队没有强低延迟需求，直接查 Paimon、减少一条双写链路，往往更省心。

## 小文件、快照与 Schema 演进

小文件和 compaction 是首先要盯的运维问题。高频 checkpoint 写入 Paimon 会产生大量小文件，后台 compaction 跟不上时查询和写入都会变慢，需要根据吞吐调整写入缓冲和 checkpoint 间隔，并监控待合并文件数和 compaction 耗时。Paimon 的 LSM 还要关注写放大，分区过多或桶数过多都会放大 compaction 成本，桶数不要照抄模板，按数据量和并发写入量估算。

快照过期与回溯也需要平衡。`snapshot.time-retained` 设置过短，想回到几天前状态时发现快照已经没了；设得太长又会让存储和元数据膨胀，按业务回溯要求取平衡。binlog 保留时间同样关键：大表全量快照可能持续数小时，MySQL 的 binlog 保留时长短于快照耗时，CDC 作业中断后就无法从断点续传，启动前要核对 binlog 过期配置。

Schema 演进方面，源库加列、改类型会经过 CDC 传到 Paimon，但 StarRocks 外部 catalog 的元数据有缓存，需要刷新或重新加载才能看到新列；重命名和删列属于高风险操作，要按变更窗口处理。时区一致性也常被忽略：MySQL 的 server time zone、Flink 作业时区、StarRocks 会话时区和分区 `dt` 的计算规则必须统一，否则跨天数据的归属会差一小时。

查询侧优化的基本盘是外部表查询务必带上分区条件，避免 `select *`，大表 join 尽量先过滤再关联，小维表放广播侧，同时监控分桶倾斜和 tablet 数量；给 StarRocks 的本地表建好合适的前缀索引和分区裁剪。把这些检查项纳入日常巡检，这套 Flink CDC + Paimon + StarRocks 的链路才能稳定支撑实时分析。

## 参考文档

- [MySQL CDC — Apache Paimon Documentation](https://paimon.apache.org/docs/1.0/cdc-ingestion/mysql-cdc/)
- [Paimon catalog — StarRocks Documentation](https://docs.starrocks.io/docs/data_source/catalog/paimon_catalog/)
- [MySQL CDC Connector — Apache Flink CDC Documentation](https://nightlies.apache.org/flink/flink-cdc-docs-stable/docs/connectors/flink-sources/mysql-cdc/)
- [Using Apache Paimon + StarRocks High-speed Batch and Streaming Lakehouse Analysis — Alibaba Cloud Blog](https://www.alibabacloud.com/blog/using-apache-paimon-%2B-starrocks-high-speed-batch-and-streaming-lakehouse-analysis_601103)
- [Flink CDC 3.0: A Next-generation Real-time Data Integration Framework — Alibaba Cloud Blog](https://www.alibabacloud.com/blog/flink-cdc-3-0%EF%BD%9C-a-next-generation-real-time-data-integration-framework_601223)
