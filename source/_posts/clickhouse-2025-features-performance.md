---
title: "ClickHouse 2025 新特性与性能实践"
date: 2025-07-07 20:23:00
description: "梳理 ClickHouse 24.x 到 25.x 的 JSON 类型、并行副本、投影与轻量更新等特性，结合一个慢查询调优案例，总结升级和运维中需要留意的边界问题。"
categories:
  - 大数据
tags:
  - ClickHouse
  - 性能
cover: /img/covers/clickhouse-2025-features-performance.svg
---

从 23.x 升级到 25.x 的集群，脚本和依赖未必会出问题，倒是原来勉强能跑的查询在新版本和更大的数据量面前更容易变慢。一个典型例子是查询里写了 `toStartOfDay(ts) = ...`，把排序键包在函数里，数据量一上去就只能整分区扫描。借 25.x 的版本变化，把近两年几个值得关注的类型和性能特性，以及调优时实际用得上的排查入口重新梳理一遍。

<!-- more -->

## JSON 类型：从运行时解析到列式子列

早些年存半结构化数据，常见做法是用 `String` 存 JSON，再用 `JSONExtractString`、`JSONExtractInt` 在查询里解析，或者拆成 `Map` 和 `Nested`。前者每次查询都要解析整段文本，后者要求结构相对固定。新的 `JSON` 类型允许直接声明 JSON 列，常用路径会被物化成独立的子列，动态出现的路径单独存放，读取 `props.source.channel` 这种字段时只扫描对应子列。

版本节奏要留意：24.8 以 `allow_experimental_json_type` 引入实验版本，24.10 改名为 `enable_json_type`，25.3 起标记为生产可用并默认开启。更早的版本即使能建 JSON 列，也不建议直接上生产。声明时还可以写类型提示、限制动态路径数量或跳过不需要的路径，比如 `props JSON(max_dynamic_paths = 512, price Float64)`，这对控制元数据规模很有用：

```sql
CREATE TABLE events
(
  ts    DateTime,
  uid   UInt64,
  page  LowCardinality(String),
  props JSON
)
ENGINE = MergeTree
ORDER BY (ts, uid);

INSERT INTO events VALUES
  (now(), 1001, 'home', '{"source":{"channel":"app"},"price":9.9}');

SELECT page,
       props.source.channel AS channel,
       toFloat64(props.price) AS price
FROM events
WHERE page = 'home'
  AND ts >= now() - INTERVAL 1 DAY;
```

使用时要警惕动态路径失控：默认 `max_dynamic_paths` 是 1024，超过上限的路径会进入共享结构；如果业务把用户 ID、时间戳拼进 key，JSON 会膨胀出成千上万个子列，元数据和 merge 开销反而超过原来的 String 方案。写入前最好约束 key 的集合，或对高基数部分单独拆列。另外 JSON 列的写入比纯 String 慢，因为要拆分子列并做类型推断，写多读少的场景仍要权衡。

## 并行副本、投影与轻量更新

**并行副本（parallel replicas）** 解决的是“单条查询扫描能力受限于单个节点”的问题。ReplicatedMergeTree 的每个分片有多副本时，可以让多个副本共同承担同一条查询的扫描，最后汇总部分聚合结果。它适合扫描量大、过滤后结果小的分析查询；如果 join 或聚合状态很大，节点间传输会吃掉收益。这个能力默认关闭，开启需要同时满足几个条件：查询侧设置 `max_parallel_replicas` 和 `allow_experimental_parallel_reading_from_replicas = 1`（新版本也接受别名 `enable_parallel_replicas`），并指定 `cluster_for_parallel_replicas` 集群名；还需要开启新 analyzer。它不支持带 `FINAL` 的查询，和 projection 也不能同时使用，小查询或复杂 join 反而可能更慢，可以用 `parallel_replicas_min_number_of_rows_per_replica` 限制参与副本数。上线前要用真实查询对比：

```sql
SELECT toStartOfHour(ts) AS h, count() AS cnt
FROM events
WHERE ts >= now() - INTERVAL 7 DAY
GROUP BY h
ORDER BY h
SETTINGS max_parallel_replicas = 4,
         allow_experimental_parallel_reading_from_replicas = 1,
         cluster_for_parallel_replicas = 'events_cluster';
```

**投影（projection）** 相当于在同一个 part 内维护一份按另一种排序或预聚合的数据副本。例如日志表主排序是 `(ts, uid)`，但报表总按 `page` 聚合，可以给表加一个投影，优化器在选择读取路径时会自动匹配；是否使用由 `optimize_use_projections` 控制，默认开启，也可以在 `system.query_log` 的 `projections` 字段确认。新加的投影只对后续写入生效，历史数据要显式物化：

```sql
ALTER TABLE events
  ADD PROJECTION p_page_hour
  (SELECT page, toStartOfHour(ts) AS h, count() GROUP BY page, h);

ALTER TABLE events MATERIALIZE PROJECTION p_page_hour;
```

