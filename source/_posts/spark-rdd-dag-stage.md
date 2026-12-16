---
title: "Spark 核心概念：RDD、DAG 与 Stage"
date: 2021-01-17 21:07:00
description: "从一次 groupByKey 引发的 Shuffle 讲起，梳理 RDD 的分区、血缘与惰性求值，窄依赖和宽依赖如何切分 DAG 中的 Stage，以及缓存的放置、分区数设置和数据倾斜等实践要点。"
categories:
  - 大数据
tags:
  - Spark
  - RDD
cover: /img/covers/spark-rdd-dag-stage.svg
---

本地写了一个统计词频的小作业，逻辑只有 map、reduce 两步，Spark UI 上却出现了两个 Stage：前一个 Stage 有 8 个 task，后一个 Stage 有 200 个 task（`reduceByKey` 显式指定了 200 个分区），几秒钟的作业大部分时间花在第二阶段。原因很简单——`reduceByKey` 是宽依赖，它在 DAG 里把作业切成两个 Stage，中间隔着一次 Shuffle。

<!-- more -->

## RDD 是什么：分区、不可变与血缘

RDD（Resilient Distributed Dataset）是 Spark 最早的计算抽象。它对外看起来像一个分布式的不可变集合，内部由五部分组成：一组分区、一个作用于每个分区的计算函数、对其他 RDD 的依赖列表、可选的分区器（哈希分区或范围分区），以及可选的优先位置。分区是并行的基本单位，一个分区对应一个 task。

因为不可变，对 RDD 做转换不会修改原数据，而是生成一个新的 RDD，并记录下“我是由谁、经过什么函数算出来的”，这条链就是血缘（lineage）。节点挂掉时，Spark 可以按血缘从上游重新计算丢失的分区，而不是依赖数据多副本存储。代价是血缘链太长时，失败重算代价会很大，需要 `checkpoint` 或缓存来截断。

`sc.textFile(path, 8)` 会结合文件分片和 `minPartitions` 决定分区数，返回的是 `HadoopRDD` 之上包了一层 `MapPartitionsRDD`。每行记录本身并没有被读进内存，RDD 里存的是“如何读”的描述。

## 转换、行动与惰性求值

转换（Transformation）是惰性的，比如 `map`、`filter`、`flatMap`、`groupByKey`；行动（Action）才会触发提交作业，比如 `count`、`collect`、`take`、`saveAsTextFile`。`cache` 和 `persist` 看起来像设置属性，其实也是惰性的：第一次遇到行动操作时，数据才真正写进缓存，之后复用这个 RDD 的其他行动才能命中。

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

行动触发后，DAGScheduler 从最终 RDD 反向遍历依赖，生成一张有向无环图（DAG），再按照依赖类型切分 Stage。判定规则只有一条：遇到宽依赖（ShuffleDependency）就切开。相邻的窄依赖尽量留在同一个 Stage 里，形成流水线式的窄依赖链，中间结果不落盘。

- **窄依赖**：每个父分区最多被一个子分区使用，例如 `map`、`filter`、`union`、经过 co-partition 的 `join`。失败只需要重算对应的父分区。
- **宽依赖**：同一个父分区会被多个子分区使用，例如 `groupByKey`、`reduceByKey`、`repartition`、`sortByKey`。需要把父分区的数据按目标分区重新分发，也就是 Shuffle。

一个 Stage 的 task 数量等于该 Stage 最后一个 RDD 的分区数。上面例子中，`textFile` 设了 8 个分区，Shuffle 前一个 Stage 是 8 个 task；`reduceByKey` 显式传了 200，结果 Stage 就是 200 个 task。如果不显式指定分区数，则取决于父 RDD 的分区器或 `spark.default.parallelism` 的取值。

## 宽依赖为什么代价高

Shuffle 要把 map 端结果写成本地临时文件，再通过网络传给 reduce 端拉取，期间还有排序、反序列化和磁盘 IO。同为聚合，`groupByKey` 会把同 key 的所有 value 原样传给一个 task，网络传输量大且容易 OOM；`reduceByKey` 会先在 map 端做局部合并（类似 MapReduce 的 combiner），每个 key 只发一条局部结果出去。本地测试里，几十万条日志做词频统计，两种写法差出一个数量级并不少见。

`coalesce` 和 `repartition` 也常被混用：`repartition(n)` 一定触发全量 Shuffle；`coalesce(n)` 默认只合并已有分区、尽量不 Shuffle，因此只能减少分区数。想要“减少分区同时重分布”，要显式传 `shuffle = true`。

## 缓存、分区与常见坑

- **缓存放在哪**：`cache` 应该放在被复用且计算昂贵的 RDD 上，尤其是宽依赖之后。放在宽依赖之前，重算时依然要过 Shuffle，缓存的意义打折。内存紧张时用 `MEMORY_AND_DISK`，否则分区被淘汰后仍要重算；用完记得 `unpersist`。
- **分区数**：分区太小或太多都不好，前者并行度低，后者调度开销和 Shuffle 碎片变大。RDD 的默认并行度受运行模式影响，重要作业最好显式传分区数。Spark SQL 的 `spark.sql.shuffle.partitions` 只管 DataFrame/SQL，不管 RDD。
- **数据倾斜**：少数 key 数据量远大于其他 key 时，对应 task 成为长尾，Spark UI 上表现为少数 task 耗时远超中位数。`groupByKey` 会放大这个问题；可以把热点 key 加随机前缀做两阶段聚合，或者先采样看 key 分布。Spark 3.0 的自适应查询执行（AQE）能处理部分 SQL 倾斜 join，但 RDD 路径不受益。
- **`mapPartitions` 的陷阱**：适合复用数据库连接、批量初始化资源，但一个分区对应一个迭代器，只能消费一次；失败重试会重新执行整个分区的函数，外部副作用要幂等。

RDD 的优势是控制粒度细，适合非结构化数据清洗和需要自定义分区、自定义算子的场景；但日常的统计分析，用 DataFrame/Spark SQL 让优化器做列裁剪和谓词下推，通常比手写 RDD 更省心。下一篇文章会从执行计划的角度看 Spark SQL 是怎么把一条 SQL 变成可执行任务的。
