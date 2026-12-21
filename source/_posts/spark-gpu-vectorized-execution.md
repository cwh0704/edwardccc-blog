---
title: "Spark 性能调优：GPU 与向量化执行初探"
date: 2024-12-10 21:29:00
description: "从 Tungsten 的堆外内存与全阶段代码生成讲起，结合列式向量化和 RAPIDS Accelerator 配置，给出 GPU 加速的适用场景、回退排查与成本对比方法。"
categories:
  - 大数据
tags:
  - Spark
  - GPU
cover: /img/covers/spark-gpu-vectorized-execution.svg
---

一个每天跑的 Spark SQL 聚合任务，一百来 GB 的 Parquet，在 CPU 集群上要几十分钟。看到 RAPIDS Accelerator 的介绍后，直觉是申请一张 GPU、改几个参数就能提速；实际提交后往往快不了多少。打开 `spark.rapids.sql.explain` 会发现，一部分算子跑在 GPU 上，另一部分悄悄回退到 CPU，中间还要来回搬运和转换列式数据。要让 GPU 带来收益，得先弄清 Spark 执行层已经做了什么，以及哪些算子能留在 GPU 上。

<!-- more -->

## Tungsten 和向量化：CPU 侧已经做了哪些事

Spark 从 1.4 开始推进 Tungsten 项目，到 Spark 2.0 全阶段代码生成（whole-stage codegen）默认开启。它解决的是 JVM 对象开销大、GC 压力和虚函数调用多的问题：数据用堆外二进制格式存储，算子尽量流水线化，相邻算子被编译成一段生成代码，减少中间对象和函数调用。读 Parquet 或 ORC 时，默认会走列式向量化读取，一次读一批行（通常是 4096 行）组成 `ColumnarBatch`，避免逐行解析列存带来的巨大开销。Spark 3.x 的 AQE 又在此基础上做运行时计划调整，比如合并小分区、拆分倾斜分区、转换 join 策略。

不过 CPU 侧的向量化更多是“批量读、批量算”，最终代码生成仍偏向逐行循环，只是循环紧凑、分支少。它已经把单机 CPU 的吞吐推得很高，也说明了另一件事：想让 GPU 接上，数据必须以列式批的形式送进显存；如果中间某个算子不认识列式接口，就会退回 CPU 行式执行，产生昂贵的格式转换和拷贝。

RAPIDS Accelerator for Apache Spark 的定位是替换物理计划里的算子。Spark 3.0 起提供插件机制，加载 `com.nvidia.spark.SQLPlugin` 后，插件在逻辑优化完成、进入物理计划阶段时做列式改写，把支持的节点换成 GPU 版本，再通过 JNI 调用基于 cuDF 的算子，在 GPU 内存里完成投影、过滤、聚合、排序、Join 和 Shuffle。它不处理直接操作 RDD 的代码；不支持的表达式、UDF 或数据类型仍然留在 CPU 上执行，所以“部分加速”才是常态。RAPIDS 的发布版本与 Spark 小版本绑定较紧，升级 Spark 前要对照兼容表，例如 2024 年底的 24.12 版本对应 Spark 3.4.4 和 3.5.3。

## 配置与排查：先确认算子在不在 GPU

典型的提交命令会把 GPU 插件、任务级 GPU 配额和并发度一起带上。这里以 YARN 环境为例，YARN 和 Kubernetes 上都需要 GPU 发现脚本或等价的设备发现配置。

```bash
spark-submit \
  --master yarn \
  --deploy-mode cluster \
  --num-executors 4 \
  --executor-cores 4 \
  --executor-memory 16g \
  --conf spark.executor.resource.gpu.amount=1 \
  --conf spark.executor.resource.gpu.discoveryScript=/opt/spark/scripts/getGpusResources.sh \
  --conf spark.task.resource.gpu.amount=0.25 \
  --conf spark.plugins=com.nvidia.spark.SQLPlugin \
  --conf spark.rapids.sql.enabled=true \
  --conf spark.rapids.sql.explain=NOT_ON_GPU \
  --conf spark.rapids.sql.concurrentGpuTasks=2 \
  --conf spark.rapids.memory.pinnedPool.size=4g \
  --conf spark.rapids.sql.batchSizeBytes=1g \
  app.py
```

`spark.task.resource.gpu.amount` 可以是小数，0.25 表示一个 executor 的 4 个任务可以共享同一张 GPU，通常按 executor 核数的倒数来配，让 CPU 任务和 GPU 任务并行度匹配。`spark.rapids.sql.concurrentGpuTasks=2` 控制同一个 executor 内并发使用 GPU 的任务数，它和 `spark.task.resource.gpu.amount` 不是一回事：前者限制实际并发，后者决定调度器如何分配 GPU 资源。并发开得太小，显存和算力吃不满；开得太大，配合过大的 `batchSizeBytes`，就容易 GPU OOM 或频繁 spill。这些值要根据单任务数据规模和显存实测调整，没有统一答案。

排查时先看算子去向。`spark.rapids.sql.explain` 默认就是 `NOT_ON_GPU`，只把没上 GPU 的算子和原因打到 driver 日志；设为 `ALL` 会标注计划里每个算子的位置，但日志量很大，只适合调试，不要在生产长期开启。也可以直接看物理计划：

