---
title: "Spark on YARN 作业提交与资源调度"
date: 2021-10-23 16:45:00
description: "从提交参数与部署模式讲起，拆解应用主控、执行器与 YARN 容器的申请过程，分析队列配额、动态分配与内存开销，并总结容器被杀和数据倾斜的排查方法。"
categories:
  - 大数据
tags:
  - Spark
  - YARN
cover: /img/covers/spark-on-yarn-resource-scheduling.svg
---

一个 Spark 作业提交后长时间停在 ACCEPTED，或者跑了一半 Executor 陆续消失，日志里只有一句 `Container killed by YARN for exceeding memory limits`。多数时候问题不在业务代码，而在资源模型没有对齐：Spark 看到的 `executor-memory` 和 YARN 看到的 Container 内存并不是同一个数，ApplicationMaster 和 Executor 又都要受队列配额约束。把提交链路和资源申请过程弄清楚，很多看起来玄学的问题都能落到具体参数上。

<!-- more -->

## 提交链路与部署模式

`spark-submit` 在 `yarn` 模式下做的事可以拆成几步：客户端把应用提交给 ResourceManager，RM 先在某个 NodeManager 上拉起一个 Container 运行 ApplicationMaster。`deploy-mode=cluster` 时，Driver 就运行在这个 AM 里，AM 向 RM 申请 Executor 所需的 Container，Executor 启动后反向注册到 Driver，Driver 再把任务分发给它们。`deploy-mode=client` 时 Driver 留在提交机本地，AM 只负责申请 Executor，不需要反向连到提交机的场景还好，一旦提交机和集群网络不通、或者提交终端关闭，作业就会失败。

生产作业基本选择 cluster 模式：生命周期和 YARN 应用绑定，Driver 日志可以通过 `yarn logs` 收集，也不依赖某台跳板机。client 模式更适合 `spark-shell` 和本地调试，因为它能直接在终端看到日志。

```bash
spark-submit \
  --master yarn \
  --deploy-mode cluster \
  --name order-daily-agg \
  --queue etl \
  --class com.example.OrderDailyAgg \
  --num-executors 8 \
  --executor-cores 2 \
  --executor-memory 4g \
  --driver-memory 2g \
  --conf spark.executor.memoryOverhead=1g \
  --conf spark.yarn.maxAppAttempts=2 \
  --conf spark.sql.shuffle.partitions=200 \
  hdfs:///apps/jars/order-daily-agg.jar \
  --dt 2021-10-20
```

## Executor 内存与 Container 的关系

YARN 按 Container 分配资源，一个 Executor 对应一个 Container。Container 申请的内存等于 `executor-memory` 加上 `spark.executor.memoryOverhead`，附加开销包含 JVM 元空间、线程栈、直接内存、本地库以及 PySpark 的 Python 进程；不显式配置时默认取 `max(0.10 * executorMemory, 384m)`。如果只配了 4g 堆内存却没给足堆外开销，JVM 实际占用的物理内存超过 Container 上限，NodeManager 会直接杀掉容器，Spark 侧表现为 Executor lost，重试几次后作业失败，这种问题在 Spark 日志里通常看不到 OOM 堆栈。

所以调内存时要分清两种死法：日志里出现 `Container killed by YARN` 或退出码 137，优先加 `memoryOverhead`、减少单 Executor 的 core 数以降低线程和缓冲区开销，或者缩小堆让总内存不超；日志里出现 `java.lang.OutOfMemoryError: Java heap space`，才考虑调整 `executor-memory` 或优化数据分布。另一个常见坑是 Driver：在 Driver 上 `collect()` 大结果集、广播大表、或者把维度数据全部拉到本地，可能触发 `Total size of serialized results is bigger than spark.driver.maxResultSize`（默认 1g），正确做法是减少 Driver 收集，把结果写到 HDFS 或让计算留在 Executor 侧，而不是单纯把 `driver-memory` 和 `maxResultSize` 一起调大。

CPU 同样受 YARN 约束。Vcore 的请求量是 `executor-cores × Executor 数` 加上 AM 占用的 vcore，NodeManager 暴露的 vcore 总数不足时，即使内存还有剩余，Executor 也只能排队。集群里最容易被忽略的是容器碎片：队列空闲的 4g 内存分散在几个节点、每个节点又只剩一个 vcore，大规格 Executor 就是申请不出来，适当缩小单 Executor 规格反而更容易被调度。

## 队列、本地性与动态资源分配

