---
title: "Flink 还是 Spark Streaming：实时计算选型"
date: 2021-03-23 21:44:00
description: "从微批与原生流的处理模型差异出发，比较 Flink 与 Spark Structured Streaming 在延迟、事件时间、状态规模和 Exactly-Once 上的取舍，并给出结合存量技术栈的选型判断。"
categories:
  - 大数据
tags:
  - Flink
  - Spark Streaming
cover: /img/covers/flink-vs-spark-streaming.svg
---

做实时指标选型时经常听到两种意见：一种说 Spark Structured Streaming 批流一套代码，运维也熟；另一种说实时场景就该上 Flink。两种说法都有各自的场景，选型时该看的是延迟目标、状态规模、事件时间语义和已有的运行体系，热度说明不了多少问题。

<!-- more -->

## 处理模型：微批与逐条流

Spark Streaming 的 DStream 把输入流按时间切成小批次，每批是一个 RDD，再走 Spark 的 DAG 调度。延迟大致等于批间隔加上处理时间，批间隔通常设 1 到 10 秒，压到亚秒级时调度开销占比会变得很重。Structured Streaming 把流抽象成“不断追加数据的无界表”，默认仍是微批执行模型，可以复用 Spark SQL 的 Catalyst 优化器和 DataFrame API，典型端到端延迟在百毫秒到秒级。

Structured Streaming 也提供 Continuous Processing 模式，从 Spark 2.3 开始就是实验特性，延迟可以做到毫秒级，但只支持 map、filter 这类无状态操作，聚合、窗口、join 都不支持，并且只提供 at-least-once 语义，Kafka source 和 sink 之外的选择很少。带窗口聚合的实时指标任务没法切到连续模式，只能接受微批。

Flink 以 record-at-a-time 的方式处理事件，算子之间通过网络缓冲区流水线传递数据，延迟可以做到毫秒级到亚秒级，吞吐不够时可以用 mini-batch 之类的聚合优化换取吞吐。网络缓冲区还带来了反压：下游处理慢时缓冲区写满，反压会沿算子链一路传回 source，不需要额外机制。

| 维度 | Spark Structured Streaming | Flink |
| --- | --- | --- |
| 处理模型 | 微批为主，连续模式仅限无状态算子 | 逐条流，可选 mini-batch |
| 延迟水平 | 百毫秒到秒级 | 毫秒到亚秒级 |
| 编程模型 | DataFrame / SQL 为主 | DataStream / SQL / Table API |
| 状态规模 | 状态随 checkpoint 落到 HDFS 等存储，大状态时负担重 | Keyed State + RocksDB，可落本地盘并增量 checkpoint |
| 与离线关系 | 复用 Spark 批任务 API 和集群资源 | 独立引擎，需要单独维护作业体系 |

## 事件时间、水位线与乱序

两条链路都支持事件时间和水位线（watermark）。水位线是对“后续还会不会出现更早事件”的估计，用来决定窗口何时触发、状态何时清理。

Flink 的 watermark 由 source 按分区生成，算子取各输入通道的最小值向下游推进。窗口触发、允许迟到（allowed lateness）以及把迟到数据输出到侧输出流（side output）都控制得比较细；某个 Kafka 分区长时间没有数据时，可以用 `withIdleness` 把它排除在水位线计算之外，避免整个作业的水位线卡住。

Structured Streaming 通过 `withWatermark` 定义水位线，水位线按引擎观察到的事件时间最大值减去延迟推进，只有聚合、去重这类带状态的操作才会用到它。晚于水位线的事件在状态操作中默认被丢弃，不再更新窗口结果，也没有 Flink 那种允许迟到的状态保留和侧输出机制。对数据质量要求高时，迟到数据需要在源端拦截，或者额外写一条流单独统计。

业务只要求分钟级窗口、乱序有限时，两者都能胜任；如果要精细处理乱序、控制窗口触发时机和分流迟到数据，Flink 的语义更完整。

## 状态与 Exactly-Once

Flink 的 Keyed State 按 key 分区保存，提供 ValueState、ListState、MapState 等结构，配 RocksDBStateBackend 时状态可以超过内存、落在本地磁盘，并开启增量 checkpoint，只上传自上次 checkpoint 以来的变更；状态大小随时间增长时可以用 StateTtlConfig 设置过期。Spark Structured Streaming 的状态存放在 checkpoint 路径下的 HDFS 兼容存储中，按 key 的哈希分区保存，状态量到几十 GB 后每次 checkpoint 和故障恢复的开销都会明显增长，需要控制状态大小或拆分作业。另外 Spark 的状态 schema、分区数（由 `spark.sql.shuffle.partitions` 决定）在重启时不能变化，否则无法从旧 checkpoint 恢复。

Exactly-Once 方面，两者的思路都是“可回放的 source + 状态快照 + 幂等或事务 sink”。Flink 依靠 checkpoint barrier 与算子状态一起做一致性快照，端到端 exactly-once 需要 sink 支持两阶段提交，或者外部系统支持幂等写入。以 Kafka sink 为例，`FlinkKafkaProducer` 的 `EXACTLY_ONCE` 语义会把事务提交绑定到 checkpoint 完成，而且 Flink 默认把生产者事务超时设为 1 小时，大于 Kafka Broker 默认的 `transaction.max.timeout.ms`（15 分钟），不显式把 `transaction.timeout.ms` 调小到 15 分钟以内（同时大于 checkpoint 间隔加最大停机恢复时间），作业启动就会直接报错；下游消费方也需要把 `isolation.level` 设为 `read_committed`，否则仍会读到未提交的消息。

