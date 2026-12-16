---
title: "ClickHouse 入门：列式存储与 MergeTree"
date: 2021-04-08 20:45:00
description: "从聚合查询的扫描速度切入，讲解 ClickHouse 的列式存储、压缩与稀疏索引，梳理 MergeTree 的分区、排序键、后台合并，以及批量写入和更新删除的边界。"
categories:
  - 大数据
tags:
  - ClickHouse
  - OLAP
cover: /img/covers/clickhouse-mergetree-basics.svg
---

把几亿行明细表导入 ClickHouse，按天、按店铺做聚合往往几百毫秒就能返回，同样的查询在 MySQL 上要跑很久。快的原因不是某个黑科技，而是列式存储、高压缩比、稀疏主键索引和向量化执行共同作用的结果。但 ClickHouse 也有明确短板：不擅长单行点查，也不喜欢频繁的更新和删除。

<!-- more -->

## 列式存储与向量化执行

行式存储把一行的所有字段放在一起，适合按主键读写整行；列式存储把同一列的值连续存放，查询只读取涉及的列。分析型查询通常只用到宽表里的少数几列，列式存储能把 IO 量直接降一个数量级。更关键的是压缩：同一列数据类型一致、取值模式相似，LZ4、ZSTD 这类算法在列存上的压缩比远高于行存。ClickHouse 默认用 LZ4，建表时可以按列指定 `CODEC(ZSTD(3))` 之类的编码；枚举型字符串用 `LowCardinality(String)` 先做字典编码，能进一步缩小数据块。

读取时 ClickHouse 按列批量解码，配合向量化执行（对列数据做 SIMD 运算）和多线程并行处理 part，过滤、聚合、排序这类扫描大量行的操作吞吐很高。代价同样明显：读取整行需要拼装所有列，点查不如 B+Tree 索引；数据物理顺序由排序键决定，没有二级索引支持任意列的高效查找。

## MergeTree 表的组织方式

`MergeTree` 是 ClickHouse 最核心的表引擎家族，建表时要理解三个定义：

- **分区键（PARTITION BY）**：数据按分区落到不同目录，查询带分区条件时可以裁剪。通常按月或按天分区，分区不是越多越好。
- **排序键（ORDER BY）**：每个数据 part 内部按排序键有序存储，稀疏主键索引也基于它构建，不能省略。
- **主键（PRIMARY KEY）**：必须是排序键的前缀，省略时等同于排序键。

每次 `INSERT` 会为涉及到的每个分区生成一个不可变的数据 part，part 内部按排序键排好序。后台线程不断把较小的 part 合并成较大的 part，过程类似 LSM 的 compaction；合并期间查询会同时看到多个 active part，统计的是执行开始时的 parts 快照，结果仍然正确。数据目录里能看到 `<partition_id>_<min>_<max>_<level>` 形式的 part 目录，level 越高通常代表经历过越多轮合并。

主键索引是稀疏索引：每个 granule 默认最多 `index_granularity` 行（8192 行），同时受 `index_granularity_bytes`（默认 10MB）限制，宽表的一行很大时 granule 会少于 8192 行。主键索引为每个 granule 记录一条 mark，包含该 granule 的排序键边界值，本身很小，可以全部放进内存；mark 文件再记录每个 granule 在列数据文件里的压缩块偏移。查询时先按条件在索引上定位候选 granule，再只读取这些 granule 中涉及的列。

```sql
CREATE TABLE events (
    event_time DateTime,
    event_date Date,
    user_id    UInt64,
    shop_id    UInt32,
    event_type UInt8,
    amount     Decimal(12, 2) CODEC(ZSTD(3))
) ENGINE = MergeTree
PARTITION BY toYYYYMM(event_date)
ORDER BY (event_date, shop_id, user_id)
TTL event_date + INTERVAL 90 DAY
SETTINGS index_granularity = 8192;

-- 批量写入：一次插入尽量多的行，不要逐行 INSERT
INSERT INTO events
SELECT event_time, toDate(event_time), user_id, shop_id, event_type, amount
FROM input('event_time DateTime, user_id UInt64, shop_id UInt32, event_type UInt8, amount Decimal(12, 2)')
FORMAT JSONEachRow;
```

排序键的顺序直接决定查询能跳过多少数据。上面的表按 `(event_date, shop_id, user_id)` 排序，查询同时过滤日期和店铺时能用上索引前缀；只过滤 `shop_id` 或 `user_id` 时，前面的列没有条件，索引就退化成全扫描或只能利用可用的前缀部分。一般把等值过滤频繁的列放前面，范围过滤的列放后面，再结合业务查询模式调整，不要拍脑袋决定。

## 表引擎家族与副本

MergeTree 之外还有几个常用变体，理解它们的关键是“合并时做什么”：