投影会带来成倍的存储和写入开销，`MATERIALIZE` 在大表上也是一次很重的后台任务（本质是 mutation），适合维度固定、查询模式集中的表，不建议当作万能索引给每张表都加。过滤条件或聚合表达式和投影定义对不上时，优化器也不会选它。

**轻量更新与删除** 是另一处变化。`DELETE FROM ... WHERE ...` 走的是轻量删除，相比早期 `ALTER TABLE ... DELETE` 重写整列便宜得多。25.x 系列开始引入基于 patch part 的轻量 `UPDATE ... SET ... WHERE ...`，只写变更行和变更列，查询时把 patch 应用到结果上，合并时再物理落盘。不过截至 25.x 它仍是实验特性，需要显式开启 `allow_experimental_lightweight_update`，并让表启用 block number 和 block offset 辅助列；而且 patch part 会让带更新的列无法使用跳过索引、带 patch 的表也无法使用投影，频繁的小更新还可能触发 too many parts。设计上它面向少量行修正（大约表数据量的百分之十以内），更新很频繁或范围很大时，还是应该用 `ALTER TABLE ... UPDATE`、重建分区或调整数据模型。点查和逐行更新依然不要交给 ClickHouse。

## 慢查询：先看索引，再谈参数

回到开头那个查询，原始写法大概是这样：

```sql
SELECT count(DISTINCT uid)
FROM events
WHERE toStartOfDay(ts) = '2025-07-01'
  AND page = 'home';
```

问题有两个。一是对排序键 `ts` 包了函数，主键索引无法定位 granule，只能扫更多分区；二是 `count(DISTINCT uid)` 在大基数下对应 `uniqExact`，内存占用不小。改写后：

```sql
SELECT count(DISTINCT uid)
FROM events
PREWHERE page = 'home'
WHERE ts >= '2025-07-01 00:00:00'
  AND ts <  '2025-07-02 00:00:00';
```

这里顺便纠正一个常见误解：ClickHouse 默认会开启 `optimize_move_to_prewhere`，自动把合适条件下的过滤从 `WHERE` 挪到 `PREWHERE`，并按列大小或统计信息排顺序，所以并不是只有手写 `PREWHERE` 才会提前过滤。显式写 `PREWHERE` 主要是为了控制过滤顺序，在自动搬移没选中或表达式较复杂时确保先读小列；是否生效可以用 `EXPLAIN PLAN actions = 1` 看 Prewhere info 确认。

调优时我固定看三个入口：`EXPLAIN indexes = 1` 看选中的 granule 比例和用了哪些索引；`system.query_log` 看 `read_rows`、`read_bytes`、`query_duration_ms` 和 ProfileEvents 里哪一步耗时；`system.parts` 看分区下 active part 数量是否异常、有没有大量小 part。`uniqExact` 若看板接受千分之几误差，可以改用 `uniq`，或建一张 `AggregatingMergeTree` 物化视图存 `uniqState`，查询时合并 `uniqMerge`。但物化视图的写入路径和过滤条件会增加写入开销，要连同写入吞吐一起评估；如果只是偶尔跑一次的分析查询，直接扫描原始表反而是更好的选择。

## 升级前核对默认值

新特性好用，但升级时最容易忽略的是默认行为和设置项变化。较稳妥的做法是先在测试集群用真实查询回放，对比 `system.query_log` 里的扫描行数和耗时，再灰度切流量；升级期间关注 merge 队列、patch part 和 mutation 堆积，滚动升级时可以用 `compatibility` 设置临时贴近旧版本默认值，但不要长期依赖它。新类型和新语法也要看生态工具版本，客户端驱动、ORM 和备份工具未必第一时间适配 JSON 子列或新设置项。

分区设计还是原来那套原则，不要因为支持了新类型就去打破：按高基数字段（比如 uid）做分区会让分区数量暴涨，元数据加载变慢，按天或按月分区配合合理的 ORDER BY 才是基本盘。评估一个特性是否值得开启时，先问它优化的是扫描、合并还是写入路径，再看自己的瓶颈在哪一侧；不加区分地打开所有新开关，往往只是把问题从查询延迟转移到后台合并和存储空间上。

## 参考文档

- [JSON Data Type — ClickHouse Documentation](https://clickhouse.com/docs/reference/data-types/newjson)
- [Projections — ClickHouse Documentation](https://clickhouse.com/docs/concepts/features/projections/projections)
- [UPDATE (Lightweight Updates) — ClickHouse Documentation](https://clickhouse.com/docs/reference/statements/update)
- [Parallel replicas — ClickHouse Documentation](https://clickhouse.com/docs/products/cloud/features/infrastructure/parallel-replicas)
- [How we built a new powerful JSON data type for ClickHouse — ClickHouse Blog](https://clickhouse.com/blog/a-new-powerful-json-data-type-for-clickhouse)
- [Altinity Stable Build for ClickHouse 25.3 — Altinity Documentation](https://docs.altinity.com/releasenotes/altinity-stable-release-notes/25.3/)
