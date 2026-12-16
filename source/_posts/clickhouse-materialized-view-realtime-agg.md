---
title: "ClickHouse 物化视图与实时聚合"
date: 2023-08-22 20:16:00
description: "拆解 ClickHouse 物化视图作为写入触发器的机制，结合状态列与合并树引擎设计实时指标聚合，并说明历史回填、去重和基数控制等边界。"
categories:
  - 大数据
tags:
  - ClickHouse
  - 物化视图
cover: /img/covers/clickhouse-materialized-view-realtime-agg.svg
---

按关系数据库的直觉，物化视图很容易被当成随查询刷新的缓存；在 ClickHouse 里建好之后却会发现，视图里只有建好之后写入的数据，之前灌进去的几百万行一条都没有。ClickHouse 的物化视图（Materialized View）是一个挂在源表上的 INSERT 触发器：只有新写入的数据块会触发它，历史数据它一概不管。

这个机制决定了它的用法：目标表、聚合状态列、写入批次和查询写法必须配套设计，否则很容易出现数据重复、状态没合并或者查询越用越慢。下面用一个事件指标表走一遍完整设计。

<!-- more -->

## 物化视图到底是什么：挂在源表上的写入触发器

ClickHouse 的 `CREATE MATERIALIZED VIEW mv TO target AS SELECT ... FROM source` 做三件事：注册一个对 source 表的监听，在每次 INSERT 产生新 block 时对该 block 执行 SELECT，把结果写入 target 表。整个过程不扫描 source 里已有的历史 part，所以查询物化视图得到的是“创建视图之后、经过聚合的数据”。这个写入发生在 INSERT 的同步路径里：目标表写不进去时，源表的 INSERT 也可能失败，所以目标表的可用性和磁盘空间要和源表一起监控。

如果希望包含历史数据，有两种做法。一是先 `INSERT INTO target SELECT ... FROM source` 回填，再创建物化视图；二是使用 `CREATE MATERIALIZED VIEW ... POPULATE`，它在创建时把现有数据按 SELECT 灌进目标表，但创建期间的并发写入可能漏掉，生产环境通常避免使用 POPULATE，改为手动回填。

物化视图有两种存储形态：写成 `TO target` 时数据写进指定的目标表，目标表可以自己选引擎；不写 TO 时 ClickHouse 会隐式创建一个内部表，Atomic 数据库引擎下名字是 `.inner_id.<uuid>`，旧一点的 Ordinary 引擎下是 `.inner.<视图名>`，这种形态你没法单独控制它的引擎和 TTL，排查问题也不直观。实践里更推荐总是显式建目标表再 `TO`。

## 用 AggregatingMergeTree 保存中间状态

实时指标通常是 PV、UV、金额汇总这类聚合，直接在明细表上每次 `GROUP BY` 也能算，但数据量一大延迟就上去了。更常见的做法是把聚合的中间状态存下来，让后台合并继续做部分聚合，查询时再合并结果。ClickHouse 用 `AggregateFunction` 列配合 `AggregatingMergeTree` 引擎实现这一点。

```sql
CREATE TABLE analytics.events (
    event_time DateTime,
    event_date Date,
    event_type LowCardinality(String),
    user_id UInt64,
    amount Decimal(18, 2)
) ENGINE = MergeTree
PARTITION BY toYYYYMMDD(event_date)
ORDER BY (event_date, event_type, event_time);

CREATE TABLE analytics.event_hourly (
    hour DateTime,
    event_type LowCardinality(String),
    pv AggregateFunction(count),
    uv AggregateFunction(uniq, UInt64),
    pay_amount AggregateFunction(sum, Decimal(18, 2))
) ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(hour)
ORDER BY (event_type, hour);

CREATE MATERIALIZED VIEW analytics.mv_event_hourly
TO analytics.event_hourly AS
SELECT
    toStartOfHour(event_time) AS hour,
    event_type,
    countState() AS pv,
    uniqState(user_id) AS uv,
    sumState(amount) AS pay_amount
FROM analytics.events
GROUP BY hour, event_type;
```

这里的关键是 `-State` 和 `-Merge` 两套组合器。写入时用 `countState`、`uniqState`、`sumState` 生成二进制中间状态，注意 `countState()` 不带参数，对应的列类型是 `AggregateFunction(count)`；查询时用对应的 `countMerge`、`uniqMerge`、`sumMerge` 把同一分组的多份状态合并，再 `GROUP BY`：

```sql
SELECT
    hour,
    event_type,
    countMerge(pv) AS pv,
    uniqMerge(uv) AS uv,
    sumMerge(pay_amount) AS pay_amount
FROM analytics.event_hourly
WHERE hour >= now() - INTERVAL 24 HOUR
GROUP BY hour, event_type
ORDER BY hour, event_type;
```

如果直接 `SELECT pv FROM event_hourly`，看到的是乱码一样的二进制状态，这是新手最常见的困惑。`AggregatingMergeTree` 在后台 part 合并时会把 ORDER BY 键相同的行聚合成一行并合并状态，但合并是异步的，查询前未合并的行仍然存在，所以查询侧必须用 `-Merge` 加 `GROUP BY` 才能得到正确结果。`SELECT ... FINAL` 也能在读取时合并，但会带来额外排序合并开销，做面板查询时直接写 `-Merge` 更可控。

