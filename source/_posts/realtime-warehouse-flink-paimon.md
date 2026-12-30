---
title: "实时数仓进阶：Flink + Paimon 流式湖仓"
date: 2024-11-23 20:14:00
description: "用 Flink 写入 Paimon 主键表搭建 ODS 与 DWD 分层，拆解 LSM 合并、局部更新、流式读取及后台压缩机制，分析小文件、数据乱序和快照保留等实践约束。"
categories:
  - 大数据
tags:
  - 实时数仓
  - Paimon
cover: /img/covers/realtime-warehouse-flink-paimon.svg
---

Kafka 接 Flink，再写入 ClickHouse 或 Doris，是实时数仓的一类查询链路。明细行级更新、历史回溯和多引擎共读需要单独设计。Apache Paimon 将列式文件存放在 HDFS 或对象存储上，以 LSM 组织主键表，Flink 可持续写入，也可从快照流式读取。

示例采用 Paimon 0.8 与 Flink 1.19，将订单主题分为 ODS 和 DWD。接入同时检查合并语义、文件治理与下游流读，不能仅以 connector 成功连接作为验收结果。

<!-- more -->

## 主键表在存储上是什么样

Paimon 表由 schema、snapshot、manifest 和数据文件组成。每提交一次 checkpoint 就产生一个新 snapshot，snapshot 指向一批 manifest，manifest 再列出本次涉及的数据文件。append 表只是不断追加文件；主键表则按照主键或 `bucket-key` 的哈希分到 bucket，每个 bucket 内部是一棵 LSM 树。

需要先明确 bucket 的两种模式。Paimon 的 `bucket` 默认值是 `-1`，即动态 bucket 模式：写入时按到达顺序分配 bucket，并维护一份 key 到 bucket 的哈希索引，支持自动扩桶，但索引占用内存，而且同一分区只允许一个写作业，连单独拆出的 compaction 作业都不支持。

生产上更常见的是显式指定 `bucket = N` 的固定 bucket 模式，bucket 数与写入并行度、单桶数据量直接相关，行为可预期，也方便独立 compaction。bucket 太少会变成热点，太多则每个文件都很小，需要按数据量和并发来估算。

流式写入时，数据先进入内存写缓冲，checkpoint 或缓冲写满时 flush 成有序的 sorted run。一个 bucket 下可能同时存在多个 sorted run，读取时要在内存里做多路归并；后台 compaction 再把多个 run 合成更大的文件，减少读放大。同一条主键的多次更新由 sequence 字段或写入顺序决定谁生效。

Flink 的 checkpoint 和 Paimon 的两阶段提交共同管理作业恢复，作业从 checkpoint 恢复时能保证端到端 exactly-once。

弄清这层结构后，几个主要参数的作用就很直接：`bucket` 决定并行读写的粒度和单桶数据量，`merge-engine` 决定同主键记录怎么合并，`changelog-producer` 决定下游能读到什么样的变更流，compaction 跟不上，查询就会越来越慢。

## 用 Flink SQL 搭 ODS 和 DWD

ODS 层保留 binlog 明细，以订单号为主键去重，记录完整的订单字段；DWD 层要把订单流和履约流拼成一张宽表，两边字段不同、到达顺序也不同，适合用 partial-update 合并引擎。建表时明确 bucket、合并引擎和序列组参数，并与订单流、履约流的字段范围一起检查。

