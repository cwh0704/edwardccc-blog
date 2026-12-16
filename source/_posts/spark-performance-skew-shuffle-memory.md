---
title: "Spark 性能调优：数据倾斜、Shuffle 与内存"
date: 2022-05-19 21:20:00
description: "从 Spark UI 的任务耗时分位数、Shuffle 读写与 spill 指标定位瓶颈，拆解数据倾斜的过滤、广播与加盐方案，并说明 Shuffle 压缩、分区数和 Executor 内存配置的取舍。"
categories:
  - 大数据
tags:
  - Spark
  - 性能调优
cover: /img/covers/spark-performance-skew-shuffle-memory.svg
---

一个每天凌晨跑批的 Spark SQL 作业，测试环境（本地集群，几十万行示例数据）几秒就结束，上了生产规模的输入后跑了四十多分钟。Spark UI 里最慢的 stage 有一批 task：大部分十几秒完成，个别 task 跑了半小时，Shuffle Read 是别人的几十倍。先别急加 Executor 内存，这种形态基本是数据倾斜，加内存只会让慢 task 更慢。

<!-- more -->

## 先看指标，再下手

Spark UI 的 Stages 页面是排查起点。重点看几项：

- **Task 耗时分布**：看 max 与中位数（50th percentile）的比值，超过 3–5 倍就要怀疑倾斜；不要只看平均耗时。
- **Shuffle Read / Write Size 与 Records**：某个 task 的 Shuffle Read 明显大于其他 task，说明分区键分布不均或上游文件切分不均。
- **Spill (Memory) / Spill (Disk)**：磁盘 spill 说明单个 task 的聚合或排序数据超过了执行内存，可能是数据量大、分区太少或内存给少了。
- **GC Time**：频繁 Full GC 或 GC 占比高，先排除大对象、`collect()` 到 driver、缓存未释放。
- **SQL 页面的执行计划**：确认 Join 是 `BroadcastHashJoin` 还是 `SortMergeJoin`，Exchange 的初始分区数是多少，表的统计信息是否过期（`ANALYZE TABLE ... COMPUTE STATISTICS`）。

```sql
-- 示例：检查关键表统计信息是否缺失/过期；Spark 3.2 语法
ANALYZE TABLE dwd_trade_order COMPUTE STATISTICS;
ANALYZE TABLE dwd_trade_order COMPUTE STATISTICS FOR COLUMNS shop_id, order_status;

-- 示例：用 Spark SQL 观察按 shop_id 聚合的分布，快速验证热点 key
SELECT shop_id, COUNT(*) AS cnt
FROM dwd_trade_order
WHERE dt = '2022-05-18'
GROUP BY shop_id
ORDER BY cnt DESC
LIMIT 20;
```

## 数据倾斜的三板斧

倾斜通常来自某个 key 的数据量远超均值，比如大商户的订单、空值或默认值、某个爆款商品。处理方式按代价从低到高：

**第一，过滤或隔离异常 key。** 很多倾斜其实是脏数据或不需要参与关联的 key：`NULL`、`unknown`、`-1`。关联前过滤掉或单独拆分处理。聚合时把少数热点 key 抽出来单独计算，最后 `UNION ALL` 回去，往往比全局加盐简单。

**第二，广播小表。** 大表关联小维表时，让 Spark 做 `BroadcastHashJoin`，把倾斜的大表数据按分区并行处理，完全避开按关联键重新 Shuffle。可以用 Hint `/*+ BROADCAST(dim) */` 或调 `spark.sql.autoBroadcastJoinThreshold`（默认 10MB）。但广播表会复制到每个 Executor 并常驻 driver 内存，超过几百 MB 就要谨慎；广播超时 `spark.sql.broadcastTimeout` 常见于 driver GC 或网络拥塞，不是把超时改大就能解决。

**第三，加盐两阶段。** 关联倾斜时给大表每条记录加上 `0..N-1` 的随机盐，把小表按盐值扩成 N 份，按 `(key, salt)` 关联，再做一次聚合；聚合倾斜时先按 `(key, salt)` 局部聚合，再按 `key` 汇总。盐的个数要按热点大小估算，N 太小没用，太大则小表膨胀、Shuffle 放大。

