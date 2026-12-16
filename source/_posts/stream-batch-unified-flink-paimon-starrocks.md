---
title: "流批一体实践：Flink + Paimon + StarRocks"
date: 2026-07-07 22:42:00
description: "比较流批一体中Lambda与Kappa两种架构的取舍，给出Flink写Paimon、StarRocks物化视图的示例，讨论常见小文件、回补一致性、表结构演进与成本边界。"
categories:
  - 大数据
tags:
  - 流批一体
  - Paimon
cover: /img/covers/stream-batch-unified-flink-paimon-starrocks.svg
---

同一份交易指标，实时看板用 Flink 算一遍，离线报表用另一套任务再算一遍，两边口径总有细微差异，排查后发现是迟到数据、时间语义和去重逻辑不一致。为了少维护两套代码，我们把流处理链路改成 Flink 写 Paimon、批任务读 Paimon 回补、StarRocks 对外提供查询，也就是常说的流批一体组合。

<!-- more -->

## 为什么中间层选 Paimon

Paimon 是基于 LSM 树的湖存储格式，主键表天然支持更新和删除，能从 MySQL binlog 这类 CDC 流持续合并；同一张表既能被 Flink 流读，也能被批作业全量读，还能生成 changelog 给下游。这正好替代了「实时链路写 Kafka 和 ClickHouse、离线链路写 Hive」的双份存储。和只追加的日志型存储相比，它在有状态更新和回补上省事得多。

架构上我分成三层：Paimon 存 ODS、DWD 明细并保留快照，Flink 同时承担流式和批量计算，StarRocks 做高并发查询与服务层。Lambda 架构的批层和流层代码分开，资源翻倍；Kappa 架构靠重放日志解决历史，但长周期重算成本高。用湖存储做统一中间层的折中在于：流和批写同一套 SQL，需要重算时从快照批量读，平时增量流读。

## 写入链路：Flink SQL 写 Paimon

CDC 数据进入 Paimon 主键表时，要关注三件事：bucket 数决定并行读写和文件数量，merge engine 决定更新方式，changelog producer 决定下游能否流式消费到变化。下面的示例用去重合并，并开启 lookup changelog，让 StarRocks 或其他流任务能看到完整的 +I/-U/+U 记录。

```sql
CREATE CATALOG paimon WITH (
  'type' = 'paimon',
  'warehouse' = 's3://lakehouse/paimon'
);
USE CATALOG paimon;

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
  'changelog-producer' = 'lookup',
  'sequence.field' = 'updated_at',
  'snapshot.time-retained' = '7 d'
);

INSERT INTO dwd_orders
SELECT order_id, tenant_id, amount, status, updated_at
FROM mysql_orders_cdc;
```

如果是从多个业务表拼一张宽表，可以用 partial-update 合并引擎，指定各字段取最后非空值，避免每次更新都写全字段。但要注意 partial-update 要求同主键记录、字段类型一致，且序列字段用于处理乱序。

## 查询服务：StarRocks 怎么接

StarRocks 可以创建外部 Catalog 直接查询 Paimon 表，无需导入数据；也可以把结果通过 Flink 写入 StarRocks 内表，或者用异步物化视图按周期刷新热点指标。直查适合低频、探索式或对新鲜度要求高的查询，物化视图适合固定看板和高并发点查。

```sql
-- StarRocks：挂载 Paimon catalog 并建异步物化视图
CREATE EXTERNAL CATALOG paimon_catalog
PROPERTIES (
  "type" = "paimon",
  "paimon.catalog.type" = "filesystem",
  "paimon.catalog.warehouse" = "s3://lakehouse/paimon"
);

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

这里要明确新鲜度预期：流写入的可见性受 Flink checkpoint 间隔影响，StarRocks 物化视图又是异步刷新，端到端延迟可能是分钟级。如果业务要求秒级且高并发，热点聚合结果通常还是由 Flink 直接写入 StarRocks 主键表更合适，Paimon 负责明细与回补。

## 落地时的坑与取舍

- **小文件与 compaction**：流写入会产生大量小文件，bucket 太少会成为写入瓶颈，太多又增加小文件。Paimon 靠异步 compaction 合并，必须监控 compaction 积压，必要时用独立资源做 compaction，否则查询会越来越慢。
- **回补与在线任务切换**：批读快照回补后切回流读取，最好基于同一个快照启动流读并从 savepoint 恢复，否则容易重复或漏算。
- **Schema 演进**：加列通常可行，但下游消费者和 StarRocks 外部表有元数据缓存，变更后要刷新并验证默认值。
- **Exactly-once 的边界**：Paimon 与 Flink checkpoint 绑定提供两阶段提交，但外部系统（如 StarRocks 写入）是否端到端一致取决于 sink 实现和主键幂等，不能默认成立。
- **成本**：保留多天快照和 changelog 会显著增加存储，按需设置保留时间；把 Paimon 当消息队列高频流读也要评估读放大。

流批一体不是把 Kafka 删掉，而是让明细事实只存一份、计算语义尽量统一。Paimon 承担可更新的事实存储，Flink 承担同一套计算，StarRocks 承担服务化；三层各司其职，比让一个组件包打天下更稳。
