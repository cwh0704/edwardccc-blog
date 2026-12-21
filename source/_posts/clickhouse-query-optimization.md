---
title: "ClickHouse 查询优化：索引、分区与物化视图"
date: 2021-04-24 20:16:00
description: "从按订单号点查却扫完整个分区的慢查询出发，分析 ClickHouse 稀疏主键索引与跳数索引的适用边界，讲清分区裁剪、PREWHERE、物化视图配合 AggregatingMergeTree 的用法和排查步骤。"
categories:
  - 大数据
tags:
  - ClickHouse
  - 性能优化
cover: /img/covers/clickhouse-query-optimization.svg
---

在 ClickHouse 上按订单号查一条明细，有时要几秒甚至更久，而那个月的数据量并不夸张。看 `system.query_log` 里的 `read_rows` 会发现它接近整月行数：`order_no` 不在排序键里，查询只能把分区里的每个 granule 都扫一遍。ClickHouse 的主键索引是稀疏索引，和 MySQL 那种对任意列都能用的 B+Tree 不是一回事，优化思路也要换一套。

<!-- more -->

## 主键索引与分区裁剪

ClickHouse 的 MergeTree 主键索引只在排序键上生效，而且每隔 `index_granularity` 行（默认 8192 行，同时受 `index_granularity_bytes` 限制）才记录一条 mark。查询过滤条件必须能匹配排序键的前缀，才能有效缩小要读的 granule 范围；只过滤排序键靠后的列、前面的列没有条件时，索引帮助有限。所以建表时 `ORDER BY` 的列顺序比索引本身更重要：把高频等值过滤列放前面，范围过滤列放后面。

分区裁剪看的是分区键表达式，和排序键索引是两套独立的剪枝。按月分区 `PARTITION BY toYYYYMM(event_date)` 时，最稳妥的写法是直接给分区列一个半开区间：

```sql
SELECT ...
FROM events
WHERE event_date >= '2021-04-01'
  AND event_date < '2021-05-01'
  AND shop_id = 1001;
```

ClickHouse 能利用 `toYYYYMM` 的单调性把 `event_date` 范围映射到分区，也能识别与分区表达式完全一致的 `toYYYYMM(event_date) = 202104`。但如果分区键是 `event_date`，条件却写成 `toYYYYMM(event_time) = 202104` 或外面套了更复杂的函数，优化器不一定能推导出区间，只能扫描所有分区。另外，分区是按月还是按天要看单分区数据量，分区过多会让查询计划和文件句柄的开销变大。

验证实际读取的数据量和 part 状态，靠 `system.parts` 和 `system.query_log` 最直接：

```sql
SELECT partition, count() AS parts, sum(rows) AS rows,
       formatReadableSize(sum(bytes_on_disk)) AS disk_size
FROM system.parts
WHERE table = 'events' AND active
GROUP BY partition
ORDER BY partition;

-- 刚跑完的查询还在日志缓冲区里，先刷一下
SYSTEM FLUSH LOGS;

SELECT query_duration_ms, read_rows, result_rows,
       formatReadableSize(read_bytes) AS read_size, query
FROM system.query_log
WHERE type = 'QueryFinish' AND event_date = today()
ORDER BY query_duration_ms DESC
LIMIT 5;
```

如果 `read_rows` 比 `result_rows` 大几个数量级，说明大部分时间在无效扫描，先考虑分区裁剪和排序键设计，再考虑加索引。调试时还可以开启 `force_index_by_date=1` 或 `force_primary_key=1`，条件无法用上对应索引时查询会直接抛异常；`EXPLAIN` 可以看查询计划里的读取步骤，条件写错导致索引或分区裁剪没生效时很容易暴露出来。

## 跳数索引（Data Skipping Index）

排序键之外的列可以用跳数索引减少数据块扫描。它不给每一行建索引，而是每个索引块记录一份摘要；索引块大小由 `GRANULARITY` 个 granule 组成，比如 `GRANULARITY 4` 覆盖 `4 × 8192` 行。常见类型有：

- `minmax`：记录块内最小值和最大值，适合范围过滤或有相关性的列；
- `set(N)`：记录块内最多 N 个去重值，适合块内基数不高的枚举列；如果块内去重值超过 N，集合为空，索引就失效了；
- `bloom_filter([fpr])`：适合等值、IN 过滤，如订单号、用户 ID，参数是误判率，默认 0.025；
- `ngrambf_v1`：按 n-gram 建 Bloom Filter，适合 `LIKE '%keyword%'` 这类子串匹配；
- `tokenbf_v1`：按非字母数字分隔出的 token 建 Bloom Filter，适合按整词检索，做不了词内子串匹配。

```sql
ALTER TABLE events
  ADD INDEX idx_order_no order_no TYPE bloom_filter(0.01) GRANULARITY 4,
  ADD INDEX idx_event_type event_type TYPE set(16) GRANULARITY 1;

-- 对已有历史数据物化索引；新写入的 part 会自动生成索引
ALTER TABLE events MATERIALIZE INDEX idx_order_no;
```

