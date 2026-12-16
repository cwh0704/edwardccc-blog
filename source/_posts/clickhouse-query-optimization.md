---
title: "ClickHouse 查询优化：索引、分区与物化视图"
date: 2021-04-24 20:16:00
description: "从一条按订单号点查却扫完整个分区的慢 SQL 出发，分析 ClickHouse 稀疏主键索引与跳数索引的适用边界，讲清 PREWHERE、物化视图配合 AggregatingMergeTree 的用法和排查清单。"
categories:
  - 大数据
tags:
  - ClickHouse
  - 性能优化
cover: /img/covers/clickhouse-query-optimization.svg
---

在 ClickHouse 上按订单号查一条明细，八秒还没返回，而那个月的数据量并不夸张。看 `system.query_log` 里的 `read_rows`，居然等于整月行数——`order_no` 不在排序键里，查询只能把分区里的每个 granule 全扫一遍。ClickHouse 的主键索引是稀疏索引，不是 MySQL 那种对任意列都能用的 B+Tree，优化思路必须换一套。

<!-- more -->

## 主键索引与分区裁剪

ClickHouse 的 MergeTree 主键索引只在排序键上生效，而且是每隔 `index_granularity` 行（默认 8192 行）记录一条 mark 的稀疏索引。查询过滤条件必须能匹配排序键的前缀，才能有效缩小要读的 granule 范围；只过滤排序键靠后的列、前面的列没有条件时，索引帮助有限。所以建表时 `ORDER BY` 的列顺序比索引本身更重要：把高频等值过滤列放前面，范围过滤列放后面。

分区裁剪是另一个免费的加速点，前提是 WHERE 中直接出现分区键的过滤条件，且没有被函数包裹。按月分区的表如果查 `toYYYYMM(event_time) = 202104`，对 `event_time` 上的表达式不会触发分区裁剪，应该写成时间范围条件。另外，用 `system.parts` 和 `system.query_log` 可以验证实际读取的数据量和 part 状态：

```sql
SELECT partition, count() AS parts, sum(rows) AS rows,
       formatReadableSize(sum(bytes_on_disk)) AS disk_size
FROM system.parts
WHERE table = 'events' AND active
GROUP BY partition
ORDER BY partition;

-- 查最近慢查询的扫描放大情况
SELECT query_duration_ms, read_rows, result_rows,
       formatReadableSize(read_bytes) AS read_size, query
FROM system.query_log
WHERE type = 'QueryFinish' AND event_date = today()
ORDER BY query_duration_ms DESC
LIMIT 5;
```

如果 `read_rows` 比 `result_rows` 大几个数量级，说明大部分时间在无效扫描，先考虑分区裁剪和排序键设计，再考虑加索引。

## 跳数索引（Data Skipping Index）

排序键之外的列，可以用跳数索引来减少数据块扫描。它不给每一行建索引，而是为每个 granule 或若干 granule 生成一个摘要，查询时判断哪些 granule 不可能满足条件并跳过。常见类型有：

- `minmax`：记录 granule 内最小最大值，适合范围过滤；
- `set(N)`：记录低基数列的去重值（最多 N 个），适合枚举型列；
- `bloom_filter`：适合等值过滤，如订单号、用户 ID；
- `ngrambf_v1` / `tokenbf_v1`：适合文本模糊匹配，比如 `LIKE '%keyword%'`。

```sql
ALTER TABLE events
  ADD INDEX idx_order_no order_no TYPE bloom_filter(0.01) GRANULARITY 4,
  ADD INDEX idx_event_type event_type TYPE set(16) GRANULARITY 1;

-- 对已有历史数据物化索引
ALTER TABLE events MATERIALIZE INDEX idx_order_no;
```

跳数索引只能把扫描范围从“整个分区”缩小到“若干 granule”，不会变成真正的点查；高选择性的等值查询如果不在排序键中，与其加索引，不如评估是否值得调整排序键或建一张以该列为主键的投影表。`GRANULARITY` 越大索引越省空间，但每次跳过的范围也越粗；索引本身也会占用磁盘和内存，不要给低选择性列堆索引。

## PREWHERE 与物化视图

`PREWHERE` 是 ClickHouse 特有的过滤优化：先只读取过滤条件用到的列并筛掉不满足的行，再读取后续需要的列。对于过滤性强的查询，能显著减少读取的数据量。较新的版本里 `optimize_move_to_prewhere` 参数会自动把 WHERE 中合适的条件下移为 PREWHERE，如果版本里没开，可以手动写 PREWHERE 把高选择性、代价低的条件下移，但不要和 WHERE 混着写重复条件。

真正改变查询模式的工具是物化视图。ClickHouse 的物化视图不是定时刷新，而是插入触发器：源表有新 block 写入时，MV 的 SELECT 对这批数据执行并把结果写入目标表。配合 `AggregatingMergeTree` 和 `-State / -Merge` 组合器，可以把明细表的聚合结果实时维护出来：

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

使用时要注意三点：物化视图只对创建之后的新写入生效，历史数据需要单独跑一次 `INSERT SELECT` 回填；源表的更新或删除不会自动反映到物化视图，重算需要重建；JOIN 的物化视图只由主表触发，维表更新不会联动，这点和传统数仓里“定期刷新物化视图”的心智完全不同。

## 慢 SQL 排查清单

1. 看 `system.query_log` 的 `read_rows / result_rows`、`read_bytes` 和耗时，确认是否是扫描放大。
2. 检查分区键条件是否出现在 WHERE 中，且没有被函数包裹。
3. 检查过滤条件是否命中排序键前缀；必要时用 `EXPLAIN` 看索引使用情况。
4. 避免 `SELECT *`；大 ORDER BY、高基数 GROUP BY 可能触发内存限制，必要时调 `max_bytes_before_external_group_by` 让中间结果落盘。
5. 对高基数去重，考虑 `uniqCombined` 这类近似算法，在内存和精度之间取平衡。
6. 检查表的小 part 数量：`system.parts` 里 active part 过多时，合并压力和查询开销都会上升。
7. 分布式场景下确认过滤条件能下推到各 shard，跨 shard 聚合和去重尽量放在预聚合表里做。
