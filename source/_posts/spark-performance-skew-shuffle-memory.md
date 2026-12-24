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

一个平时很快就能跑完的 Spark SQL 作业，数据规模上来后某个 stage 拖了几十分钟。Spark UI 里大多数 task 很快就结束，个别 task 的 Shuffle Read 是别人的几十倍，或者 Spill 特别大。这种形态基本可以指向数据倾斜，先别急着加 Executor 内存或调大并行度，加资源往往只是让慢 task 继续慢下去，甚至把 spill 拖成 OOM。

<!-- more -->

## 先看指标，再下手

Spark UI 的 Stages 页面是排查起点。重点看几项：

| 指标 | 怎么看 |
| --- | --- |
| Task 耗时分布 | 看 max 与中位数（50th percentile）的比值，超过 3–5 倍就要怀疑倾斜；不要只看平均耗时，一个超长 task 会把平均值拉高，掩盖其余 task 很均匀的事实 |
| Shuffle Read / Write Size 与 Records | 某个 task 的 Shuffle Read 明显大于其他 task，说明分区键分布不均或上游文件切分不均；如果所有 task 的 Shuffle Write 都很大，则是 Shuffle 数据量本身需要压缩 |
| Spill (Memory) / Spill (Disk) | 磁盘 spill 说明单个 task 的聚合或排序数据超过了执行内存，可能是数据量大、分区太少或内存给少了；倾斜 task 上的 spill 也常和慢 task 同时出现 |
| GC Time | 频繁 Full GC 或 GC 占比高，先排除大对象、`collect()` 到 driver、缓存未释放；单 task 对象过大也可能拖垮整个 Executor |
| SQL 页面的执行计划 | 确认 Join 是 `BroadcastHashJoin` 还是 `SortMergeJoin`，Exchange 的初始分区数是多少，表的统计信息是否过期 |

```sql
-- 示例：收集表级统计信息（行数、大小）和列统计信息；Spark 3.2 语法
ANALYZE TABLE dwd_trade_order COMPUTE STATISTICS;
ANALYZE TABLE dwd_trade_order COMPUTE STATISTICS FOR COLUMNS shop_id, order_status;

-- 示例：直接按 shop_id 聚合，快速验证热点 key 的分布
SELECT shop_id, COUNT(*) AS cnt
FROM dwd_trade_order
WHERE dt = '2022-05-18'
GROUP BY shop_id
ORDER BY cnt DESC
LIMIT 20;
```

`ANALYZE TABLE ... COMPUTE STATISTICS` 收集表的行数和大小，`FOR COLUMNS` 额外收集列级统计。表级统计会影响广播 Join 的大小判断，Hive 表尤其需要先执行 `ANALYZE`；列统计则要在开启 CBO 后才会用于选择率估算，Spark 3.2 中 `spark.sql.cbo.enabled` 默认仍是 `false`，如果发现列统计似乎没起作用，先确认这个开关。文件源表的大小通常可以直接从文件元数据推算，但对分区表和高频更新表，统计信息的准确性仍值得检查。

## 处理数据倾斜的顺序

倾斜通常来自某个 key 的数据量远超均值，比如大商户的订单、空值或默认值、某个爆款商品。处理方式按代价从低到高：

先过滤或隔离异常 key。很多倾斜其实是脏数据或不需要参与关联的 key：`NULL`、`unknown`、`-1`。关联前过滤掉或单独拆分处理；`NULL` 在 join 中虽然不会与其他行匹配，但在聚合时会全部落到同一个分区，同样会造成单 task 过大。聚合时可以把少数热点 key 抽出来单独计算，最后 `UNION ALL` 回去，往往比全局加盐简单。

再考虑广播小表。大表关联小维表时，让 Spark 做 `BroadcastHashJoin`，把倾斜的大表数据按分区并行处理，完全避开按关联键重新 Shuffle。可以用 Hint `/*+ BROADCAST(dim) */` 或调 `spark.sql.autoBroadcastJoinThreshold`（默认 10MB）。Spark 3.2 的 AQE 也能在运行期根据实际数据大小把 `SortMergeJoin` 转成 `BroadcastHashJoin`，对应阈值 `spark.sql.adaptive.autoBroadcastJoinThreshold` 默认与静态阈值一致。但广播表会复制到每个 Executor，并先在 driver 端收集，超过几百 MB 就要谨慎；广播超时 `spark.sql.broadcastTimeout` 默认 300 秒，常见于 driver GC 或网络拥塞，不是把超时改大就能解决。

