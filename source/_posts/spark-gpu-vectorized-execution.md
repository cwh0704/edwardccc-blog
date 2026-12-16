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

本地有一个每天跑的 Spark SQL 聚合任务，一百来 GB 的 Parquet，CPU 集群上大概要几十分钟。看到 RAPIDS Accelerator 的介绍后，我兴致勃勃地申请了一张 GPU，提交作业时只改了几个参数，结果作业并没有快多少。打开 `spark.rapids.sql.explain` 才发现，一部分算子在 GPU 上跑，另一部分悄悄回退到了 CPU，中间来回搬运列式数据。于是回头把 Spark 的执行层和 GPU 加速的边界重新捋了一遍。

<!-- more -->

## Tungsten 和向量化：CPU 侧已经做了哪些事

Spark 2.x 之后，执行引擎的核心是 Tungsten。它解决的是 JVM 对象开销大、GC 压力和虚函数调用多的问题：数据用堆外二进制格式存，算子尽量流水线化，然后通过 whole-stage codegen 把相邻算子编译成一段生成代码，减少中间对象和函数调用。读 Parquet 或 ORC 时，默认会走列式向量化读取，一次读一批行（例如 4096 行）组成 ColumnarBatch，避免逐行解析列存带来的巨大开销。

不过 CPU 侧的向量化更多是“批量读、批量算”，最终代码生成仍偏向逐行循环，只是循环紧凑、分支少。它已经把单机 CPU 的吞吐推得很高，但也说明了另一件事：想让 GPU 接上，数据必须以列式批的形式送进显存；如果中间某个算子不认识列式接口，就会退回 CPU 行式执行，产生昂贵的格式转换和拷贝。

RAPIDS Accelerator for Apache Spark 的定位就是替换物理计划里的算子。它以 Spark 插件的方式在 Catalyst 优化之后做计划重写，把支持的节点换成 GPU 版本，再通过 JNI 调用基于 cuDF 的算子，在 GPU 内存里完成投影、过滤、聚合、排序、Join 和 Shuffle。不支持的表达式、UDF 或某些数据类型仍然留在 CPU 上执行，所以“部分加速”才是常态。

## 配置与排查：先确认算子在不在 GPU

一个典型的提交命令如下，重点是把 GPU 插件、任务级 GPU 配额和并发度配好。这里以 YARN 环境为例，Kubernetes 上还需要设备插件和 Pod 资源声明配合。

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
  --conf spark.plugins=com.nvidia.spark.rapids.RapidsPluginDef \
  --conf spark.rapids.sql.enabled=true \
  --conf spark.rapids.sql.explain=NOT_ON_GPU \
  --conf spark.rapids.sql.concurrentGpuTasks=2 \
  --conf spark.rapids.memory.pinnedPool.size=4g \
  --conf spark.rapids.sql.batchSizeBytes=1g \
  app.py
```

`spark.task.resource.gpu.amount=0.25` 表示一个 GPU 上可以同时调度四个任务，配合 `concurrentGpuTasks` 在显存允许的范围内提高利用率。如果把 GPU 当成独占资源，每个 executor 只跑一个任务，经常会出现显存还有余量、算力也没吃满的情况；反过来并发开得太大，batchSizeBytes 又偏大，就容易 GPU OOM 或频繁 spill。这两个参数要根据单任务的数据规模和显存实测调整，没有统一值。

排查时先看物理计划：

```python
df = spark.read.parquet("s3a://lakehouse/dwd/orders/dt=2024-12-09")
result = (
    df.filter("status = 'PAID'")
      .groupBy("city")
      .agg({"amount": "sum", "user_id": "count_distinct"})
)
result.explain("formatted")
```

如果开启了 explain 选项，计划里会标出每个算子是放在 GPU 还是 CPU，以及回退原因。常见回退包括：自定义 UDF、正则和字符串处理、某些日期函数、不支持的 decimal 精度或集合类型、以及 `collect_list` 之类的聚合。回退不可怕，可怕的是它发生在 Shuffle 中间，导致 GPU 算完转成行式、Shuffle 完又转回列式。能改写的逻辑尽量用内置表达式，或者把 UDF 换成 Spark SQL 函数；如果某段无论如何都要回退，考虑把它拆到单独的 CPU 步骤，减少来回切换。

## GPU 和 CPU 的成本怎么比较

衡量 GPU 加速不能只看“跑得快了几倍”。比较合理的做法是在同一份数据快照、同一套 Spark 版本下，只改变执行资源配置，记录端到端耗时、消耗的 CPU 核时和 GPU 时、Shuffle 与 spill 字节数、GPU 利用率和显存占用。还要把 GPU 调度等待、镜像启动和数据读取算进去，这些是固定开销，小作业会被它们吃掉大部分收益。

成本对比可以写成简单的公式：CPU 方案成本等于核时乘以核时单价，GPU 方案成本等于 GPU 时乘以 GPU 单价再加上配套 CPU 核时成本。举个本地验证的示例：一个 100 GB 左右的 Parquet 聚合，CPU 侧用 16 核跑 40 分钟，折合约 10.7 核时；GPU 侧用 1 张卡加 4 核跑 12 分钟，折合 0.2 GPU 时加 0.8 核时。如果 GPU 单价低于被省下的核时差价，这笔账才划算。数字只是说明算法，真实决策必须用自己集群的报价和作业实测。

这个例子也暴露了几个边界。第一，数据读取和写入如果本身受对象存储带宽限制，换 GPU 并不会让 IO 变快，加速比会被阿姆达尔定律压住。第二，任务太短时不值得：GPU 镜像大、启动慢，提交和申请资源的固定开销可能超过计算本身。第三，数据倾斜严重的 Join 和聚合在 GPU 上同样难受，而且 GPU 内存比主机内存小得多，某个热点分区一大就直接 OOM。第四，依赖大量自定义代码、字符串解析或复杂 UDF 的作业，GPU 能覆盖的比例很低。

## 落地建议与踩坑清单

如果集群里还没有 GPU，性价比最高的第一步其实是把 CPU 侧吃干：确认 Parquet 用了列式读取、分区裁剪和谓词下推生效、没有多余的类型转换和无效 Shuffle，AQE 打开并观察倾斜分区有没有被拆开。这些优化没有额外硬件成本。确认作业是计算密集型、单次运行足够长、核心算子能被 GPU 覆盖之后，再引入 RAPIDS 做小流量对比，才是稳妥的路径。

上线后我重点盯三个信号：回退算子的占比是否突然升高；GPU 显存和利用率是否匹配，利用率长期很低多半是并发或 batch 没配好；成本监控按作业统计 GPU 卡时，防止作业变快但账单也变贵。还要注意多租户场景下单卡共享隔离有限，一个作业把显存打满会影响同卡其他任务。GPU 加速是让已有瓶颈换个硬件继续跑，而不是绕过对执行计划和数据布局的理解。
