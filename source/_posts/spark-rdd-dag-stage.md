---
title: "Spark 核心概念：RDD、DAG 与 Stage"
date: 2021-01-17 21:07:00
description: "从一次 reduceByKey 引发的 Shuffle 讲起，梳理 RDD 分区、血缘与惰性求值，窄宽依赖如何切分 DAG 的 Stage，以及缓存、分区数和数据倾斜等实践要点。"
categories:
  - 大数据
tags:
  - Spark
  - RDD
cover: /img/covers/spark-rdd-dag-stage.svg
---

本地写了一个统计词频的小作业，逻辑只有 map、reduce 两步，Spark UI 上却出现了两个 Stage：前一个 Stage 有 8 个 task，后一个 Stage 有 200 个 task（`reduceByKey` 显式指定了 200 个分区），几秒钟的作业大部分时间花在第二阶段。原因很简单，`reduceByKey` 是宽依赖，它在 DAG 里把作业切成两个 Stage，中间隔着一次 Shuffle。

<!-- more -->

## RDD 是什么：分区、不可变与血缘

RDD（Resilient Distributed Dataset）是 Spark 最早的计算抽象。它对外看起来像一个分布式的不可变集合，内部由五部分组成：一组分区、一个作用于每个分区的计算函数、对其他 RDD 的依赖列表、可选的分区器（哈希分区或范围分区），以及可选的优先位置。分区是并行的基本单位，一个分区对应一个 task。

因为不可变，对 RDD 做转换不会修改原数据，而是生成一个新的 RDD，并记录下“我是由谁、经过什么函数算出来的”，这条链就是血缘（lineage）。节点挂掉时，Spark 可以按血缘从上游重新计算丢失的分区，而不是依赖数据多副本存储。代价是血缘链太长时，失败重算代价会很大，需要 `checkpoint` 或缓存来截断。RDD 的 `checkpoint()` 要求先用 `SparkContext.setCheckpointDir` 指定可靠存储目录，标记后要等某个 action 执行结束才会由 `doCheckpoint` 触发物化，内部会再提交一个作业把数据写到检查点目录；RDD 还提供 `localCheckpoint()`，直接复用缓存层截断血缘，速度更快，但 executor 丢失时检查点数据可能一起丢失，也不适合开启动态资源分配的场景。

`sc.textFile(path, 8)` 会结合文件分片和 `minPartitions` 决定分区数，返回的是 `HadoopRDD` 之上包了一层 `MapPartitionsRDD`。第二个参数是“至少多少分区”的提示，最终分区数仍受文件大小、块大小和压缩格式影响：一个不可切分的 gzip 文件不管传多大的 `minPartitions`，通常也只有一个分区。每行记录本身并没有被读进内存，RDD 里存的是“如何读”的描述。

## 转换、行动与惰性求值

转换（Transformation）是惰性的，比如 `map`、`filter`、`flatMap`、`groupByKey`；行动（Action）才会触发提交作业，比如 `count`、`collect`、`take`、`saveAsTextFile`。`cache` 和 `persist` 看起来像设置属性，其实也是惰性的：第一次遇到行动操作时，数据才真正写进缓存，之后复用这个 RDD 的其他行动才能命中。`cache()` 等价于 `persist(StorageLevel.MEMORY_ONLY)`，内存放不下时分区会被丢弃并在下次用到时重算，所以会被多次使用且重算成本高的 RDD 更常用 `MEMORY_AND_DISK`。

```scala
val lines = sc.textFile("hdfs:///data/logs/2021-01-16/*.log", 8)
val pairs = lines.flatMap(_.split("\\s+")).map(w => (w, 1))
// reduceByKey 是宽依赖，会在 Shuffle 处切出一个新 Stage
val counts = pairs.reduceByKey(_ + _, 200)

println(counts.toDebugString)        // 查看血缘与分区数
counts.saveAsTextFile("hdfs:///tmp/wc-out")
```

`toDebugString` 的输出是一棵缩进树，每条 RDD 前的括号里是分区数，`ShuffledRDD` 说明这里发生过 Shuffle。调试时看它比看日志直观得多：分区数不合理、缓存挂在错误位置、血缘越来越长，都能一眼看出来。

## DAG 与 Stage：以 Shuffle 为边界

行动触发后，DAGScheduler 从最终 RDD 反向遍历依赖，生成一张有向无环图（DAG），再按照依赖类型切分 Stage。判定规则只有一条：遇到宽依赖（ShuffleDependency）就切开。相邻的窄依赖尽量留在同一个 Stage 里，形成流水线式的窄依赖链，中间结果不落盘。每个 Stage 最终会转换成一组 task 交给 TaskScheduler；前面的 Shuffle 阶段是 ShuffleMapStage，最后输出结果的阶段是 ResultStage。