```scala
// 示例：大表关联倾斜的两阶段加盐（Scala Spark 3.2）
val saltBuckets = 64
val big = bigDf
  .withColumn("salt", (rand() * saltBuckets).cast("int"))
  .withColumn("join_key", concat(col("shop_id"), lit("_"), col("salt")))
val small = smallDimDf
  .withColumn("salt", explode(array((0 until saltBuckets).map(lit(_)): _*)))
  .withColumn("join_key", concat(col("shop_id"), lit("_"), col("salt")))

val joined = big.join(small, Seq("join_key"), "left")
  .groupBy("order_id")
  .agg(first("dim_name").as("dim_name"), sum("pay_amount").as("pay_amount"))
```

Spark 3.0 之后如果开启了 AQE，SortMergeJoin 的倾斜分区可以在运行期自动拆分处理（`spark.sql.adaptive.skewJoin.enabled`，3.2 默认开启），很多场景不再需要手写加盐。但 AQE 主要覆盖 Join，对 `groupBy` 单 key 倾斜和自定义 `partitionBy` 无能为力，且要求倾斜分区同时超过大小阈值和倍数阈值，小规模偏移不一定被识别。

## Shuffle 与内存

Shuffle 是 Spark 最贵的操作，减少它的手段通常比调内存更有效：

- 避免 `groupByKey`，优先用 `reduceByKey`、`aggregateByKey`，让 map 端先做局部聚合；SQL 中尽量让聚合在 shuffle 前完成。
- 列裁剪和谓词下推：读 Parquet/ORC 只选需要的列，分区表带分区条件；避免 `SELECT *` 后再 `filter`。
- 合理设置 `spark.sql.shuffle.partitions`，默认 200 对小数据量偏多、对大数据量偏少。经验上每个分区 100–200MB 左右，但更可靠的是观察 Shuffle Read Size 的中位数和 task 数量，让每个 task 执行几秒到几十秒；分区太多会放大调度与任务启动开销，太少则 spill 严重。
- 开启 Kryo 序列化（`spark.serializer=org.apache.spark.serializer.KryoSerializer`），Shuffle 压缩用默认即可，追求 CPU 时可选 LZ4。
- 同一 DataFrame 被多次使用时合理 `persist`，用完 `unpersist`；长 lineage 的迭代计算定期 `checkpoint`。

内存方面，Spark 统一内存模型中执行内存和存储内存共享 `spark.memory.fraction`（默认 0.6）划出的区域，执行内存不足时会驱逐缓存而不是直接 OOM，但严重的 spill 和 GC 仍会让作业变慢。常见误区是"OOM 就无限加 Executor 内存"：先分清是 `Java heap space`、`GC overhead limit exceeded`，还是 YARN 的 `Container killed for exceeding memory limits`。最后一种通常是堆外/overhead 不够（`spark.executor.memoryOverhead` 默认取 384MB 与堆的 10% 的较大值），或者单 Executor 并发 task 太多（`spark.executor.cores` 过大）导致每个 task 可用内存太少。

## 容易忽略的边界

- **输入文件倾斜**：如果上游写出少量超大文件或严重不均匀的文件，map task 本身就不均衡，调 Shuffle 参数无效，需要在写入端控制文件大小。
- **推测执行救不了倾斜**：`spark.speculation` 会重跑慢 task，但倾斜 task 重跑还是同样慢，反而浪费资源。
- **广播表上限**：小表在 driver 端收集，超过驱动器可用内存会直接失败；表大小判断依赖统计信息，统计缺失时优化器可能误选广播或误判不做广播。
- **缓存与 AQE 的交互**：缓存后的计划边界会限制 AQE 重新优化的空间，调优时对比开/关缓存和 AQE 的执行计划，不要同时改一堆参数后归因错误。

调优的尽头不是把所有参数拉满，而是让每个 stage 的 task 耗时分布尽量平坦、Shuffle 量与数据量匹配、内存用在真正需要的地方。
