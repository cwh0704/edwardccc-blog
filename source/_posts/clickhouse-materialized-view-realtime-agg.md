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

第一次在 ClickHouse 里建物化视图时，我按传统数据库的理解以为它会自动把历史数据算进去。结果视图建好后查询只有最近几分钟的数据，之前灌进去的几百万行一条都没出现。后来才明白，ClickHouse 的物化视图（Materialized View）不是查询缓存，而是一个挂在源表上的 INSERT 触发器：只有新写入的数据块会触发它，历史数据它一概不管。

这个机制决定了它的用法：目标表、聚合状态列、写入批次和查询写法必须配套设计，否则很容易出现数据重复、状态没合并或者查询越用越慢。下面用一个事件指标表走一遍完整设计。

<!-- more -->

## 物化视图不是缓存，而是写入触发器

ClickHouse 的 `CREATE MATERIALIZED VIEW mv TO target AS SELECT ... FROM source` 做三件事：注册一个对 source 表的监听，在每次 INSERT 产生新 block 时对该 block 执行 SELECT，把结果写入 target 表。整个过程不扫描 source 里已有的历史 part，所以查询物化视图得到的是“创建视图之后、经过聚合的数据”。

如果希望包含历史数据，有两种做法。一是先 `INSERT INTO target SELECT ... FROM source` 回填，再创建物化视图；二是使用 `CREATE MATERIALIZED VIEW ... POPULATE`，它在创建时把现有数据灌进内部表，但期间如果有并发写入可能漏数据，官方也不推荐在生产使用 POPULATE。

物化视图有两种存储形态：写成 `TO target` 时数据写进指定的目标表，目标表可以自己选引擎；不写 TO 时 ClickHouse 会隐式创建一个 `.inner.` 前缀的内部表，这种形态你没法单独控制它的引擎和 TTL，排查问题也不直观。实践里我倾向于总是显式建目标表再 `TO`。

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

这里的关键是 `-State` 和 `-Merge` 两套组合器。写入时用 `countState`、`uniqState`、`sumState` 生成二进制中间状态，注意 `countState()` 不带参数；查询时用对应的 `countMerge`、`uniqMerge`、`sumMerge` 把同一分组的多份状态合并，再 `GROUP BY`：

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

如果直接 `SELECT pv FROM event_hourly`，看到的是乱码一样的二进制状态，这是新手最常见的困惑。`AggregatingMergeTree` 在后台 part 合并时会把 ORDER BY 键相同的行聚合成一行并合并状态，但合并是异步的，查询前未合并的行仍然存在，所以查询侧必须用 `-Merge` 加 `GROUP BY` 才能得到正确结果。

`SummingMergeTree` 是另一条路：同键行的数值列直接求和，非数值列取值不确定。它适合只有 sum 类指标、不涉及 distinct count 的场景，写入和查询都更简单，但遇到需要重算或去重的指标就不够用。

## 实时指标表的设计要点

**粒度和基数先想清楚。** 物化视图按什么键分组，决定了目标表的行数和查询速度。按小时和事件类型聚合，一天每类只有 24 行；如果把 `user_id` 放进分组键，行数会膨胀到用户量级，等于把明细又存了一遍。UV 这类去重指标应该作为 `AggregateFunction(uniq, ...)` 状态存一列，而不是拉高分组粒度。`uniq` 是精确去重，内存开销随基数增长；UV 很大且能接受约 1% 误差时，可以换成 `uniqCombined`，它的状态和解压开销都小得多。

**写入批次影响状态碎片。** 每次 INSERT 产生一个 block，物化视图就按这个 block 算一次部分状态。应用如果逐条插入，会制造大量小 part 和大量待合并的状态，最终查询要合并的状态数量暴增。正确做法是在应用层或 Kafka 消费端攒批，每批几千到几万行再写入；也可以先落到一个 Buffer 或临时表，再定时搬运。

**回填顺序不能反。** 正确流程是先建目标表，用 `INSERT INTO ... SELECT` 补齐历史数据，最后再创建物化视图。反过来先建视图再跑历史回填，历史数据会触发一次物化视图，接着你的回填又写一遍，数据直接翻倍。万一已经错了，AggregatingMergeTree 的重复状态会被算成双倍 PV，只能删分区重灌。

**更新和删除不会传播。** 源表上执行 `ALTER TABLE ... UPDATE/DELETE` 或 `TRUNCATE`，不会触发物化视图去修正目标表。事件类数据一般只追加，所以没问题；如果源表有状态更正，需要自己写补偿逻辑重算对应小时的聚合，或者改用 ReplacingMergeTree 等支持版本覆盖的引擎。

## 什么时候用 SummingMergeTree，什么时候用组合器

如果指标只是计数和求和，且确定不需要精确去重，SummingMergeTree 的查询写法最接近普通表，运维人员也更容易理解。只要出现 UV、分位数、平均值这类不能靠简单求和合并的指标，就用 AggregatingMergeTree 配合对应组合器。平均值的坑单独提一下：不能先算小时平均值再对小时平均求平均，必须在状态里存 `avgState` 或者同时存 `sumState` 和 `countState`，查询时用 `avgMerge` 或相除得到正确结果。

```sql
SELECT
    event_type,
    sumMerge(pay_amount) / nullIf(countMerge(pv), 0) AS amount_per_event
FROM analytics.event_hourly
WHERE hour >= today() - 7
GROUP BY event_type;
```

最后是一条日常排查用的命令，用来观察 part 数量和未合并行数：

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

如果物化视图目标表的 part 数持续上涨、`rows` 远大于预期的聚合行数，说明写入批次太碎或者后台合并跟不上，先查写入频率和分区数量，再考虑调整 `MergeTree` 合并参数。把物化视图当成一个需要自己维护状态的物化管道，会比把它当成魔法缓存少踩很多坑。
