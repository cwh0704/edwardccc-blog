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

测试集群从 23.x 升到 25.x 之后，原来一个两秒左右的看板查询变成了十几秒。第一反应是升级引入了回归，排查下来却发现查询本身写了 `toStartOfDay(ts) = ...`，只是新版本默认合并与线程配置变了，把原本就不健康的写法暴露了出来。借这次升级把近两年 ClickHouse 的几个新特性和调优要点重新梳理了一遍，记录在这里。

<!-- more -->

## JSON 类型：从运行时解析到列式子列

早些年存半结构化数据，常见做法是用 `String` 存 JSON，再用 `JSONExtractString`、`JSONExtractInt` 在查询里解析，或者拆成 `Map` 和 `Nested`。前者每次查询都要解析整段文本，后者要求结构相对固定。新的 `JSON` 类型允许直接声明 JSON 列，常用路径会被物化成独立的子列，动态出现的路径单独存放，读取 `props.page` 这种字段时只扫描对应子列。

```sql
CREATE TABLE events
(
  ts    DateTime,
  uid   UInt64,
  props JSON
)
ENGINE = MergeTree
ORDER BY (ts, uid);

INSERT INTO events VALUES
  (now(), 1001, '{"page":"home","source":{"channel":"app"},"price":9.9}');

SELECT props.page AS page,
       props.source.channel AS channel,
       toFloat64(props.price) AS price
FROM events
WHERE props.page = 'home'
  AND ts >= now() - INTERVAL 1 DAY;
```

早期版本需要在会话或服务配置里打开实验开关，25.x 之后状态逐步稳定，具体参数名以 `system.settings` 里看到的为准。使用时要警惕动态路径失控：如果业务把用户 ID、时间戳拼进 key，JSON 会膨胀出成千上万个子列，元数据和 merge 开销反而超过原来的 String 方案。写入前最好约束 key 的集合，或对高基数部分单独拆列。

## 并行副本、投影与轻量更新

**并行副本（parallel replicas）** 解决的是“单条查询扫描能力受限于单个节点”的问题。ReplicatedMergeTree 的每个分片有多副本时，可以让多个副本共同承担同一条查询的扫描，最后汇总部分聚合结果。它适合扫描量大、过滤后结果小的分析查询；如果 join 或聚合状态很大，节点间传输会吃掉收益。这个能力默认关闭，开启前要确认副本间版本一致，并用真实查询做对比，不要直接按文档里的最大并行度配置。

```sql
SELECT toStartOfHour(ts) AS h, count() AS cnt
FROM events
WHERE ts >= now() - INTERVAL 7 DAY
GROUP BY h
ORDER BY h
SETTINGS max_parallel_replicas = 4;
```

**投影（projection）** 相当于在同一个 part 内维护一份按另一种排序或预聚合的数据副本。例如日志表主排序是 `(ts, uid)`，但报表总按 `page` 聚合，可以给表加一个投影，优化器在选择读取路径时会自动匹配。

```sql
ALTER TABLE events
  ADD PROJECTION p_page_hour (SELECT props.page, toStartOfHour(ts) AS h, count() GROUP BY props.page, h);

ALTER TABLE events MATERIALIZE PROJECTION p_page_hour;
```

投影会带来成倍的存储和写入开销，`MATERIALIZE` 在大表上也是一次很重的后台任务，适合维度固定、查询模式集中的表，不建议当作万能索引给每张表都加。

**轻量更新与删除** 是另一个变化。`DELETE FROM ... WHERE ...` 走的是轻量删除，写入一条删除标记，查询时过滤掉；`UPDATE ... SET ... WHERE ...` 在 24.x 之后也逐步可用，底层通过 patch part 记录变更。它比早期的 `ALTER TABLE ... UPDATE` 异步 mutation 轻得多，但本质仍是批量写入模型上的补丁：更新越频繁，patch part 越多，查询需要合并的版本就越多。点查和逐行更新依然不要交给 ClickHouse。

## 慢查询案例：先看索引，再谈参数

回到开头那个查询，原始写法大概是这样：

```sql
SELECT count(DISTINCT uid)
FROM events
WHERE toStartOfDay(ts) = '2025-07-01'
  AND props.page = 'home';
```

问题有两个。一是对排序键 `ts` 包了函数，主键索引无法定位 granule，只能整分区扫描；二是在新版本下，`props.page` 这种过滤如果放在 `WHERE` 里，不会在读取最早期生效，而 `PREWHERE` 可以先读这一稀疏列，再按过滤后的行读取其他列。改写后：

```sql
SELECT count(DISTINCT uid)
FROM events
PREWHERE props.page = 'home'
WHERE ts >= '2025-07-01 00:00:00'
  AND ts <  '2025-07-02 00:00:00';
```

调优时我固定看三个入口：`EXPLAIN indexes = 1` 看选中的 granule 比例；`system.query_log` 看 `read_rows`、`read_bytes`、`query_duration_ms` 和 ProfileEvents 里哪一步耗时；`system.parts` 看分区下 active part 数量是否异常。`uniqExact` 在高基数下内存占用很大，若看板接受千分之几误差，可以改用 `uniq`，或建一张 `AggregatingMergeTree` 物化视图存 `uniqState`，查询时合并 `uniqMerge`。但物化视图一旦加了过滤条件，写入路径也会变重，要连同写入吞吐一起评估。

## 升级与边界

新特性好用，但升级时最容易忽略的是默认行为和设置项变化。我现在的做法是先在测试集群用真实查询回放，对比 `system.query_log` 里的扫描行数和耗时，再灰度切流量；升级期间关注 merge 队列和 patch part 堆积。分区设计上也不要因为支持了新类型就违背老原则：按高基数字段（比如 uid）做分区会让分区数量暴涨，元数据加载变慢，按天或按月分区配合合理的 ORDER BY 才是基本盘。