- `ReplacingMergeTree(ver)`：按排序键去重，保留 `ver` 最大的行；不指定 `ver` 时保留参与合并的 part 中最后插入的那一行。去重只发生在后台合并时，合并完成前可能仍有重复数据，查询需要加 `FINAL` 或自己做聚合。
- `SummingMergeTree`：合并排序键相同的行时，对排序键之外的数值列求和。
- `AggregatingMergeTree`：合并时把 `AggregateFunction` 的中间状态合并起来，通常配合 `-State` 和 `-Merge` 组合器使用。
- `CollapsingMergeTree`：用一个值为 1 或 -1 的符号列标记新增与撤回，合并时把成对的行抵消；`VersionedCollapsingMergeTree` 额外带版本列，能处理乱序到达的撤回。
- `ReplicatedMergeTree`：通过 ZooKeeper 做多副本复制，写入一个副本后异步同步到其他副本。

```sql
CREATE TABLE order_state (
    order_id   UInt64,
    status     LowCardinality(String),
    updated_at DateTime,
    ver        UInt64
) ENGINE = ReplacingMergeTree(ver)
ORDER BY order_id;

-- 相同 order_id 只保留 ver 最大的版本；合并前可能还有重复
SELECT order_id, status, updated_at
FROM order_state FINAL
WHERE order_id = 1001;
```

生产集群通常是每个分片在每台副本节点上建一张 ReplicatedMergeTree 本地表，路径里用 `/clickhouse/tables/{shard}/order_state` 和 `{replica}` 这类宏区分副本，前面再挂一张 `Distributed` 逻辑表做查询分发。Distributed 表本身不存数据，查询发到各分片后汇总。跨分片的 JOIN 需要发起节点拉取右表或汇总中间结果；`uniq`、`uniqCombined` 这类近似去重只传输固定大小的中间状态，而 `uniqExact` 要把各分片的哈希集合汇总到发起节点，数据量一大内存和网络开销都很高。

## 边界与常见的坑

**不要逐行写入。** 每次 INSERT 都会产生新的 part，逐行写入会制造大量小 part，后台合并线程追不上。默认每个分区 active part 达到 `parts_to_delay_insert`（150）后插入会被故意拖慢，超过 `parts_to_throw_insert`（300）直接报 `Too many parts`。客户端应该攒批，按十万行级别或按秒级批量写入；失败重试要保证幂等或能接受重复数据。

**更新和删除代价高。** `ALTER TABLE ... UPDATE/DELETE` 是异步 mutation，会重写所有匹配行所在的 part，执行慢且不保证实时可见，可以用 `system.mutations` 观察进度。高频更新场景不适合直接用 MergeTree 存明细，可以改成追加写入加 `ReplacingMergeTree` 配合 `FINAL` 查询，或者按分区定期重建。`ALTER TABLE ... DROP PARTITION` 基本是元数据操作，删除整段历史数据非常快，按时间过期尽量交给 TTL 或分区删除；TTL 的清理同样发生在合并时，不是过期瞬间立刻删除。

**小分区是灾难。** 按小时甚至按用户分区会造成海量目录和 part，增加文件句柄和合并压力。分区粒度要和单分区数据量、保留周期匹配。

**JOIN 要谨慎。** ClickHouse 的 Hash Join 会把右表加载进内存，大表 join 大表容易内存溢出；维表尽量小，或者提前把常用维度打宽到明细表。另外 `join_use_nulls` 默认关闭，未匹配的右表字段会用类型的默认值（0、空字符串）填充，而不是 NULL，从标准 SQL 迁移时要特别注意，必要时显式设置 `join_use_nulls = 1`。

**副本不是同步的。** ReplicatedMergeTree 默认异步复制，主副本写入成功不代表其他副本已经拿到数据。需要更强保证可以设置 `insert_quorum`，让写入等到至少指定数量的副本确认后再返回；需要读到已写入的数据时可以配合 `select_sequential_consistency`，代价是查询可能等到副本追平。

ClickHouse 的定位很清晰：面向大宽表、追加写入为主、以聚合和扫描为核心负载的 OLAP 场景。把它当成“更快的 MySQL”去用，很容易在点查、更新和 JOIN 上撞墙。

## 参考文档

- [ClickHouse Documentation — MergeTree Table Engine](https://clickhouse.com/docs/reference/engines/table-engines/mergetree-family/mergetree)
- [ClickHouse Documentation — Custom Partitioning Key](https://clickhouse.com/docs/reference/engines/table-engines/mergetree-family/custom-partitioning-key)
- [Custom partitioning in ClickHouse 1.1.54310 (Altinity Blog)](https://altinity.com/blog/2017-11-8-custom-partitioning-in-clickhouse-1154310)
- [Putting Things Where They Belong Using New TTL Moves (Altinity Blog)](https://altinity.com/blog/2020-3-23-putting-things-where-they-belong-using-new-ttl-moves)
