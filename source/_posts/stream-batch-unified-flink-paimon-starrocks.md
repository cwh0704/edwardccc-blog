---
title: "流批一体实践：Flink + Paimon + StarRocks"
date: 2026-07-07 22:42:00
description: "用 Paimon 统一流批存储、Flink 做增量计算、StarRocks 做查询服务。比较 Lambda 与 Kappa 的取舍，给出 Flink SQL 写入与 StarRocks 外部 Catalog、物化视图示例，以及小文件、回补与一致性的限制。"
categories:
  - 大数据
tags:
  - 流批一体
  - Paimon
cover: /img/covers/stream-batch-unified-flink-paimon-starrocks.svg
---

同一份交易指标，实时看板用 Flink 算一遍，离线报表用另一套任务再算一遍，两边口径总有细微差异，追下去往往是迟到数据、时间语义或去重逻辑不一致。流批一体的常见做法是让明细事实只存一份：Flink 流式写入 Paimon，批任务读 Paimon 回补，StarRocks 对外提供查询服务。

<!-- more -->

## Paimon 作为统一中间层

Paimon 是基于 LSM 树的湖存储格式，主键表天然支持更新和删除，能从 MySQL binlog 这类 CDC 流持续合并；同一张表既能被 Flink 流读，也能被批作业全量读，还能生成 changelog 给下游。它正好替代“实时链路写 Kafka 和 ClickHouse、离线链路写 Hive”的双份存储，而且在有状态更新和回补上省事得多。代价是它并不是消息队列：大量下游任务高频流读同一张表会产生读放大，更新和去重也依赖 compaction 维护。

架构上可以分成三层：Paimon 存 ODS、DWD 明细并保留快照，Flink 同时承担流式和批量计算，StarRocks 做高并发查询与服务层。Lambda 架构的批层和流层代码分开，逻辑和资源都翻倍；Kappa 架构靠重放日志解决历史，但长周期重算成本高，日志保留也很贵。用湖存储做统一中间层的折中在于：流和批写同一套 SQL，需要重算时从快照批量读，平时增量流读。Kafka 仍然适合做低延迟事件总线和上游解耦，不需要为了流批一体把它删掉。

## 写入链路：Flink SQL 写 Paimon

CDC 数据进入 Paimon 主键表时，要关注三件事：bucket 数决定并行读写和文件数量，merge engine 决定更新方式，changelog producer 决定下游能否流式消费到变化。`changelog-producer` 有几种模式：`none` 默认不额外生成完整 changelog；`input` 要求上游本身提供完整 before/after 记录，成本最低；`lookup` 在写入或 compaction 时回查旧值生成 `-U/+U`，适合上游只有 upsert 的场景，但会增加查找开销；`full-compaction` 则在全量合并后输出差异，延迟更高。StarRocks 外部 Catalog 读取的是当前快照，并不消费 changelog，真正需要完整 changelog 的是下游 Flink 流任务。

```sql
CREATE CATALOG paimon_unified WITH (
  'type' = 'paimon',
  'metastore' = 'filesystem',
  'warehouse' = 's3://lakehouse/unified-warehouse'
);
USE CATALOG paimon_unified;

CREATE DATABASE IF NOT EXISTS dwd;
USE dwd;

CREATE TABLE dwd_orders (
  order_id BIGINT,
  tenant_id BIGINT,
  amount DECIMAL(18, 2),
  status STRING,
  updated_at TIMESTAMP(3),
  PRIMARY KEY (order_id) NOT ENFORCED
) WITH (
  'bucket' = '4',
  'merge-engine' = 'deduplicate',
  'changelog-producer' = 'input',      -- CDC 上游带完整变更时最省
  'sequence.field' = 'updated_at',
  'snapshot.time-retained' = '7 d'
);

INSERT INTO dwd_orders
SELECT order_id, tenant_id, amount, status, updated_at
FROM mysql_orders_cdc;
```

用 S3 作为 warehouse 时还要在 Flink 配置里补 `s3.endpoint`、访问密钥和 path-style 等文件系统参数，示例省略了这些连接配置。`sequence.field` 用于在乱序时决定哪条更新生效，业务时间 `updated_at` 可能受时钟回拨或同秒多更影响，能拿到 binlog 位点或单调序列号时优先用序列号。如果是多张业务表拼一张宽表，可以用 `partial-update` 合并引擎，让同主键记录只更新非空字段，但要注意它和 changelog producer、删除语义之间存在版本相关的兼容限制，上线前用目标版本验证。

## 查询服务：StarRocks 怎么接

StarRocks 从 3.1 起支持 Paimon 外部 Catalog，可以直接查询 Paimon 表而无需导入数据，也支持通过 Catalog 把结果 `INSERT INTO` 到 StarRocks 内表；通过 Catalog 不能反过来删除或修改 Paimon 数据。直查适合低频、探索式或对新鲜度要求高的查询，异步物化视图适合固定看板和高并发聚合，或者由 Flink 直接把热点结果写入 StarRocks 主键表。

