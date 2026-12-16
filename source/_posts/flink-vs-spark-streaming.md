---
title: "Flink 还是 Spark Streaming：实时计算选型"
date: 2021-03-23 21:44:00
description: "从微批与原生流的处理模型差异出发，比较 Flink 与 Spark Streaming 在延迟、事件时间、状态规模和 Exactly-Once 保证上的取舍，并给出结合团队存量技术栈的选型判断。"
categories:
  - 大数据
tags:
  - Flink
  - Spark Streaming
cover: /img/covers/flink-vs-spark-streaming.svg
---

团队离线链路一直用 Spark，最近要接一条实时订单指标。讨论选型时出现两种声音：一种说 Spark Structured Streaming 批流一套代码，运维也熟；另一种说实时场景就该上 Flink。两边都没错，但选型不能只看热度，要看延迟目标、状态规模、事件时间语义和团队已有的运行体系。

<!-- more -->

## 处理模型：微批与逐条流

Spark Streaming 的 DStream 本质是把输入流按时间切成一个个小批次，每个批次是一个 RDD，再走 Spark 的 DAG 调度。延迟大致等于批间隔加上处理时间，批间隔通常设 1 到 10 秒，压到亚秒级时调度开销占比会变得很重。Structured Streaming 把流抽象成“不断追加数据的无界表”，默认仍是微批执行模型，可以复用 Spark SQL 的 Catalyst 优化器和 DataFrame API；连续处理模式在当时还属于实验特性，生产案例很少。

Flink 以 record-at-a-time 的方式处理事件，算子之间通过网络缓冲逐条传递，延迟可以做到毫秒级到亚秒级，同时它也支持 mini-batch 之类的吞吐优化。对延迟敏感、需要 CEP 或低延迟告警的场景，这是架构层面的差别，不是靠调参数能追平的。

| 维度 | Spark Structured Streaming | Flink |
| --- | --- | --- |
| 处理模型 | 微批为主 | 逐条流，可选 mini-batch |
| 延迟水平 | 秒级 | 亚秒到秒级 |
| 编程模型 | DataFrame / SQL 为主 | DataStream / SQL / Table API |
| 状态规模 | 状态存 checkpoint 路径，大规模时开销明显 | Keyed State + RocksDB，支持增量 checkpoint |
| 与离线关系 | 与 Spark 批任务共用 API 和调度体系 | 独立引擎，需要单独运维 |

## 事件时间、水位线与乱序

两条链路都支持事件时间和水位线（watermark）：水位线是对“后续还会不会出现更早事件”的估计，用来决定窗口何时触发和状态何时清理。

Flink 的 watermark 按分区生成并在算子间传播，窗口触发、允许迟到（allowed lateness）和迟到数据的侧输出（side output）控制得更细。Structured Streaming 通过 `withWatermark` 定义水位线，超过水位线的迟到事件默认被丢弃（不再更新窗口结果）；对数据质量要求高时，需要在源端或者下游兜底。另外，Spark 的 watermark 只在聚合和去重等状态操作中推进，并不是每个算子都带时间语义。

如果业务只要求分钟级窗口、乱序有限，两者都能胜任；如果对乱序数据处理、窗口触发时机和迟到数据分流有精细要求，Flink 的语义更完整。

## 状态与 Exactly-Once

**状态**：Flink 的 Keyed State 按 key 分区保存，支持 ValueState、ListState、MapState 等结构，配 RocksDB 状态后端时状态可以超过内存、落到本地磁盘并增量 checkpoint；StateTtlConfig 可以设置状态过期。Spark Structured Streaming 的状态保存在 HDFS 等可靠存储的 checkpoint 路径下，基于 HDFS 的状态存储实现，状态量达到几十 GB 后 checkpoint 时间和恢复时间都会明显增长，需要合理设计状态大小或拆作业。

