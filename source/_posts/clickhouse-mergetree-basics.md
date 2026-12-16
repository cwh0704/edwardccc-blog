---
title: "ClickHouse 入门：列式存储与 MergeTree"
date: 2021-04-08 20:45:00
description: "从同样数据量下聚合查询快出数量级的现象出发，讲解 ClickHouse 列式存储、压缩与稀疏索引的原理，梳理 MergeTree 的分区、排序键、后台合并机制以及批量写入和更新删除的边界。"
categories:
  - 大数据
tags:
  - ClickHouse
  - OLAP
cover: /img/covers/clickhouse-mergetree-basics.svg
---

把一张几亿行的明细表导入本地测试环境的 ClickHouse，做按天、按店铺的聚合，扫描几百毫秒就返回了；同样的查询在 MySQL 上要跑很久。快的原因不是某个黑科技，而是列式存储、高压缩比、稀疏主键索引和向量化执行共同作用的结果。但 ClickHouse 也有明确的短板：它不擅长单行点查，也不喜欢频繁的更新和删除。

<!-- more -->

## 列式存储为什么适合分析

行式存储把一行的所有字段放在一起，适合按主键读写整行；列式存储把同一列的值连续存放，查询只需要读取涉及的列。分析型查询通常只用到宽表里的少数几列，列式存储能把 IO 量直接降一个数量级。更关键的是压缩：同一列数据类型相同、取值模式相似，LZ4、ZSTD 这类通用压缩算法的比率远高于行存；ClickHouse 默认使用 LZ4，压缩后磁盘读带宽不再是主要瓶颈。

读取时，ClickHouse 按列批量解码，配合向量化执行（对列数据做 SIMD 运算）和多线程并行处理 part，聚合、过滤、排序这类扫描大量行的操作吞吐很高。代价同样明显：读取整行需要拼装所有列，点查不如 B+Tree 索引；数据有序性是按排序键组织的，没有二级索引来支持任意列的高效查找。

## MergeTree：表的组织方式

`MergeTree` 是 ClickHouse 最核心的表引擎家族。建表时要指定三件事：

- **分区键（PARTITION BY）**：数据按分区落到不同目录，查询带分区条件时可以裁剪。通常按月或按天分区，避免分区过多。
- **排序键（ORDER BY）**：每个数据 part 内部按排序键有序存储，稀疏主键索引也是基于它构建的。
- **主键（PRIMARY KEY）**：可以是排序键的前缀，省略时等同于排序键。

每次 `INSERT` 会生成一个新的数据 part（分区目录下的一个子目录），part 内部按排序键排好序。后台线程不断把较小的 part 合并成较大的 part，这个过程类似 LSM 的 compaction；合并期间查询会同时看到多个 part，结果仍然正确。稀疏索引每隔 `index_granularity` 行（默认 8192 行）记录一条 mark，描述该 granule 中排序键的最小值。查询时先用二分定位候选 granule，再读取对应数据块。因为每条 mark 只占很小空间，索引能常驻内存，这也是 ClickHouse 能用很少内存处理大表的原因。

```sql
CREATE TABLE events (
    event_time DateTime,
    event_date Date,
    user_id    UInt64,
    shop_id    UInt32,
    event_type UInt8,
    amount     Decimal(12, 2)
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

排序键的顺序直接决定查询能跳过多少数据。查询过滤 `event_date` 和 `shop_id` 时，把这两列放在前面才能利用索引前缀；如果只按 `user_id` 过滤，前面的列没有等值条件，就只能退化为全扫描或依赖跳数索引。因此排序键要按最常用的查询模式设计：等值过滤频繁的列在前，范围过滤的列在后，不要把低基数列和高基数列的顺序拍脑袋决定。

## 表引擎家族与副本

MergeTree 之外还有几个常用变体：`ReplacingMergeTree` 在合并时按排序键保留最新版本，适合做最终一致的更新；`SummingMergeTree` 和 `AggregatingMergeTree` 在合并时对数值列做预聚合；`CollapsingMergeTree` 用符号列标记行的新增与撤回；`ReplicatedMergeTree` 借助 ZooKeeper 实现多副本复制，写入一个副本后异步同步到其他副本。

生产集群一般是每台机器跑一个本地表（ReplicatedMergeTree），前面挂 `Distributed` 表做查询分发。Distributed 表本身不存储数据，查询会被发送到多个 shard 并汇总；跨 shard 的 join 和全局去重（count distinct）需要把数据汇聚到发起节点，代价较高。

## 边界与常见的坑

**不要逐行写入。** 每次 INSERT 都会产生新的 part，逐行写入会制造大量小 part，后台合并线程追不上，最终触发 `Too many parts` 错误。客户端应该攒批，按十万行级别或按秒级批量写入；失败重试要保证幂等或可接受重复。

**更新和删除代价高。** `ALTER TABLE ... UPDATE/DELETE` 是异步 mutation，会重写受影响的整个 part，执行慢且不是实时的。高频更新场景不适合直接用 MergeTree 存明细；可以改成追加写入 + `ReplacingMergeTree` 加 `FINAL` 查询，或者定期按分区重建。`ALTER TABLE ... DROP PARTITION` 是元数据操作，删除整段历史数据非常快，按时间过期尽量交给 TTL 或分区删除。

**小分区是灾难。** 按小时甚至按用户分区会造成海量目录和 part，增加文件句柄和合并压力。分区粒度要跟数据量和保留周期匹配，分区数量控制在可管理范围。

**JOIN 要谨慎。** ClickHouse 的 Hash Join 会把右表加载进内存，大表 join 大表容易内存溢出；维表尽量小，或者提前把常用维度打宽到明细表。另外 `join_use_nulls` 默认关闭，未匹配的右表字段会填默认值而不是 NULL，跨 SQL 迁移时要特别注意语义差异。

**副本不是同步的。** ReplicatedMergeTree 的复制是异步的，主副本写入成功不代表其他副本已拿到数据；需要更强保证时可以设置 `insert_quorum`，让写入在多数副本确认后才返回。

ClickHouse 的定位很清晰：面向大宽表、追加写入为主、以聚合和扫描为核心负载的 OLAP 场景。把它当成“更快的 MySQL”去用，很容易在点查、更新和 JOIN 上撞墙。