```sql
CREATE CATALOG paimon WITH (
  'type' = 'paimon',
  'warehouse' = 's3://lakehouse/paimon'
);
USE CATALOG paimon;

CREATE TABLE IF NOT EXISTS ods_order_binlog (
  order_id   BIGINT,
  user_id    BIGINT,
  amount     DECIMAL(18, 2),
  status     STRING,
  pay_time   TIMESTAMP(3),
  updated_at TIMESTAMP(3),
  ts_ms      BIGINT,
  PRIMARY KEY (order_id) NOT ENFORCED
) WITH (
  'bucket' = '4',
  'merge-engine' = 'deduplicate',
  'sequence.field' = 'ts_ms',
  'changelog-producer' = 'input',
  'snapshot.time-retained' = '7 d'
);

CREATE TABLE IF NOT EXISTS dwd_order_wide (
  order_id      BIGINT,
  user_id       BIGINT,
  amount        DECIMAL(18, 2),
  status        STRING,
  pay_time      TIMESTAMP(3),
  delivery_city STRING,
  g_order       BIGINT,
  g_delivery    BIGINT,
  PRIMARY KEY (order_id) NOT ENFORCED
) WITH (
  'bucket' = '8',
  'merge-engine' = 'partial-update',
  'fields.g_order.sequence-group' = 'user_id,amount,status,pay_time',
  'fields.g_delivery.sequence-group' = 'delivery_city',
  'changelog-producer' = 'lookup',
  'snapshot.num-retained.min' = '20',
  'target-file-size' = '256 mb'
);
```

ODS 的输入本身是完整行，用 deduplicate 加 `sequence.field` 就够了；binlog 自带的 `ts_ms` 可以区分同一主键多次变更的先后。DWD 的变更来自两条流：订单流只带订单字段和 `g_order`，履约流只带 `delivery_city` 和 `g_delivery`，其余列留 NULL，主键都是 `order_id`。

履约流可以先有一张结构类似的 ODS 主键表 `ods_delivery_binlog(order_id, city, updated_ms)`，这里不重复展开。

```sql
INSERT INTO dwd_order_wide
  (order_id, user_id, amount, status, pay_time, g_order)
SELECT order_id, user_id, amount, status, pay_time, ts_ms
FROM ods_order_binlog;

INSERT INTO dwd_order_wide
  (order_id, delivery_city, g_delivery)
SELECT order_id, city, updated_ms
FROM ods_delivery_binlog;
```

下游数据集市只需要增量变化，不想每次全量扫描，这时用流读并给消费者起个固定名字：

```sql
-- 首次启动读最新快照再追增量；集群禁用动态表选项时需先打开
-- table.dynamic-table-options.enabled
SELECT order_id, status, amount, delivery_city
FROM dwd_order_wide
/*+ OPTIONS('scan.mode' = 'latest-full', 'consumer-id' = 'mart_order_metric_1') */;
```

`scan.mode` 不指定时，流读默认会从最新快照开始，`latest-full` 只是把这一行为写明确；`latest` 则跳过初始快照直接追增量。启用 `consumer-id` 后，消费进度保存在表的文件系统里，重启作业可以从上次消费的下一个快照继续，不必依赖 Flink state；同时 Paimon 在清理快照时会考虑 consumer 依赖，避免删掉还没消费的快照。

反过来，长期下线的消费者如果不清掉，会一直阻止快照过期，需要配置 `consumer.expiration-time` 管理消费者文件的生命周期。

## 多流更新时的顺序、NULL 与 changelog

partial-update 的语义很直接：同一主键的多条记录合并时，非 NULL 字段覆盖旧值，NULL 表示“这一列这次没有更新”。由此带来几个容易忽略的问题。

乱序是最常见的问题。单流写入时，用全局 `sequence.field` 比较版本就能让旧数据被丢弃；但多条流同时更新一张 partial-update 表时，全局 sequence 字段本身也会被其他流的最新数据覆盖，导致比较基准错乱。Paimon 为此提供了 sequence group：每条流声明自己的序列字段，并绑定它负责的列组，合并时按组内序列独立判断新旧，NULL 序列表示该组不更新。上面的 DWD 表就是这样设计的，订单流和履约流互不干扰。

NULL 的另一个含义是“清空不了”。partial-update 把 NULL 当成未更新，如果业务上确实要把某个字段置空，靠写 NULL 做不到，得用额外标记，或者改成整行写入的 deduplicate 层重新生成记录。partial-update 默认也不接受 DELETE 记录，可以选择 `ignore-delete` 忽略删除，或用 sequence group 撤回部分列；更稳妥的做法是在 DWD 里显式维护 `is_deleted` 状态，让下游自己过滤。

另外 Flink SQL 写 Paimon 时建议把 `table.exec.sink.upsert-materialize` 设为 `NONE`，避免 sink 端的物化算子干扰乱序处理。

