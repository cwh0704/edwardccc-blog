---
title: "实时数仓进阶：Flink + Paimon 流式湖仓"
date: 2024-11-23 20:14:00
description: "用 Flink 写入 Paimon 主键表搭建 ODS 与 DWD 分层，拆解 LSM 合并、局部更新、流式读取及后台压缩机制，分析小文件、数据乱序和快照保留等实践边界。"
categories:
  - 大数据
tags:
  - 实时数仓
  - Paimon
cover: /img/covers/realtime-warehouse-flink-paimon.svg
---

前两年做实时数仓，常见链路是 Kafka 接 Flink，结果写进 ClickHouse 或 Doris。查询快是快，但明细行级更新、历史回溯、多个引擎共读这几件事一直别扭。Apache Paimon 的思路不同：数据以列式文件放在 HDFS 或对象存储上，主键表用 LSM 结构组织，Flink 既能持续写入，也能从快照流式读取。今年用 Paimon 0.8 配 Flink 1.19，把一个订单主题改造成 ODS 加 DWD 两层，本来以为只是换个 connector，实际重点全在合并和文件治理上。

<!-- more -->

## 主键表在存储上是什么样

Paimon 表由 schema、snapshot、manifest 和数据文件组成。每提交一次 checkpoint 就产生一个新 snapshot，snapshot 指向一批 manifest，manifest 再列出本次涉及的数据文件。append 表只是不断追加文件；主键表则按照主键哈希分到固定数量的 bucket，每个 bucket 内部是一棵 LSM 树。

流式写入时，数据先进入内存写缓冲，checkpoint 或缓冲写满时 flush 成有序的 sorted run。一个 bucket 下可能同时存在多个 sorted run，读取时要在内存里做多路归并；后台的 compaction 再把多个 run 合成更大的文件，减少读放大。同一条主键的多次更新依靠 sequence 字段或写入顺序决定谁生效。Flink 的 checkpoint 和 Paimon 的两阶段提交绑在一起，所以作业从 checkpoint 恢复时能做到端到端 exactly-once，这一点和直接写外部库相比省掉了很多幂等补丁。

理解了这层结构，很多参数就不神秘了：bucket 决定并行读写的粒度和单桶数据量，bucket 太少会变成热点，太多则每个文件都很小；changelog-producer 决定下游能读到什么样的变更流；compaction 跟不上，查询就会越来越慢。

## 用 Flink SQL 搭 ODS 和 DWD

ODS 层保留 binlog 明细，以订单号为主键去重；DWD 层需要把订单流和履约流拼成一张宽表，两边字段不同、到达顺序也不同，正好用 partial-update 合并引擎。建表时把 bucket 和合并参数固定下来，比事后 ALTER 省心。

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
  update_ts     BIGINT,
  PRIMARY KEY (order_id) NOT ENFORCED
) WITH (
  'bucket' = '8',
  'merge-engine' = 'partial-update',
  'sequence.field' = 'update_ts',
  'changelog-producer' = 'lookup',
  'snapshot.num-retained.min' = '20',
  'target-file-size' = '256 mb'
);
```

ODS 的输入本身是完整行，用 deduplicate 加 sequence.field 就够了。DWD 则由两条流分别写入：订单流只带订单相关字段，履约流只带 delivery_city 等字段，其余列填 NULL，主键都是 order_id。

```sql
INSERT INTO dwd_order_wide
  (order_id, user_id, amount, status, pay_time, update_ts)
SELECT order_id, user_id, amount, status, pay_time, ts_ms
FROM ods_order_binlog;

INSERT INTO dwd_order_wide
  (order_id, delivery_city, update_ts)
