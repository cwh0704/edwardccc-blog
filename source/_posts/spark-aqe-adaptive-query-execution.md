---
title: "Spark 3.x AQE：自适应查询执行"
date: 2022-06-09 20:07:00
description: "解释 Spark 3.x AQE 如何根据运行期 Shuffle 统计重新优化分区合并、Join 策略和倾斜分区，给出核心参数与执行计划变化，并说明它对聚合倾斜和流处理等场景的适用边界。"
categories:
  - 大数据
tags:
  - Spark
  - AQE
cover: /img/covers/spark-aqe-adaptive-query-execution.svg
---

一条在测试环境跑得很顺的 SQL，换到生产数据量后既慢又容易 OOM。拉出物理计划一看：Shuffle 分区还是 200 个，Join 是 SortMergeJoin，可右表明明只有几十 MB。问题在于 Catalyst 在生成物理计划时只能依赖表统计信息，统计缺失、过期，或者过滤后的数据量在运行前根本算不出来，静态优化器只能"猜"。Spark 3.0 引入的 AQE（Adaptive Query Execution）把一部分决策推迟到 Shuffle 完成后，用真实的运行期统计再优化一次。

<!-- more -->

## AQE 的执行模型

Spark SQL 的执行流程先由 Catalyst 生成初始物理计划，AQE 则把它按 Exchange（Shuffle）边界切成若干个 Query Stage。每个 Query Stage 先执行上游的 map 侧并物化 Shuffle 数据，同时收集 `MapOutputStatistics`（每个分区的数据量、行数等），然后 `AdaptiveSparkPlanExec` 用这些真实统计重新优化剩余计划，再进入下一阶段。

这个模型决定了 AQE 的能力边界：它只在 Exchange 边界上做文章，且需要先把 map 输出物化下来。没有 Shuffle 的窄依赖链路不会在运行期重新切分任务；输入文件切分造成的倾斜也不在它的处理范围内。Spark 3.2 起 `spark.sql.adaptive.enabled` 默认改为 `true`，3.0/3.1 需要手动打开。

```properties
# Spark 3.2 常用 AQE 配置（示例）
spark.sql.adaptive.enabled=true
spark.sql.adaptive.coalescePartitions.enabled=true
# 合并小分区的目标大小，默认 64MB
spark.sql.adaptive.advisoryPartitionSizeInBytes=64MB
# 倾斜 Join 优化，默认开启
spark.sql.adaptive.skewJoin.enabled=true
spark.sql.adaptive.skewJoin.skewedPartitionFactor=5
spark.sql.adaptive.skewJoin.skewedPartitionSizeInBytes=256MB
# 合并分区后优先本地读取 map 输出，减少一次网络拉取
spark.sql.adaptive.localShuffleReader.enabled=true
# 初始 Shuffle 分区数仍是上限，需要给足
spark.sql.shuffle.partitions=400
```

## 三个核心优化

**1. 动态合并小分区。** 初始 Shuffle 分区数由 `spark.sql.shuffle.partitions` 决定，许多作业沿用默认的 200，有的调大到几千，结果大量分区只有几 MB。AQE 在 map 阶段完成后拿到每个分区的实际大小，按 `advisoryPartitionSizeInBytes` 把相邻小分区合并成较少的 reduce 分区。注意它**只会合并、不会拆分**：如果初始分区数太少导致每分区数据量过大，AQE 也无能为力，这时候仍要调大 `spark.sql.shuffle.partitions`。`advisoryPartitionSizeInBytes` 只是目标值，不是硬上限，实际分区大小会因合并策略略有偏差。3.2 的 local shuffle reader 在合并后尽量直接读本地 map 输出，不再做一次额外网络拉取。

**2. Join 策略动态切换。** 规划阶段，如果优化器估算某一侧小于 `spark.sql.autoBroadcastJoinThreshold`（默认 10MB），就选 BroadcastHashJoin；估算错误时，可能明明只有几十 MB 的表走了 SortMergeJoin，或者相反把大表错误广播导致 driver OOM。AQE 在拿到真实 Shuffle 统计后，可以把 SortMergeJoin 转成 BroadcastHashJoin；3.2 也补上了广播侧实际过大时降级为 SortMergeJoin 的能力。动态切换让初始统计不准时仍有机会走对计划，但也带来一个副作用：同一份 SQL 在不同数据量、不同运行中可能生成不同计划，性能排查时要看最终执行的计划而不是只看 `explain` 的初始输出。

**3. 倾斜 Join 自动拆分。** 当一个 Shuffle 分区的数据量超过中位数的 `skewedPartitionFactor` 倍，并且绝对大小超过 `skewedPartitionSizeInBytes` 时，AQE 会把倾斜分区拆成若干子分区分别处理，避免单个 task 拖慢整个 stage。它目前主要作用于 SortMergeJoin。实际经验是：两个阈值要一起满足才会触发，某些倾斜分区只有几十 MB 时不会触发；如果倾斜非常严重（一个 key 占了一半数据），拆分后仍可能有一个子分区较慢，必要时还得配合加盐或业务隔离。

```sql
-- 示例：AQE 下观察物理计划；explain 中 AdaptiveSparkPlan 的 isFinalPlan=false 表示尚未执行
EXPLAIN FORMATTED
SELECT s.shop_id, COUNT(DISTINCT o.order_id) AS order_cnt, SUM(o.pay_amount) AS pay_amt
FROM dwd_trade_order o
JOIN dim_shop s ON o.shop_id = s.shop_id
WHERE o.dt = '2022-06-08' AND o.status = 'PAID'
GROUP BY s.shop_id;
```

## 不该指望 AQE 的场景

AQE 不是万能调优开关，踩过几次之后，我会在这些地方特别注意：

- **聚合倾斜和窗口倾斜**：AQE 的倾斜优化针对 Join，`GROUP BY` 单个超级 key 或者窗口函数分布不均仍会拖慢 task，需要预先聚合、拆分热点或使用两阶段聚合。
- **分区数上限**：因为 coalesce 只合不拆，`spark.sql.shuffle.partitions` 仍然是初始分区上限；几 TB 数据配 200 个初始分区，AQE 也拆不出更多并行度。
- **窄依赖与文件倾斜**：分区读取数由文件大小和 split 决定，某个超大不可切分文件或数据分布不均的文件，会在进入 AQE 之前就慢。
- **Structured Streaming**：截至 2022 年，Structured Streaming 不支持 AQE，流作业的微批优化仍靠手动分区和状态管理。
- **缓存、Hint 与计划边界**：显式的 `BROADCAST` Hint 优先级高于动态决策；对已缓存的数据，AQE 只能在缓存边界之外重新规划，缓存前后的计划要分开测试。
- **诊断难度上升**：计划随运行期统计变化，复现问题需要查看 Spark UI 中每个 Query Stage 的最终计划、Shuffle 读写大小和任务耗时分布。调参时一次只改一个配置，并记录输入规模，否则很难判断收益来自 AQE 还是数据变化。

总的来说，AQE 把 Spark SQL 从"规划时一次定型"推向了"边执行边修正"，对统计信息不全、数据量波动大的离线作业收益明显；但把它当成免调优的银弹，往往会在聚合倾斜和初始并行度这些老问题上失望。