```python
from pyspark.sql import functions as F

df = spark.read.parquet("s3a://lakehouse/dwd/orders/dt=2024-12-09")
result = (
    df.filter(F.col("status") == "PAID")
      .groupBy("city")
      .agg(F.sum("amount").alias("amount_sum"),
           F.countDistinct("user_id").alias("user_cnt"))
)
result.explain("formatted")
```

计划里能上 GPU 的算子会显示为 `GpuProject`、`GpuHashAggregate` 之类的节点；结合 driver 日志里的回退原因可以定位剩余 CPU 部分。常见回退包括：Python 或 Scala 自定义 UDF（Scala UDF 可以尝试开启 UDF 编译选项）、部分正则表达式和 JSON 函数、受时区限制的时间戳算子（不少实现只支持 UTC）、不支持的数据类型如 `CalendarInterval` 或某些嵌套子类型，以及窗口上的 `collect_list`/`collect_set`（默认因内存占用关闭）。回退本身可以接受，麻烦的是它发生在 Shuffle 中间：GPU 算完转成行式、Shuffle 完又转回列式，两侧都要付转换和拷贝成本。能改写的逻辑尽量用内置表达式，把 UDF 换成 Spark SQL 内置函数；如果某段无论如何都要回退，考虑把它拆到单独的 CPU 步骤，减少来回切换。

## GPU 和 CPU 的成本怎么比较

衡量 GPU 加速不能只看“跑得快了几倍”。比较合理的做法是在同一份数据快照、同一套 Spark 版本和作业代码下，只改变执行资源配置，记录端到端耗时、消耗的 CPU 核时和 GPU 时、Shuffle 与 spill 字节数、GPU 利用率和显存占用。还要把 GPU 调度等待、镜像启动和数据读取算进去，这些是固定开销，短作业的大部分收益会被它们抵消。

成本对比可以写成简单的公式：CPU 方案成本等于核时乘以核时单价，GPU 方案成本等于 GPU 时乘以 GPU 单价再加上配套 CPU 核时成本。举个假设的例子说明算法：一个 100 GB 左右的 Parquet 聚合，CPU 侧用 16 核跑 40 分钟，折合约 10.7 核时；GPU 侧用 1 张卡加 4 核跑 12 分钟，折合 0.2 GPU 时加 0.8 核时。如果 GPU 单价低于被省下的核时差价，这笔账才划算。这里的数字只是演示换算方式，真实决策必须用自己集群的报价和作业实测。

这个例子也带出几个限制。数据读取和写入如果本身受对象存储带宽限制，换 GPU 并不会让 IO 变快，加速比会被阿姆达尔定律压住。任务太短不值得做：GPU 镜像大、启动慢，提交和申请资源的固定开销可能超过计算本身。数据倾斜严重的 Join 和聚合在 GPU 上同样难受，而且单卡显存远小于主机内存，某个热点分区一大就直接 OOM。依赖大量自定义代码、字符串解析或复杂 UDF 的作业，GPU 能覆盖的比例很低，剩下的回退部分还要承担格式转换成本。

## 先优化 CPU 侧再引入 GPU

如果集群里还没有 GPU，性价比最高的第一步是把 CPU 侧能做的优化做完：确认 Parquet 用了列式读取，分区裁剪和谓词下推生效，没有多余的类型转换和无效 Shuffle，AQE 打开并观察倾斜分区有没有被拆开。这些优化没有额外硬件成本。确认作业是计算密集型、单次运行足够长、核心算子能被 GPU 覆盖之后，再引入 RAPIDS 做小流量对比，才是稳妥的路径。

上线后重点盯三个信号：回退算子的占比是否突然升高；GPU 显存和利用率是否匹配，利用率长期很低多半是并发、batch 或任务划分没配好；成本监控按作业统计 GPU 卡时，防止作业变快但账单也变贵。多租户场景下还要留意单卡共享的隔离有限，一个任务把显存打满会影响同卡上的其他任务，关键作业最好独占或单独规划资源池。GPU 加速解决的是算力瓶颈，前提仍然是执行计划和数据布局本身合理。

## 参考文档

- [Apache Spark 3.5.3 Documentation — SQL Performance Tuning](https://archive.apache.org/dist/spark/docs/3.5.3/sql-performance-tuning.html)
- [Apache Spark 3.5.3 Documentation — Tuning](https://archive.apache.org/dist/spark/docs/3.5.3/tuning.html)
- [NVIDIA Spark RAPIDS User Guide 24.12 — Overview](https://archive.docs.nvidia.com/spark-rapids/user-guide/24.12/getting-started/overview.html)
- [NVIDIA Technical Blog — GPUs for ETL? Run Faster, Less Costly Workloads with RAPIDS Accelerator](https://developer.nvidia.com/blog/gpus-for-etl-run-faster-less-costly-workloads-with-nvidia-rapids-accelerator-for-apache-spark-and-databricks/)
- [NVIDIA Technical Blog — GPUs for ETL? Optimizing ETL Architecture for Apache Spark SQL Operations](https://developer.nvidia.com/blog/gpus-for-etl-optimizing-etl-architecture-for-apache-spark-sql-operations/)