```sql
-- StarRocks：挂载 Paimon catalog（S3 使用实例 Profile 鉴权时的写法）
CREATE EXTERNAL CATALOG paimon_catalog
PROPERTIES (
  "type" = "paimon",
  "paimon.catalog.type" = "filesystem",
  "paimon.catalog.warehouse" = "s3://lakehouse/unified-warehouse",
  "aws.s3.use_instance_profile" = "true",
  "aws.s3.endpoint" = "https://s3.us-west-2.amazonaws.com"
);

-- 外部表不支持数据变化自动触发刷新，只能按固定间隔或手动刷新
CREATE MATERIALIZED VIEW mv_tenant_daily
REFRESH ASYNC EVERY (INTERVAL 5 MINUTE)
AS
SELECT tenant_id, date_trunc('day', updated_at) AS dt,
       count(DISTINCT order_id) AS order_cnt,
       sum(amount) AS gmv
FROM paimon_catalog.dwd.dwd_orders
WHERE status = 'PAID'
GROUP BY tenant_id, date_trunc('day', updated_at);
```

使用 IAM 用户密钥时把 `use_instance_profile` 设为 `false` 并补上 access key 与 secret key；MinIO 这类 S3 兼容存储还要开启 path style 访问。外部表物化视图的查询改写需要显式开启，并且只支持定时或手动刷新；Paimon 表如果是分区表，StarRocks 可以按分区识别变更做增量刷新，前提是物化视图的分区键包含在基表分区里，否则每次都是全量刷新。示例里的 Paimon 表没有分区，生产上通常按天分区并在主键里带上分区键，再让物化视图按 `dt` 分区。还要明确新鲜度预期：Paimon 流写入的可见性受 Flink checkpoint 间隔影响，StarRocks 物化视图又是异步刷新，端到端延迟往往是分钟级；业务要求秒级且高并发时，热点聚合结果通常还是由 Flink 直接写 StarRocks 主键表更合适，Paimon 负责明细与回补。StarRocks 的 Flink 连接器可以基于 checkpoint 做事务性写入，具体语义取决于版本和配置，主键幂等可以兜底一部分重复。

## 小文件、回补与一致性限制

小文件与 compaction 是流写入最先遇到的问题。bucket 太少会成为写入瓶颈，太多又增加小文件。Paimon 靠异步 compaction 合并，必须监控 compaction 积压，必要时单独提交 compaction 作业，或者用 Flink 1.19 及以上版本的 ``CALL sys.compact(`table` => 'dwd.dwd_orders');`` 手动触发，否则查询会越来越慢。

回补和在线任务切换要衔接好。批读快照回补后切回流读取，最好让流任务从同一快照启动，例如设置 `scan.mode = 'from-snapshot'` 和 `scan.snapshot-id`，或使用 `from-snapshot-full` 先读全量快照再继续追增量；Flink 侧从 savepoint 恢复，避免重复或漏算。

Schema 演进方面，加列通常可行，改名、改类型和改分区键限制更多；下游消费方和 StarRocks 外部 Catalog 会缓存元数据，变更后要刷新元数据缓存并验证默认值、可空性。

Exactly-once 也有适用边界。Paimon 与 Flink checkpoint 绑定提供两阶段提交，写入 Paimon 本身可以做到精确一次；外部系统如 StarRocks 是否端到端一致取决于 sink 实现和主键幂等，不能默认成立；上游 MySQL CDC 还要留意 binlog 保留时间和位点恢复。

成本上，保留多天快照和 changelog 会显著增加存储，按需设置 `snapshot.time-retained` 和分区过期；把 Paimon 当消息队列让很多任务高频流读，也要评估读放大和对象存储请求费用。

流批一体不是让一个组件包打天下：Kafka 继续做低延迟总线，Paimon 承担可更新的事实存储和快照回补，Flink 承担统一计算语义，StarRocks 承担服务化查询。按延迟和成本把数据分到合适的一层，比强行让所有链路走同一引擎更稳。

## 参考文档

- [Apache Paimon Documentation — Primary Key Table Overview](https://paimon.apache.org/docs/1.0/primary-key-table/overview/)
- [Apache Paimon Documentation — CDC Ingestion Overview](https://paimon.apache.org/docs/1.0/cdc-ingestion/overview/)
- [StarRocks Documentation — Paimon catalog](https://docs.starrocks.io/docs/data_source/catalog/paimon_catalog/)
- [StarRocks Documentation — Asynchronous materialized views](https://docs.starrocks.io/docs/using_starrocks/async_mv/Materialized_view/)
- [Alibaba Cloud Community — Using Apache Paimon + StarRocks High-speed Batch and Streaming Lakehouse Analysis](https://www.alibabacloud.com/blog/using-apache-paimon-%2B-starrocks-high-speed-batch-and-streaming-lakehouse-analysis_601103)