SELECT order_id, city, updated_ms
FROM ods_delivery_binlog;
```

下游数据集市只需要增量变化，不想每次全量扫，这时用流读并给消费者起个固定名字：

```sql
SELECT order_id, status, amount, delivery_city
FROM dwd_order_wide
/*+ OPTIONS('scan.mode' = 'latest-full', 'consumer-id' = 'mart_order_metric_1') */;
```

首次启动按 latest-full 读全量快照再追增量；启用 consumer-id 后，Paimon 会为这个消费者保留它还没消费到的快照，避免重启时起点丢失。

## 局部更新的边界：顺序和 NULL

partial-update 的行为很好理解：同一主键的多条记录合并时，非 NULL 字段覆盖旧值。但这里有两个容易忽略的细节。

第一是乱序。没有 sequence.field 时，合并结果取决于 sorted run 的先后和到达顺序，上游补数或跨服务时钟不一致时，旧状态可能把新状态盖掉。所以两条流都必须带一个单调且业务可信的版本字段：数据库的 binlog 位点转出的时间戳、自增版本号或上游生成的 update_ts 都行，尽量不要用 Flink 处理时间。带 sequence.field 后，小于已合并版本的数据会被丢弃，这本身也带来一个边界：迟到的修正数据不会被采纳，需要修正时必须生成更大的版本号。

第二是 NULL。partial-update 把 NULL 当成“这一列没更新”，并不表示把旧值清空。如果业务上确实要把某个字段置空，靠写 NULL 是做不到的，得用额外标记或改成整行写入的 deduplicate 层重新生成记录。另外 partial-update 对 DELETE 的支持也有约束，删除整单最好在 DWD 里显式维护 is_deleted 状态，再让下游过滤。

还有一个搭配陷阱：partial-update 表如果把 changelog-producer 设成 input，下游收到的只是“局部字段变化”的变更，缺了其他列，消费方没法还原完整行。要让下游拿到完整前后值，通常选 lookup，由写入侧回查已有记录拼出完整 changelog；代价是每次写多一次查找、内存和延迟都会上升。如果下游只关心整点快照，用 full-compaction 换更低的写入开销也合理。这是我在本地把 input 配上 partial-update，结果下游维表关联全是空字段后总结出来的教训。

## 小文件、compaction 与快照保留

流写带来小文件的原理很直接：每次 checkpoint 都会为每个 bucket 生成新的数据文件，checkpoint 间隔越短、写入并行度越高，文件数涨得越快。compaction 是后台异步做的，触发条件由 num-sorted-run.compaction-trigger 等参数控制，默认在有多个 sorted run 时合并。写入作业本身如果 CPU 和 IO 已经吃紧，compaction 会延迟甚至积压，表现出来就是查询扫描文件数变多、延迟上升。

实践里有几个抓手：把 checkpoint 间隔从几秒放宽到 30 秒到 1 分钟，配合 write-buffer-size 让单次 flush 更厚；target-file-size 设到 128 MB 或 256 MB，避免默认值下文件过碎；如果写入吞吐很高，可以把 compaction 拆成独立作业，给足资源，让写入作业只负责 flush，不和 compaction 抢 checkpoint 时间。监控上至少看三个指标：单表文件数或平均文件大小、compaction 耗时和积压、snapshot 数量。Paimon 的系统表可以直接查 snapshots 和 files，我在本地就是盯着文件数随时间的曲线来调 checkpoint 周期的。

快照保留也需要和流读消费者一起算账。snapshot.num-retained.min、snapshot.num-retained.max 和 snapshot.time-retained 决定旧快照何时被清理。如果某个带 consumer-id 的流读作业停了很久，而它尚未消费的快照被过期清理，重启就可能找不到起点而失败。这种场景要么把消费过期时间调大，要么建立消费延迟告警，别等作业挂了才发现快照没了。

## 小结

Flink 加 Paimon 的价值不在于“又换了一个存储”，而在于把流式写入、行级更新、批读和流读放进同一份列式文件里，省掉了同步到多个系统的链路。但它不是免费的：bucket 数和并发要匹配，任何更新表都离不开可靠的 sequence 字段，partial-update 对 NULL 和 DELETE 的处理要提前约定，compaction 和小文件必须当成一等运维对象。把这些边界想清楚再加到生产链路里，比只跑通一个 demo 要重要得多。