`SummingMergeTree` 是另一条路：同键行的数值列直接求和，非数值列取哪一行的值不确定。它适合只有 sum 类指标、不涉及去重和分位数的场景，写入和查询都更简单，但遇到需要重算或去重语义的指标就不够用。`SimpleAggregateFunction(sum, UInt64)` 也能把简单累加的状态存成普通数值，比 `AggregateFunction` 更省更直观，但它覆盖不了 uniq、quantile 这类复杂状态。

## 实时指标表的设计要点

**粒度和基数先想清楚。** 物化视图按什么键分组，决定了目标表的行数和查询速度。按小时和事件类型聚合，一天每类只有 24 行；如果把 `user_id` 放进分组键，行数会膨胀到用户量级，等于把明细又存了一遍。UV 这类去重指标应该作为 `AggregateFunction(uniq, ...)` 状态存一列，而不是拉高分组粒度。需要区分几种去重函数的取舍：`uniq` 是近似算法，内部最多采样约 6.5 万个哈希值，内存很省，但高基数时误差会变大；`uniqExact` 才给出精确值，状态大小随基数线性增长，高基数下去重列会把内存和 merge 成本拉得很高；`uniqCombined` 用数组、哈希表和 HyperLogLog 组合，状态比 uniq 还小、精度通常更好，适合物化视图这种需要长期保存和反复合并状态的场景。基数特别大的场景（接近十亿以上）还要注意 `uniqCombined` 对非字符串类型用 32 位哈希，必要时换 `uniqCombined64` 或调整精度。

**写入批次影响状态碎片。** 每次 INSERT 产生一个 block，物化视图就按这个 block 算一次部分状态。应用如果逐条插入，会制造大量小 part 和大量待合并的状态，最终查询要合并的状态数量暴增。正确做法是在应用层或 Kafka 消费端攒批，每批几千到几万行再写入；也可以先落到一个 Buffer 或临时表，再定时搬运。

**回填顺序要想清楚。** 稳妥流程是先建目标表，用 `INSERT INTO target SELECT ... FROM source` 补齐历史数据，确认行数后再创建物化视图，此后只往源表写。如果先把视图建好，再通过向源表 INSERT 历史数据来回填，视图会把这些行自动写进目标表；此时若又执行一次 `INSERT INTO target SELECT ... FROM source`，同一批历史数据就会写两遍。万一已经重复，AggregatingMergeTree 的重复状态会把 PV 算成双倍，只能删对应分区重灌。

**更新和删除不会传播。** 源表上执行 `ALTER TABLE ... UPDATE/DELETE` 或 `TRUNCATE`，不会触发物化视图去修正目标表。事件类数据一般只追加，所以问题不大；如果源表存在状态更正，需要按小时重算并补写状态，或者保留可重放的明细表，设计一条能重算时间区间的补偿流程，不要指望源表 mutation 自动刷新聚合。

**视图定义变更也要规划。** 物化视图的 SELECT 逻辑改动通常需要删掉视图再重建，并补上中间时间段的数据；上线前把口径和维度定稳，保留原始明细表，后续重算才有依据。

## 什么时候用 SummingMergeTree，什么时候用组合器

如果指标只是计数和求和，且确定不需要去重和分位数，SummingMergeTree 的查询写法最接近普通表，运维人员也更容易理解。只要出现 UV、分位数、平均值这类不能靠简单求和合并的指标，就用 AggregatingMergeTree 配合对应组合器。平均值的坑单独提一下：不能先算小时平均值再对小时平均求平均，必须在状态里存 `avgState` 或者同时存 `sumState` 和 `countState`，查询时用 `avgMerge` 或相除得到正确结果。

```sql
SELECT
    event_type,
    sumMerge(pay_amount) / nullIf(countMerge(pv), 0) AS amount_per_event
FROM analytics.event_hourly
WHERE hour >= today() - 7
GROUP BY event_type;
```

日常排查时，可以用下面这条命令观察各表的 part 数量和未合并行数：

```sql
SELECT
    table,
    count() AS parts,
    sum(rows) AS rows,
    formatReadableSize(sum(bytes_on_disk)) AS disk
FROM system.parts
WHERE database = 'analytics' AND active
GROUP BY table;
```

如果物化视图目标表的 part 数持续上涨、`rows` 远大于预期的聚合行数，说明写入批次太碎或者后台合并跟不上，先查写入频率和分区数量，再考虑调整 `MergeTree` 合并参数。把物化视图当成一个需要自己维护状态的管道来设计，会比把它当成透明缓存少踩很多坑。

## 参考文档

- [ClickHouse Documentation — Incremental Materialized Views](https://clickhouse.com/docs/concepts/features/materialized-views/incremental-materialized-view)
- [ClickHouse Documentation — AggregatingMergeTree](https://clickhouse.com/docs/reference/engines/table-engines/mergetree-family/aggregatingmergetree)
- [ClickHouse Documentation — Aggregate Function Combinators](https://clickhouse.com/docs/reference/functions/aggregate-functions/combinators)
- [ClickHouse Blog — Using Materialized Views in ClickHouse](https://clickhouse.com/blog/using-materialized-views-in-clickhouse)
- [Altinity Blog — ClickHouse Materialized Views Illuminated, Part 2](https://altinity.com/blog/clickhouse-materialized-views-illuminated-part-2)