作业卡在 ACCEPTED，先看队列。Capacity Scheduler 给每个队列设置了容量上限和最大容量，ApplicationMaster 也占资源，如果并发应用过多，AM 用满了 `maximum-am-resource-percent` 配额，新提交的作业连 AM Container 都拿不到，只能停留在 ACCEPTED；这时调大 AM 配额或拆到独立队列比继续加 Executor 有效。Executor 申请不到则可能在 RM 页面看到容器等待，需要检查队列当前使用量、其他队列是否占用以及是否有高优先级作业抢占。

数据本地性方面，Spark 调度任务时有 `PROCESS_LOCAL`、`NODE_LOCAL`、`RACK_LOCAL`、`ANY` 几个级别，YARN 把 Container 分配到哪台机器不由 Spark 单方面决定。`spark.locality.wait` 控制任务等待本地数据的时长，默认 3 秒左右；等待太短，任务被发到远端节点读取 HDFS 数据，网络成了瓶颈；等待太长，CPU 空转。数据量大的 ETL 作业通常适当调大并观察 Spark UI 中每个 locality 级别完成的任务比例。

动态资源分配适合波峰波谷明显的共享集群。开启后 Spark 根据待处理任务数增减 Executor，空闲超时后释放，避免作业占着资源不干活：

```properties
spark.master                     yarn
spark.submit.deployMode          cluster
spark.dynamicAllocation.enabled  true
spark.shuffle.service.enabled    true
spark.dynamicAllocation.minExecutors   2
spark.dynamicAllocation.maxExecutors   20
spark.dynamicAllocation.executorIdleTimeout       60s
spark.dynamicAllocation.cachedExecutorIdleTimeout 10m
```

这里 `spark.shuffle.service.enabled=true` 依赖 NodeManager 上配置的外部 Shuffle Service（YARN 的辅助服务 `spark_shuffle`）。原因是 Executor 被回收后，它之前写下的 shuffle 文件还要被其他阶段读取，Shuffle Service 独立于 Executor 进程存活，才能安全释放容器。Spark 3.0 之后也支持通过 `spark.dynamicAllocation.shuffleTracking.enabled=true` 跟踪 shuffle 数据的引用关系，不依赖外部服务，但旧版本或 CDH 里带 Spark 2.4 的环境仍需配置 Shuffle Service。另外开启动态分配后 `--num-executors` 会被忽略，初始数量由 `initialExecutors` 等参数决定；释放 Executor 会连带丢弃它缓存的数据，缓存很重的作业要调大 `cachedExecutorIdleTimeout` 或缓存到磁盘。

## 故障排查与常见坑

排查的第一步是确认作业状态和真实退出原因，而不是只盯着 Driver 日志：

```bash
yarn application -list -appStates ACCEPTED,RUNNING
yarn application -status application_1620000000000_0001 | grep -E 'State|Queue|Progress'
yarn logs -applicationId application_1620000000000_0001 | grep -iE 'Container killed|OutOfMemory|Lost executor'
```

Executor 被杀之后要到 NodeManager 日志里看 `killed by container` 的记录和实际内存使用，才能判断是堆外开销不足还是节点本身内存超卖；如果作业长时间卡在某个 Stage，看 Spark UI 里该 Stage 的任务耗时分布，绝大多数任务几秒完成、少数任务跑几十分钟，基本就是数据倾斜。倾斜的常见来源是 Join 或 GroupBy 的 Key 分布极不均，比如用空值或默认值做 Key。处理方式包括提前过滤无效 Key、对小表使用广播 Join 避免 Shuffle、对热点 Key 加盐做两阶段聚合；Spark 3.x 的 AQE 能自动合并小分区并处理部分倾斜 Join，但需要正确设置 `spark.sql.adaptive.enabled` 和 `spark.sql.adaptive.skewJoin.enabled`，且在 3.2 之前默认是关闭的，不能想当然地以为它在生效。

最后两个容易忽略的坑。其一是输出小文件：Shuffle 后默认 200 个分区直接写表，长时间累积会让下游 Hive 查询被小文件拖慢，写入前用 `coalesce` 或 `repartition` 控制文件数，但要避免用 `coalesce(1)` 把大作业压成单任务。其二是推测执行：任务缓慢时 Spark 可以启动副本任务，但如果输出端不是幂等写入，比如直接 JDBC Append 或普通 Kafka 生产，两个副本都成功就可能重复写入，这类作业要关闭推测执行并保证消费端或数据库有唯一键去重。调参之前先确认瓶颈在资源、内存模型还是数据分布，否则把 Executor 数量和内存一路加大，往往只是把失败时间往后拖而已。