Spark Structured Streaming 通过 checkpoint 记录 offset 和状态，Kafka 的 offset 并不需要主动提交回 Kafka，故障后从 checkpoint 里的位点重新读取。`foreachBatch` 里需要自己保证一批数据重放时的幂等性，例如按主键 upsert 或写进带唯一约束的表。

无论哪个框架，Kafka 这类 source 的 offset 回放能力都是前提；如果上游是不支持重放的 HTTP 推送，没有额外做落盘和去重，就谈不上精确一次。

```java
StreamExecutionEnvironment env = StreamExecutionEnvironment.getExecutionEnvironment();
env.enableCheckpointing(30_000, CheckpointingMode.EXACTLY_ONCE);
env.getCheckpointConfig().setMinPauseBetweenCheckpoints(10_000);
env.setStateBackend(new RocksDBStateBackend("hdfs:///flink/checkpoints", true));

Properties consumerProps = new Properties();
consumerProps.setProperty("bootstrap.servers", "127.0.0.1:9092");
consumerProps.setProperty("group.id", "order-gmv-job");

Properties producerProps = new Properties();
producerProps.setProperty("bootstrap.servers", "127.0.0.1:9092");
// Flink 默认 1 小时，必须小于 Kafka Broker 的 transaction.max.timeout.ms（默认 15 分钟）
producerProps.setProperty("transaction.timeout.ms", "600000");

DataStream<OrderEvent> events = env
    .addSource(new FlinkKafkaConsumer<>("order-events", new OrderEventSchema(), consumerProps))
    .assignTimestampsAndWatermarks(WatermarkStrategy
        .<OrderEvent>forBoundedOutOfOrderness(Duration.ofSeconds(5))
        .withTimestampAssigner((e, ts) -> e.getEventTime())
        .withIdleness(Duration.ofSeconds(30)));

events.keyBy(OrderEvent::getShopId)
    .window(TumblingEventTimeWindows.of(Time.minutes(1)))
    .aggregate(new GmvAgg(), new WindowResult())
    // 事务提交与 checkpoint 绑定，下游需 read_committed
    .addSink(new FlinkKafkaProducer<>(
        "order-gmv", new GmvResultSchema(), producerProps,
        FlinkKafkaProducer.Semantic.EXACTLY_ONCE));
```

对应的 Spark Structured Streaming 写法更接近 SQL：

```scala
import org.apache.spark.sql.functions._
import org.apache.spark.sql.streaming.Trigger

val result = spark.readStream
  .format("kafka")
  .option("kafka.bootstrap.servers", "127.0.0.1:9092")
  .option("subscribe", "order-events")
  .load()
  .selectExpr("CAST(value AS STRING) AS json")
  .select(from_json($"json", orderSchema).as("e"))
  .select($"e.shopId", $"e.amount", $"e.eventTime")
  .withWatermark("eventTime", "5 seconds")
  .groupBy(window($"eventTime", "1 minute"), $"shopId")
  .agg(sum("amount").as("gmv"))

result.writeStream
  .outputMode("update")
  .trigger(Trigger.ProcessingTime("10 seconds"))
  .option("checkpointLocation", "hdfs:///chk/order-gmv")
  // foreachBatch 失败时会重放同一批数据，sink 必须幂等
  .foreachBatch { (df, batchId) => upsertIdempotent(df, batchId) }
  .start()
```

## 按延迟和状态规模选型

- 团队已经重度使用 Spark，离线任务、调度和监控都在同一套体系上；延迟要求是秒级到分钟级；指标以 SQL 聚合为主，希望离线口径和实时口径尽量共用同一套代码。这种情况选 Structured Streaming。
- 延迟要求在秒级以内；有复杂事件处理、双流 join 且状态量大、需要精细控制事件时间和乱序；或者状态规模很大、要求增量 checkpoint 与 checkpoint 对齐的事务语义。这种情况选 Flink。Flink SQL 在 1.11/1.12 版本里成熟度提高了很多，简单指标用 SQL 写即可。
- 不建议新项目再用 DStream。这套 API 已经不再演进，新需求直接用 Structured Streaming，能复用 Catalyst 优化器，也少维护一套编程模型。

运维成本往往比功能对比更能左右最终决定。Flink 虽然也能跑在 YARN 或 Kubernetes 上，但它有独立的 JobManager、TaskManager、checkpoint 存储和状态后端调优，运维门槛更高，版本升级时 savepoint 兼容性需要额外验证；Spark 则可以直接复用已有的 Spark 集群和调度体系。实时作业的 source 并行度受 Kafka 分区数限制，Flink 的 source 并行度超过分区数时会有 task 空闲。无论选哪个，把状态规模控制住、把 sink 的幂等性做扎实，比框架本身的差别更能决定线上是否稳定。

## 参考文档

- [Apache Flink 1.12 Documentation — Stateful Stream Processing](https://nightlies.apache.org/flink/flink-docs-release-1.12/concepts/stateful-stream-processing.html)
- [Apache Flink 1.12 Documentation — Checkpoints](https://nightlies.apache.org/flink/flink-docs-release-1.12/ops/state/checkpoints.html)
- [An Overview of End-to-End Exactly-Once Processing in Apache Flink](https://flink.apache.org/2018/02/28/an-overview-of-end-to-end-exactly-once-processing-in-apache-flink-with-apache-kafka-too/)
- [Structured Streaming Programming Guide — Spark 3.1.1 Documentation](https://archive.apache.org/dist/spark/docs/3.1.1/structured-streaming-programming-guide.html)
- [Event time processing in Apache Spark and Apache Flink (codecentric Blog)](https://www.codecentric.de/en/knowledge-hub/blog/event-time-processing-apache-spark-apache-flink)