changelog 的搭配也有陷阱。partial-update 表用于流式查询时必须配合 `lookup` 或 `full-compaction` 的 changelog producer；`input` 虽然也能用，但只会把输入记录原样吐给下游，也就是缺少其他列的局部行，消费方没法还原完整记录。

要拿到完整前后值，通常选 `lookup`，由写入侧回查已有记录拼出完整 changelog，代价是每次写多一次查找，内存和磁盘缓存以及延迟都会上升；`full-compaction` 在全量合并时生成 changelog，写开销更低，但变更可见的延迟更大。选哪个取决于下游能接受多大的延迟，而不是单看写入吞吐。

## 小文件、compaction 与快照保留

流写产生小文件的原理很直接：每次 checkpoint 都会为每个 bucket 生成新的数据文件，checkpoint 间隔越短、写入并行度越高，文件数涨得越快。compaction 在后台异步执行，触发阈值由 `num-sorted-run.compaction-trigger` 控制，默认是 5 个 sorted run（包含 level0 文件和高层 run）；

sorted run 继续增多到 `num-sorted-run.stop-trigger`（默认触发值加 3）时会反压写入，所以 compaction 跟不上最终会表现为作业写入变慢，而不只是查询变慢。

实践里通常从几个参数入手：把 checkpoint 间隔从几秒放宽到 30 秒到 1 分钟，配合 `write-buffer-size`（默认 256 MB）让单次 flush 写入更多数据；`target-file-size` 默认是 128 MB，调大到 256 MB 可以减少文件数量和合并重写，调小则有利于点查和局部更新，按查询模式取舍；

如果写入吞吐很高，可以用 write-only 写入作业加独立的 compact 作业，把 compaction 拆出去给足资源，但注意动态 bucket 模式不支持这种拆法。监控上至少看三个指标：单表的文件数和平均文件大小、compaction 耗时与积压、snapshot 数量。Paimon 的系统表可以直接查询，例如 `SELECT * FROM dwd_order_wide$snapshots` 看快照历史，`$files` 看当前文件分布。

快照保留要和流读消费者一起考虑。`snapshot.num-retained.min` 默认 10，`snapshot.num-retained.max` 默认不设上限，`snapshot.time-retained` 默认 1 小时，三个条件共同决定旧快照何时清理；保留过短会导致耗时较长的批查询读不到文件，或没有 consumer-id 的流读重启时起点已被删除。

默认的同步过期在文件很多时可能拖慢提交，可以开启 `snapshot.expire.execution-mode=async`。带 consumer-id 的消费者会保护它依赖的快照，但配置 `consumer.expiration-time` 后，长时间失联的消费者文件被清理，作业重启时仍可能找不到起点，消费延迟告警同样需要。

## 接入生产前的取舍

Flink 加 Paimon 把流式写入、行级更新、批读和流读放进同一份列式文件里，省掉了同步到多个系统的链路，但代价也很具体：bucket 数和并发要匹配，多流更新要设计好序列组，partial-update 对 NULL 和 DELETE 的处理要提前约定，compaction 和小文件必须当成一等运维对象，快照保留要与下游消费者联动。上线验收需同时覆盖桶与并发、多流更新、NULL 与 DELETE 语义、文件合并和消费者快照依赖。

## 参考文档

- [Apache Paimon 0.8 — Primary Key Table Overview](https://paimon.apache.org/docs/0.8/primary-key-table/overview/)
- [Apache Paimon 0.8 — Partial Update Merge Engine](https://paimon.apache.org/docs/0.8/primary-key-table/merge-engine/partial-update/)
- [Apache Paimon 0.8 — Dedicated Compaction](https://paimon.apache.org/docs/0.8/maintenance/dedicated-compaction/)
- [Apache Paimon 0.8 — Data Distribution](https://paimon.apache.org/docs/0.8/primary-key-table/data-distribution/)
- [Ververica Blog — Apache Paimon: The Streaming Lakehouse](https://www.ververica.com/developers/apache-paimon-the-streaming-lakehouse)