只有前两步都不够时才考虑加盐，并且要把两类场景分开处理。Join 倾斜加盐（扩维表）是给大表每条记录附带 `0..N-1` 的随机盐，把维表按盐值扩成 N 份，按 `(key, salt)` 关联后每条大表记录已唯一命中维表，不需要再做二次聚合；聚合倾斜则采用两阶段聚合，先按 `(key, salt)` 做局部聚合把热点打散，去掉盐后再按原 `key` 全局汇总。盐的个数要按热点大小估算，N 太小没用，太大则小表膨胀、Shuffle 放大，最好只对确认的热点 key 加盐，其他 key 走正常路径。

```scala
// 示例：大表 Join 倾斜加盐（扩维表，Scala，Spark 3.2）
import org.apache.spark.sql.functions._

val saltBuckets = 64
val big = bigDf
  .withColumn("salt", floor(rand() * saltBuckets).cast("int"))
  .withColumn("join_key", concat(col("shop_id").cast("string"), lit("_"), col("salt")))
val small = smallDimDf
  .withColumn("salt", explode(sequence(lit(0), lit(saltBuckets - 1))))
  .withColumn("join_key", concat(col("shop_id").cast("string"), lit("_"), col("salt")))

// 维表按盐值扩容后，大表每条订单已唯一匹配维表，去掉辅助列即可，无需再按 order_id 聚合
val joined = big.join(small.drop("shop_id", "salt"), Seq("join_key"), "left")
  .drop("join_key", "salt")
```

Spark 3.0 起，AQE 就能在运行期拆分 `SortMergeJoin` 的倾斜分区，对 `ShuffledHashJoin` 的倾斜拆分从 Spark 3.2 起支持；同时 Spark 3.2 起 AQE 本身默认开启，`spark.sql.adaptive.skewJoin.enabled` 也默认开启。但 AQE 的倾斜处理要求倾斜分区同时超过大小阈值和倍数阈值：`skewedPartitionThresholdInBytes` 默认 256MB，`skewedPartitionFactor` 默认 5（相对分区大小中位数）；两个条件不满足时不会触发，所以小规模偏移或未达到 256MB 的热点分区仍然要靠手写拆分。AQE 还负责合并过多的小分区（`coalescePartitions.enabled` 默认开启，`advisoryPartitionSizeInBytes` 默认继承 `spark.sql.adaptive.shuffle.targetPostShuffleInputSize`，为 64MB），但它主要覆盖 Shuffle 后的 Join 和分区合并，对 `groupBy` 单 key 倾斜、自定义 `partitionBy` 写出的倾斜、以及 map 端倾斜（上游文件本身不均匀）无能为力。

## Shuffle 与内存

Shuffle 是 Spark 最贵的操作，减少它的手段通常比调内存更有效：

- 避免 `groupByKey`，优先用 `reduceByKey`、`aggregateByKey`，让 map 端先做局部聚合；SQL 聚合一般会自动生成部分聚合阶段，但 `groupByKey` 这类 RDD API 不会，需要自己选对算子。
- 列裁剪和谓词下推：读 Parquet、ORC 只选需要的列，分区表带分区条件；避免 `SELECT *` 后再 `filter`，也减少中间结果序列化体积。
- 合理设置 `spark.sql.shuffle.partitions`，默认 200 对小数据量偏多、对大数据量偏少。经验上让每个分区落在 100–200MB 左右，但更可靠的是观察 Shuffle Read Size 的中位数和 task 数量，让每个 task 执行几秒到几十秒；分区太多会放大调度与任务启动开销，太少则 spill 严重。AQE 的合并优化能缓解初始分区过多，但初始分区数仍然决定大作业的并行上限，不能只靠它兜底。
- 开启 Kryo 序列化（`spark.serializer=org.apache.spark.serializer.KryoSerializer`），相比默认的 Java 序列化体积更小、速度更快；Shuffle 压缩默认开启，`spark.io.compression.codec` 默认是 LZ4，对压缩比要求高可以选 ZSTD，CPU 很紧张时可以考虑 Snappy 或 LZF，但切换前要结合 CPU 和 IO 实测。
- 同一 DataFrame 被多次使用时合理 `persist`，用完 `unpersist`；长 lineage 的迭代计算定期 `checkpoint`，避免恢复时重算整条依赖链。