跳数索引只能把扫描范围从整个分区缩小到若干 granule，不会变成真正的点查；高选择性的等值查询如果不在排序键中，加索引能起作用，但更值得考虑的是调整排序键，或者为点查单独建一张以该列为主键的表。`GRANULARITY` 越大，索引文件越小，但每次能跳过的范围越粗；索引本身也占磁盘和内存，写入与合并时还要额外计算，不要给低选择性列堆索引。另外，`ADD INDEX` 只影响之后新写入的数据，历史数据必须执行 `MATERIALIZE INDEX` 才会生效。

## PREWHERE 与物化视图

`PREWHERE` 是 ClickHouse 特有的过滤优化：先只读取过滤条件用到的列并筛掉不满足的行，再读取后续需要的列。对于过滤性强、过滤列占比小的查询，能明显减少读取量。`optimize_move_to_prewhere` 默认开启，优化器会自动把 WHERE 中合适的条件下推为 PREWHERE；带 `FINAL`、复杂表达式或特定版本下自动下推可能失效，可以手工写 PREWHERE 把高选择性、代价低的条件下移，但不要在 PREWHERE 和 WHERE 里重复写同一个条件。

物化视图改变的是查询模式本身。ClickHouse 的物化视图不做定时刷新，它是个插入触发器：源表有新 block 写入时，对这批数据执行 MV 的 SELECT，并把结果写入目标表。配合 `AggregatingMergeTree` 和 `-State / -Merge` 组合器，可以把明细表的聚合结果实时维护出来：

```sql
CREATE TABLE gmv_by_shop_day (
    event_date Date,
    shop_id    UInt32,
    gmv        AggregateFunction(sum, Decimal(12, 2)),
    buyers     AggregateFunction(uniq, UInt64)
) ENGINE = AggregatingMergeTree
ORDER BY (event_date, shop_id);

CREATE MATERIALIZED VIEW mv_gmv_by_shop_day TO gmv_by_shop_day AS
SELECT event_date, shop_id,
       sumState(amount) AS gmv,
       uniqState(user_id) AS buyers
FROM events
GROUP BY event_date, shop_id;

-- 查询时用对应的 Merge 组合器合并中间状态
SELECT event_date, shop_id,
       sumMerge(gmv) AS gmv,
       uniqMerge(buyers) AS buyers
FROM gmv_by_shop_day
WHERE event_date = '2021-04-23'
GROUP BY event_date, shop_id;
```

使用时要注意几点：物化视图只对创建之后的新写入生效，历史数据需要单独跑一次 `INSERT SELECT` 回填；虽然 `CREATE MATERIALIZED VIEW ... POPULATE` 可以顺带导入存量数据，但导入期间的并发写入可能被漏掉，大表回填一般用独立的 `INSERT SELECT` 或直接写目标表。源表的更新或删除不会自动反映到物化视图，重算需要重建；带 JOIN 的物化视图只由主表（JOIN 左侧的表）的写入触发，维表更新不会联动，这和传统数仓里“定期刷新物化视图”的做法完全不同。此外，每个插入 block 都会同时写源表和 MV 目标表，物化视图多了会增加写入放大，只给确实高频的聚合建。

## 慢查询的排查顺序

1. 看 `system.query_log` 的 `read_rows / result_rows`、`read_bytes` 和耗时，确认是否是扫描放大；必要时先 `SYSTEM FLUSH LOGS`。
2. 检查分区键条件是否出现在 WHERE 中，能否被优化器映射到分区范围；优先写成分区列上的直接范围比较。
3. 检查过滤条件是否命中排序键前缀；用 `force_index_by_date`、`force_primary_key` 或 `EXPLAIN` 验证，确认不是条件漏写或套了多余函数。
4. 避免 `SELECT *`，只选需要的列；大 ORDER BY、高基数 GROUP BY 可能触发内存限制，必要时调 `max_bytes_before_external_group_by`、`max_bytes_before_external_sort` 让中间结果落盘，并把排序尽量对齐排序键以利用 `optimize_read_in_order`。
5. 对高基数去重，考虑 `uniqCombined` 这类近似算法，在内存和精度之间取平衡；确需精确去重时尽量先过滤再聚合。
6. 检查小 part 数量：`system.parts` 里 active part 过多时，合并压力和查询开销都会上升，排查写入方式是否过于零碎。
7. 分布式场景下确认过滤条件能下推到各分片，跨分片聚合和去重尽量放在预聚合表里做，避免 `uniqExact` 这类操作在发起节点汇总海量中间结果。

优化的顺序和读取路径一致：先让查询只读必要的分区和列，再让过滤尽早生效，跳数索引和物化视图放在后面，专门补足特定查询模式。

## 参考文档

- [ClickHouse Documentation — A Practical Introduction to Primary Indexes](https://clickhouse.com/docs/guides/clickhouse/data-modelling/sparse-primary-indexes)
- [ClickHouse Documentation — Understanding Data Skipping Indexes](https://clickhouse.com/docs/concepts/features/performance/skip-indexes/skipping-indexes)
- [ClickHouse Documentation — Materialized Views](https://clickhouse.com/docs/concepts/features/materialized-views)
- [ClickHouse Primary Keys (Altinity Blog)](https://altinity.com/blog/2017-11-27-clickhouse-primary-keys)
- [ClickHouse Materialized Views Illuminated, Part 1 (Altinity Blog)](https://altinity.com/blog/clickhouse-materialized-views-illuminated-part-1)