- **窄依赖**：每个父分区最多被一个子分区使用，例如 `map`、`filter`、`union`、经过 co-partition 的 `join`。失败只需要重算对应的父分区。
- **宽依赖**：同一个父分区会被多个子分区使用，例如 `groupByKey`、`reduceByKey`、`repartition`、`sortByKey`。需要把父分区的数据按目标分区重新分发，也就是 Shuffle。`sortByKey` 还比较特殊，它用 RangePartitioner 对 key 采样切分边界，提交前会额外触发一个小作业做采样。

一个 Stage 的 task 数量等于该 Stage 最后一个 RDD 的分区数。上面例子中，`textFile` 设了 8 个分区，Shuffle 前一个 Stage 是 8 个 task；`reduceByKey` 显式传了 200，结果 Stage 就是 200 个 task。如果不显式指定分区数，则取决于父 RDD 的分区器或 `spark.default.parallelism` 的取值：`local` 模式下默认并行度一般是核数，集群模式下由 executor 总核数决定。一个容易被忽略的点是，RDD 路径的默认并行度受 `spark.default.parallelism` 控制，而 `spark.sql.shuffle.partitions` 只管 DataFrame/Spark SQL，两者不要混用。

## 宽依赖为什么代价高

Shuffle 要把 map 端结果写成本地临时文件，再通过网络传给 reduce 端拉取，期间还有排序、反序列化和磁盘 IO，数据量一大还会触发溢写和压缩。同为聚合，`groupByKey` 会把同 key 的所有 value 原样传给一个 task，网络传输量大且容易 OOM；`reduceByKey` 会先在 map 端做局部合并（类似 MapReduce 的 combiner），每个 key 只发一条局部结果出去。本地测试里，几十万条日志做词频统计，两种写法差出一个数量级并不少见。`aggregateByKey`、`combineByKey` 也是同一思路，只是允许自定义初始值和合并函数。

`coalesce` 和 `repartition` 也常被混用：`repartition(n)` 一定触发全量 Shuffle；`coalesce(n)` 默认只合并已有分区、尽量不 Shuffle，最终形成窄依赖，因此只能减少分区数，传大于当前分区数的值不会生效。想要“减少分区同时重分布”，要显式传 `shuffle = true`，此时内部会插入 Shuffle 步骤，上游仍然并行执行。

## 缓存、分区与常见坑

- **缓存放在哪**：`cache` 应该放在被复用且计算昂贵的 RDD 上，尤其是宽依赖之后。缓存在宽依赖之后，第二次行动可以直接复用 Shuffle 结果；缓存在宽依赖之前，只省掉上游计算，Shuffle 仍要重做。内存紧张时用 `MEMORY_AND_DISK`，否则分区被淘汰后仍要重算；用完记得 `unpersist`。
- **分区数**：分区太小或太多都不好，前者并行度低，后者调度开销和 Shuffle 碎片变大。RDD 的默认并行度受运行模式影响，重要作业最好显式传分区数。调整分区优先在 Shuffle 之后用 `coalesce` 合并小分区，尽量别在中间随意 `repartition`。
- **数据倾斜**：少数 key 数据量远大于其他 key 时，对应 task 成为长尾，Spark UI 上表现为少数 task 耗时远超中位数。`groupByKey` 会放大这个问题；可以把热点 key 加随机前缀做两阶段聚合，或者先采样看 key 分布。Spark 3.0 的自适应查询执行（AQE，`spark.sql.adaptive.enabled` 当时默认关闭）能处理部分 SQL 倾斜 join，通过 `spark.sql.adaptive.skewJoin.enabled` 拆分倾斜分区，但 RDD 路径不受益。
- **`mapPartitions` 的陷阱**：适合复用数据库连接、批量初始化资源，但一个分区对应一个迭代器，只能消费一次；失败重试会重新执行整个分区的函数，外部副作用要幂等；分区很大时一次性物化整个迭代器还会带来内存峰值。

RDD 的优势是控制粒度细，适合非结构化数据清洗和需要自定义分区、自定义算子的场景；但日常的统计分析，用 DataFrame/Spark SQL 让优化器做列裁剪和谓词下推，通常比手写 RDD 更省心。下一篇文章会从执行计划的角度看 Spark SQL 是怎么把一条 SQL 变成可执行任务的。

## 参考文档

- [Spark 3.0.1 Documentation — RDD Programming Guide](https://archive.apache.org/dist/spark/docs/3.0.1/rdd-programming-guide.html)
- [Spark 3.0.1 Documentation — Job Scheduling](https://archive.apache.org/dist/spark/docs/3.0.1/job-scheduling.html)
- [Spark 3.0.1 Documentation — Tuning Spark](https://archive.apache.org/dist/spark/docs/3.0.1/tuning.html)
- [Apache Spark: core concepts, architecture and internals](https://datastrophic.io/core-concepts-architecture-and-internals-of-apache-spark/#splitting-dag-into-stages)
- [Understanding Apache Spark Shuffle](https://www.philipp-brunenberg.de/entries/understanding-spark-shuffle.html)