内存方面，Spark 统一内存模型中执行内存和存储内存共享 `spark.memory.fraction`（默认 0.6，按扣掉 300MB 保留内存后的堆计算）划出的区域，其中存储内存有 `spark.memory.storageFraction`（默认 0.5）作为不被驱逐的保留比例。执行内存不足时会驱逐可驱逐的缓存，不会直接 OOM，但严重的 spill 和 GC 仍会让作业变慢，缓存反复被挤掉也意味着 `persist` 没起到作用。

常见误区是“OOM 就无限加 Executor 内存”。先分清是 `Java heap space`、`GC overhead limit exceeded`，还是 YARN 的 `Container killed for exceeding memory limits`。最后一种通常是堆外或 overhead 不够：`spark.executor.memoryOverhead` 默认取 384MB 与堆的 10% 的较大值，PySpark、堆外缓存和 JVM 元数据都会占用它；另外单 Executor 并发 task 太多（`spark.executor.cores` 过大）会导致每个 task 分到的执行内存和线程栈变小，并发 task 之间的内存争抢也会更严重。driver 端的 OOM 则要单独看 `spark.driver.memory`、`spark.driver.memoryOverhead`，尤其是用了 `collect()` 或大表广播的作业。

## 输入文件、推测执行与广播表

输入文件本身也会倾斜。上游写出少量超大文件或严重不均匀的文件时，map task 本身就不均衡，调 Shuffle 参数无效。文件源读取时每个分区最多打包 `spark.sql.files.maxPartitionBytes`（默认 128MB）的数据，上游可以通过 `repartition`、`coalesce` 或按文件大小重写来控制文件数量与大小；小文件过多则会让打开文件的固定开销占比过高，需要消费端合并小文件。

推测执行救不了倾斜。`spark.speculation` 默认关闭，开启后会重跑运行过慢的 task；倾斜 task 重跑还是同样慢，反而浪费资源。它只适合个别节点硬件抖动、网络慢造成的偶发长尾。

广播表有明确上限。小表在 driver 端收集，超过 driver 可用内存会直接失败；表大小判断依赖统计信息，统计缺失时优化器可能误判不做广播，或者按缺省大小误选广播，必要时用 Hint 显式指定并观察实际数据大小。

缓存和 AQE 会互相影响。缓存后的计划边界、统计信息和分区方式会影响 AQE 的再优化空间，调优时对比开/关缓存、开/关 AQE 的执行计划和 stage 指标，不要同时改一堆参数后归因错误。

倾斜同样会导致 OOM。慢 task 的 Shuffle Read 过大时，除了耗时，还可能把 Executor 打成 OOM；这种情况下加内存只是推迟失败，根因还是热点 key，应该回到过滤、拆分或加盐。

调优时更重要的是让每个 stage 的 task 耗时分布尽量平坦、Shuffle 量与数据量匹配、内存用在需要的地方，把参数表拉满并不能解决问题。每改一组配置，都用 Spark UI 里的任务分布、spill、GC 和执行计划验证效果，比背参数模板可靠得多。

## 参考文档

- [Apache Spark 3.2.0 Documentation — Tuning](https://archive.apache.org/dist/spark/docs/3.2.0/tuning.html)
- [Apache Spark 3.2.0 Documentation — Performance Tuning](https://archive.apache.org/dist/spark/docs/3.2.0/sql-performance-tuning.html)
- [Apache Spark 3.2.0 Documentation — Web UI](https://archive.apache.org/dist/spark/docs/3.2.0/web-ui.html)
- [Apache Spark 3.2.0 Documentation — Job Scheduling](https://archive.apache.org/dist/spark/docs/3.2.0/job-scheduling.html)
- [Databricks Blog — How to Speed up SQL Queries with Adaptive Query Execution](https://www.databricks.com/blog/2020/05/29/adaptive-query-execution-speeding-up-spark-sql-at-runtime.html)
