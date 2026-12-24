---
title: "Spark 3.x AQE：自适应查询执行"
date: 2022-06-09 20:07:00
description: "从运行期统计重写的角度拆解 Spark 3.x AQE：分区合并、Join 策略切换与倾斜拆分怎么工作，核心参数在 3.2 中的默认值和生效条件，以及聚合倾斜、文件倾斜和 Structured Streaming 等边界。"
categories:
  - 大数据
tags:
  - Spark
  - AQE
cover: /img/covers/spark-aqe-adaptive-query-execution.svg
---

一条在测试环境跑得很顺的 SQL，换到生产数据量后既慢又容易 OOM。看物理计划：Shuffle 分区还是默认的 200 个，Join 是 SortMergeJoin，可右表只有几十 MB。问题出在 Catalyst 生成物理计划时主要依赖表和列统计信息；统计缺失、过期，或者过滤后的数据量在运行前根本算不出来，静态优化器只能按估算值"猜"。Spark 3.0 引入的 AQE（Adaptive Query Execution）把一部分决策推迟到 Shuffle 完成后，用真实的运行期统计再优化一次；从 Spark 3.2 开始 `spark.sql.adaptive.enabled` 默认开启。

<!-- more -->

## AQE 的执行模型

Spark SQL 的执行流程先由 Catalyst 生成初始物理计划，AQE 则把它按 Exchange（Shuffle）边界切成若干个 Query Stage。每个 Query Stage 先执行上游的 map 侧并物化 Shuffle 数据，同时收集 `MapOutputStatistics`（各分区的大小、行数、记录叶节点统计等），然后 `AdaptiveSparkPlanExec` 用这些统计重新优化剩余计划，再进入下一阶段。

这个模型也划定了 AQE 的作用范围：它只在 Exchange 边界上重新规划，并且要先把 map 输出物化下来。没有 Shuffle 的窄依赖链路不会在运行期重新切分任务；输入文件切分造成的倾斜也不在它的处理范围内。初始分区数仍由 `spark.sql.shuffle.partitions` 决定，也可以用 `spark.sql.adaptive.coalescePartitions.initialPartitionNum` 单独指定；AQE 拿到 Map Output 后只会合并相邻的小分区，不会凭空把初始分区拆得更多。

```properties
# Spark 3.2 常用 AQE 配置（示例）
spark.sql.adaptive.enabled=true
spark.sql.adaptive.coalescePartitions.enabled=true
# 合并分区的目标大小，默认 64MB
spark.sql.adaptive.advisoryPartitionSizeInBytes=64MB
# 3.2 默认是 true：优先保证并行度，会忽略上面的目标大小；要按目标大小合并需改成 false
spark.sql.adaptive.coalescePartitions.parallelismFirst=false
# 倾斜 Join 优化，默认开启
spark.sql.adaptive.skewJoin.enabled=true
spark.sql.adaptive.skewJoin.skewedPartitionFactor=5
# 3.2 的配置名是 skewedPartitionThresholdInBytes，默认 256MB
spark.sql.adaptive.skewJoin.skewedPartitionThresholdInBytes=256MB
# 合并分区后优先本地读取 map 输出，减少一次网络拉取
spark.sql.adaptive.localShuffleReader.enabled=true
# 初始 Shuffle 分区数仍是上限，需要给足
spark.sql.shuffle.partitions=400
```

这里有个容易忽略的细节：3.2 为了兼容旧作业，新增了 `coalescePartitions.parallelismFirst` 并默认为 `true`。此时调度器不以 64MB 为目标，而是按集群默认并发度算一个更小的目标值，并把最小分区大小设为 1MB（`minPartitionSize`），结果就是作业仍然开出一堆小任务；只有手动设为 `false`，`advisoryPartitionSizeInBytes` 才会真正主导合并结果。

## 运行期重写的三处决策

**动态合并小分区。** 初始 Shuffle 分区数由 `spark.sql.shuffle.partitions` 决定，许多作业沿用默认的 200，有的调大到几千，结果大量分区只有几 MB。AQE 在 map 阶段完成后拿到每个分区的实际大小，把相邻的小分区合并成较少的 reduce 分区。注意它**只会合并、不会拆分**：如果初始分区数太少导致每分区数据量过大，AQE 也无能为力，这时候仍要调大初始分区数。`advisoryPartitionSizeInBytes` 只是目标值，不是硬上限，实际分区大小会因合并策略略有偏差。3.2 的 local shuffle reader 在合并后尽量直接读本地 map 输出，不再做一次额外网络拉取；如果 map 输出已经不在本地（比如节点被回收），仍会退回到远端读取。

**Join 策略动态切换。** 规划阶段，如果优化器估算某一侧小于 `spark.sql.autoBroadcastJoinThreshold`（默认 10MB），就选 BroadcastHashJoin；估算错误时，可能明明只有几十 MB 的表走了 SortMergeJoin，或者相反把大表错误广播导致 driver OOM。AQE 在拿到真实 Shuffle 统计后，可以把 SortMergeJoin 转成 BroadcastHashJoin。3.2 起 AQE 有自己的广播阈值 `spark.sql.adaptive.autoBroadcastJoinThreshold`（默认沿用静态阈值），还支持在所有分区都很小时把 SortMergeJoin 转成 ShuffledHashJoin（受 `maxShuffledHashJoinLocalMapThreshold` 控制，默认 0 即关闭）。

