---
title: "StarRocks 入门：MPP 架构与物化视图"
date: 2025-06-25 20:16:00
description: "从 FE/BE 架构、列式存储与 CBO 讲起，结合异步物化视图的创建、刷新和透明改写，比较 StarRocks 与 ClickHouse 的适用场景。"
categories:
  - 大数据
tags:
  - StarRocks
  - OLAP
cover: /img/covers/starrocks-mpp-materialized-view.svg
---

报表系统做查询加速时，常见做法是建几张预聚合表，定时任务每小时跑一遍，再让看板查预聚合结果。问题在于每次业务改口径，ETL 脚本和回刷任务都要跟着改，时间一长就没人说得清哪张表对应哪个指标。StarRocks 3.x 的物化视图和透明改写针对的正是这类场景：尽量不改查询 SQL，让优化器自己选择预聚合结果。

<!-- more -->

## FE/BE 分工与数据组织

StarRocks 是典型的 MPP（Massively Parallel Processing）架构，节点分成 FE 和 BE 两类。FE 负责接收连接、解析 SQL、生成执行计划和管理元数据，多个 FE 之间是主从加选举的关系，元数据通过多数派复制保证高可用；BE 负责实际的数据存储和计算，查询计划会被切成多个 fragment 并发下发到各个 BE，再通过交换算子汇总结果。

数据在 BE 上按表、分区、分桶（Tablet）逐层拆分。每个 Tablet 默认三副本，是复制和调度的最小单位；Tablet 内部以 Rowset 和 Segment 组织，按列存储，每列再按页做字典、RLE、bitmap 等编码压缩。表在写入时按排序键（sort key）有序，数据每 1024 行形成一个逻辑块，每个块第一行的排序键值进入前缀索引，所以前缀索引是一份至少比数据小三个数量级的稀疏索引，通常可以常驻内存。读取时结合前缀索引、ZoneMap、Bloom Filter、Bitmap 索引做文件级和页级裁剪。执行层是向量化加 pipeline 调度，算子之间以批为单位传递列式数据，这也是它在多表关联和聚合上比传统预聚合方案灵活的基础。

从 3.x 开始，StarRocks 还提供了存算分离模式：数据落在对象存储，BE 的角色换成无状态的 CN 节点，本地盘只做缓存。这个模式适合计算负载有明显波峰波谷、又不想为峰值常备资源的团队，代价是冷查询要走对象存储，延迟不如本地盘稳定。主键表在存算分离集群里从 3.1 开始支持，但索引持久化和部分更新能力在不同小版本有差异，选型时要按实际版本核对。

## 物化视图：同步 Rollup 与异步 MV

StarRocks 里有两种物化视图，定位差别很大。**同步物化视图**更接近传统意义上的 rollup，只能建在单表上，写入时同步更新，支持有限的聚合函数，好处是优化器可以无条件透明改写。它适合“同一张明细表上固定几种维度组合”的简单场景。

**异步物化视图**用标准 SQL 定义，支持多表关联和较复杂的查询，刷新方式可以是定时、手动或按数据变化触发。它既可以建在单表上替代预聚合表，也能把多条明细表的关联结果固化下来。查询改写依赖优化器做语义匹配：原查询的过滤条件要能映射到视图定义上，聚合要能通过视图结果二次汇总。示例里先建一张主键表，再定义一个按品类和日期聚合的异步视图：

```sql
CREATE TABLE dws_order_detail (
  order_id    BIGINT       NOT NULL,
  dt          DATE         NOT NULL,
  user_id     BIGINT       NOT NULL,
  category_id INT          NOT NULL,
  amount      DECIMAL(18,2) NOT NULL
)
PRIMARY KEY (order_id, dt)
DISTRIBUTED BY HASH(order_id) BUCKETS 16
PROPERTIES ("replication_num" = "3");

CREATE MATERIALIZED VIEW mv_category_daily
DISTRIBUTED BY HASH(category_id) BUCKETS 4
REFRESH ASYNC EVERY (INTERVAL 10 MINUTE)
PROPERTIES ("query_rewrite_consistency" = "checked")
AS
SELECT dt, category_id, COUNT(*) AS order_cnt, SUM(amount) AS gmv
FROM dws_order_detail
GROUP BY dt, category_id;
```

`REFRESH ASYNC EVERY (INTERVAL 10 MINUTE)` 表示按 10 分钟间隔定时异步刷新；创建时如果不指定刷新策略，`refresh_scheme` 默认是 `MANUAL`，而刷新时机（`refresh_moment`）默认是 `IMMEDIATE`（创建后立即刷新一次），显式指定 `DEFERRED` 才会推迟到首次调度或手动触发。写完可以用 `REFRESH MATERIALIZED VIEW mv_category_daily;` 手动刷新，需要等刷新完成再继续的场景可以用 `WITH SYNC MODE`。之后对原始查询执行 `EXPLAIN`，计划里如果出现对 `mv_category_daily` 的扫描，说明透明改写生效了。