**Exactly-Once**：两者的思路都是“可回放的 source + 状态快照 + 幂等或事务 sink”。Flink 依靠 checkpoint barrier 与算子状态一起做一致性快照，端到端 exactly-once 需要 sink 支持两阶段提交（例如 Kafka sink 的 TwoPhaseCommitSinkFunction）或外部系统幂等写入；Spark Structured Streaming 通过 checkpoint 记录 offset 和状态，配合幂等/事务 sink 达成同样的效果，`foreachBatch` 里需要自己保证每批写入的幂等性，例如使用主键 upsert。

此外，Kafka 这类 source 的 offset 回放能力是前提；如果上游是某个不支持重放的 HTTP 推送，两种框架都无法凭空提供精确一次。

```java
StreamExecutionEnvironment env = StreamExecutionEnvironment.getExecutionEnvironment();
env.enableCheckpointing(30_000, CheckpointingMode.EXACTLY_ONCE);
env.getCheckpointConfig().setMinPauseBetweenCheckpoints(10_000);
env.setStateBackend(new RocksDBStateBackend("hdfs:///flink/checkpoints", true));

DataStream<OrderEvent> events = env
    .addSource(new FlinkKafkaConsumer<>("order-events", new OrderEventSchema(), props))
    .assignTimestampsAndWatermarks(WatermarkStrategy
        .<OrderEvent>forBoundedOutOfOrderness(Duration.ofSeconds(5))
        .withTimestampAssigner((e, ts) -> e.getEventTime()));

events.keyBy(OrderEvent::getShopId)
    .window(TumblingEventTimeWindows.of(Time.minutes(1)))
    .aggregate(new GmvAgg(), new WindowResult())
    .addSink(new TwoPhaseCommitJdbcSink());   // 幂等或事务由 sink 保证
```

对应的 Spark Structured Streaming 写法更接近 SQL：

```scala
val result = spark.readStream
  .format("kafka")
  .option("kafka.bootstrap.servers", "127.0.0.1:9092")
  .option("subscribe", "order-events")
  .load()
  .selectExpr("CAST(value AS STRING) AS json")
  .select(from_json($"json", orderSchema).as("e"))
  .select($"e.shopId", $"e.amount", $"e.eventTime")
  .withWatermark("eventTime", "5 minutes")
  .groupBy(window($"eventTime", "1 minute"), $"shopId")
  .agg(sum("amount").as("gmv"))

result.writeStream
  .outputMode("update")
  .option("checkpointLocation", "hdfs:///chk/order-gmv")
  .foreachBatch { (df, batchId) => upsertIdempotent(df, batchId) }
  .start()
```

## 怎么选：我的判断

- **选 Structured Streaming**：团队已经重度使用 Spark，离线任务、调度和监控都在同一套体系上；延迟要求是秒级到分钟级；指标以 SQL 聚合为主，希望离线口径和实时口径尽量共用同一套代码。
- **选 Flink**：延迟要求在秒级以内；有复杂事件处理、双流 join 且状态量大、需要精细控制事件时间和乱序；或者状态规模很大、要求增量 checkpoint 和对齐的端到端事务语义。Flink SQL 在 1.12/1.13 之后也成熟了很多，简单指标可以用 SQL 写。
- **不建议新项目再用 DStream。** Spark Streaming 的 DStream API 在当时已处于维护状态，新需求应该直接用 Structured Streaming，API 更统一，也能用 Catalyst 优化。

还要考虑几个现实约束：Flink 有独立的 JobManager、TaskManager、checkpoint 存储和状态后端调优，运维门槛更高，版本升级时 savepoint 兼容性需要额外测试；Spark 则可以直接跑在已有的 YARN 或 K8s 集群上。实时作业的并行度受 Kafka 分区数限制，Flink 的并行度超过分区数时会有 task 空闲。无论选哪个，把状态规模控制住、把 sink 的幂等性做扎实，比框架之争更能决定线上是否稳定。