另外，AQE 的 `DemoteBroadcastHashJoin` 规则会在发现待关联一侧绝大多数分区为空（非空分区比例低于 `spark.sql.adaptive.nonEmptyPartitionRatioForBroadcastJoin`，默认 0.2）时，阻止该 Join 转为 BroadcastHashJoin，改走 SortMergeJoin 直接跳过空分区，避免白做广播开销；不过静态阶段依据统计直接选定的广播连接，如果广播端实际远大于估算，driver OOM 的风险并没有完全消失，显式 `BROADCAST` Hint 也不会被 AQE 覆盖。动态切换让初始统计不准时仍有机会走对计划，但也带来一个副作用：同一份 SQL 在不同数据量、不同运行中可能生成不同计划，性能排查时要看最终执行的计划，而不是只看 `explain` 的初始输出。

**倾斜 Join 自动拆分。** 当一个 Shuffle 分区的数据量超过中位数的 `skewedPartitionFactor` 倍，并且绝对大小超过 `skewedPartitionThresholdInBytes` 时，AQE 会把倾斜分区拆成若干子分区分别处理，必要时只复制另一侧对应的 key，避免单个 task 拖慢整个 stage。它作用于 Shuffle 类的 Join（3.2 起 SortMergeJoin 和 ShuffledHashJoin 都支持），对纯聚合倾斜无效。实际经验是：两个阈值要一起满足才会触发，某些倾斜分区只有几十 MB 时不会触发；如果倾斜非常严重（一个 key 占了一半数据），拆分后仍可能有一个子分区较慢，必要时还得配合加盐或业务隔离。

```sql
-- 示例：AQE 下观察物理计划；EXPLAIN 中 AdaptiveSparkPlan 的 isFinalPlan=false 表示尚未执行
EXPLAIN FORMATTED
SELECT s.shop_id, COUNT(DISTINCT o.order_id) AS order_cnt, SUM(o.pay_amount) AS pay_amt
FROM dwd_trade_order o
JOIN dim_shop s ON o.shop_id = s.shop_id
WHERE o.dt = '2022-06-08' AND o.status = 'PAID'
GROUP BY s.shop_id;
```

想看实际执行后的最终计划，`EXPLAIN` 不够，要去 Spark UI 的 SQL 详情里看每个 Query Stage 的 final plan，或者调高 `spark.sql.adaptive.logLevel` 观察优化日志。

## AQE 覆盖不到的情况

AQE 只在 Join 和 Shuffle 分区上做运行期调整，有些问题它管不到。聚合倾斜和窗口倾斜只拖慢单个 task，倾斜 Join 优化对 `GROUP BY` 超级 key 或窗口函数分布不均不起作用，需要预先聚合、拆分热点或做两阶段聚合。分区数方面，coalesce 只合不拆，`spark.sql.shuffle.partitions` 仍是初始并行度上限，几 TB 数据只给 200 个初始分区，AQE 也变不出更多并行度。

窄依赖和文件倾斜发生在进入 AQE 之前。分区读取数由文件大小和 split 决定，某个超大不可切分文件或数据分布不均的文件会让 task 在优化前就慢下来，调 `spark.sql.files.maxPartitionBytes` 或先合并小文件更直接。Structured Streaming 同样不在覆盖范围内：Spark 3.2 的 AQE 面向批处理查询，流作业的微批优化仍靠手动分区和状态管理。

还有几个容易忽略的限制。显式 `BROADCAST` Hint 的优先级高于动态决策；对已缓存的数据，AQE 只能在缓存边界之外重新规划，缓存前后的计划要分开测试；计划随运行期统计变化，复现问题得去 Spark UI 看每个 Query Stage 的最终计划、Shuffle 读写大小和任务耗时分布。调参时一次只改一个配置并记录输入规模，否则很难判断收益来自 AQE 还是数据本身的变化。

判断一个作业要不要依赖 AQE，先看两件事：统计信息能不能补齐、Shuffle 之后的数据量是否稳定可预测。如果表统计很准、数据分布固定，AQE 带来的收益有限，先把 `spark.sql.shuffle.partitions`、Join 顺序和倾斜 key 理顺更划算；统计缺失、数据量波动大、过滤后规模变化明显的离线作业，开启 AQE 往往能省掉一轮手工调参。

## 参考文档

- [Spark 3.2.0 Documentation — SQL Performance Tuning](https://archive.apache.org/dist/spark/docs/3.2.0/sql-performance-tuning.html)
- [Spark 3.2.0 Documentation — Configuration](https://archive.apache.org/dist/spark/docs/3.2.0/configuration.html)
- [Spark 3.2.0 Documentation — Web UI](https://archive.apache.org/dist/spark/docs/3.2.0/web-ui.html)
- [Databricks Documentation — Adaptive Query Execution](https://docs.databricks.com/aws/en/optimizations/aqe)
- [Databricks Blog — Adaptive Query Execution: Speeding Up Spark SQL at Runtime](https://www.databricks.com/blog/2020/05/29/adaptive-query-execution-speeding-up-spark-sql-at-runtime.html)