改写没命中时，先别急着认定视图白建了。最常见的原因是数据一致性检查：`query_rewrite_consistency` 默认值是 `checked`，只有物化视图数据和基表一致时才会被用于改写；如果基表一直在变而视图按 10 分钟定时刷新，刷新窗口内查询可能被排除。可以按业务容忍度设置 `mv_rewrite_staleness_second`，或者在基表变更不频繁的表上再启用改写。另一类原因在查询本身：多了视图没覆盖的列、过滤条件对列做了函数包裹，或者聚合表达式对不上。StarRocks 3.3 起可以在视图属性里设置 `enable_query_rewrite` 控制是否允许用于改写，但语义匹配仍受 SPJG 形式限制；基于 JDBC Catalog 的异步物化视图不支持查询改写，基于外部 Catalog 的改写也不保证强一致，这些边界要提前确认。视图元数据和系统视图里可以查上次刷新状态和刷新耗时，排查时先看这两项。

## CBO 优化器与统计信息

同步物化视图时代主要靠规则改写，异步物化视图和复杂关联则依赖基于代价的 CBO。StarRocks 的 CBO 会结合统计信息估算每个算子的行数和字节数，决定 join 顺序、使用 broadcast 还是 shuffle 分布、是否下推 runtime filter。Runtime filter 在执行时用探测侧的真实数据生成 Bloom Filter 或 min/max，直接过滤掉大量不匹配的扫描行，多表 join 时收益非常明显；colocate join 则要求关联键和分桶方式匹配，适合几张表经常按同一键关联的场景。

CBO 的效果高度依赖统计信息是否新鲜。表刚导入大批数据、或者新建了视图之后，如果没有触发统计收集，优化器很容易按旧基数选出错误的分布方式，比如把大表误判为小表做了广播，结果把 BE 内存打满。生产上要关注 FE 的自动统计收集任务是否正常，并在大批量导入后显式执行一次 `ANALYZE TABLE`。另外，低基数列（比如状态、渠道）会自动触发全局字典优化，`cbo_enable_low_cardinality_optimize` 默认开启，常见基数阈值在几百以内，优化器把字符串编码成整数后再参与比较、分组和 join，减少内存占用；但基数太高或者 SQL 里对列做了复杂函数计算时，优化可能不生效或在计划里插入 decode 节点，需要通过执行计划确认。

## 与 ClickHouse 的取舍

两者都擅长海量数据分析，侧重点不同：

| 维度 | StarRocks | ClickHouse |
| --- | --- | --- |
| 多表关联与并发 | CBO 较成熟，runtime filter 和 colocate join 好用 | 单表扫描极强，复杂 join 更吃内存和调参 |
| 明细更新 | Primary Key 表支持按主键更新和部分列更新 | 以批量导入为主，更新走异步 mutation，轻量更新在演进 |
| 物化视图 | 支持透明改写和多表异步视图 | 更接近增量触发器，透明改写主要靠 projection |
| 生态与社区 | MySQL 协议友好，管理界面较完整 | 社区大、函数丰富，运维工具链多 |

物化视图命中后扫描行数下降一到两个数量级很常见，但这只能说明改写生效，不能当作选型基准；实际耗时还取决于节点规格、并发、缓存命中以及刷新是否及时。实际踩过的问题主要集中在刷新、分桶和更新三处。刷新太频繁时，多个异步视图的刷新任务会和查询抢资源，需要错开高峰、按分区刷新，并观察刷新队列和失败重试。分桶数拍脑袋设得太大也常见，结果是 Tablet 过多、FE 元数据压力和 BE 打开文件数上涨。主键表写入采用 Delete+Insert，旧数据通过 DelVector 标记删除并由后台 compaction 物理清理，更新极频繁时版本和 compaction 压力会上升，持久化主键索引也要占内存或远端存储。

回到选型：如果需求是多张表关联后的宽表分析、口径经常变、还希望 SQL 尽量标准，StarRocks 的物化视图能省掉不少预聚合表的维护工作；如果是日志型宽表单表扫描、极少更新，ClickHouse 依然是很难绕开的选项。做决定前，最好拿几条典型查询和一份接近真实分布的数据跑一遍，同时观察刷新开销、导入延迟和并发下的尾延迟，而不只是看单条查询的最快耗时。

## 参考文档

- [StarRocks Architecture — StarRocks Documentation](https://docs.starrocks.io/docs/introduction/Architecture/)
- [Asynchronous materialized views — StarRocks Documentation](https://docs.starrocks.io/docs/using_starrocks/async_mv/Materialized_view/)
- [Synchronous materialized view — StarRocks Documentation](https://docs.starrocks.io/docs/using_starrocks/Materialized_view-single_table/)
- [Gather statistics for CBO — StarRocks Documentation](https://docs.starrocks.io/docs/using_starrocks/Cost_based_optimizer/)
- [ClickHouse vs. StarRocks: A Detailed Comparison — StarRocks Blog](https://www.starrocks.io/blog/starrocks-vs-clickhouse-the-quest-for-analytical-database-performance/)
- [StarRocks 3.3 Is Out: Features and Improvements — StarRocks Blog](https://www.starrocks.io/blog/starrocks-3.3-is-out-features-and-improvements.html)
