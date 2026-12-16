---
title: "Flink 状态与 Checkpoint：Exactly-Once 的实现"
date: 2022-06-21 12:34:00
description: "从 Keyed State、状态后端和 Barrier 对齐机制讲起，拆解 Flink Checkpoint 如何保存状态与位点，以及两阶段提交和幂等写入实现端到端 Exactly-Once 的条件与常见误区。"
categories:
  - 大数据
tags:
  - Flink
  - 流计算
cover: /img/covers/flink-state-checkpoint-exactly-once.svg
---

一条 Flink 作业从 Kafka 读订单事件，关联后写入结果表。作业里已经把 Checkpoint 模式设成了 `EXACTLY_ONCE`，可每次重启或发版，总会有少量记录被重复写入，偶尔还会漏掉一批。排查后发现：Checkpoint 保证的是 Flink 内部状态和输入位点的一致快照；要写到外部系统也不重不漏，Sink 必须参与两阶段提交，或者写入本身幂等。这两件事经常被混为一谈。

<!-- more -->

## 状态类型与状态后端

Flink 的状态分两类。**Keyed State** 只能用在 `keyBy` 之后的算子中，每个 key 拥有独立的一份状态，包括 `ValueState`、`ListState`、`MapState`、`ReducingState` 和 `AggregatingState`，常用来做去重、累计、会话窗口等。**Operator State** 与并发实例绑定，每个 subtask 持有一部分，典型的如 Kafka Source 记录 partition 与 offset、Sink 记录未提交事务；`BroadcastState` 则是把一份配置或规则广播到所有并发实例。

状态后端决定状态放在哪里、如何做快照。Flink 1.13 把状态后端和 Checkpoint 存储拆开、统一接口之后，内置的主要是两种：

- `HashMapStateBackend`：状态以 JVM 堆内对象保存，读写快，受 GC 和内存限制，适合状态小、低延迟的场景；没有显式配置时默认就是它。快照是全量序列化，状态大了做 Checkpoint 会明显变慢。
- `EmbeddedRocksDBStateBackend`：状态存在 RocksDB 中，内存作为缓存、数据落本地盘，能支撑超大状态，并支持增量 Checkpoint；代价是序列化/反序列化和磁盘 IO 开销，需要调 RocksDB 内存和本地磁盘。1.13 起 Savepoint 二进制格式统一，切换状态后端要先升级到 1.13、打一个 Savepoint，再用新后端恢复。

```java
// 示例：订单去重状态 + 状态 TTL + Checkpoint 配置（Flink 1.14/1.15）
StreamExecutionEnvironment env = StreamExecutionEnvironment.getExecutionEnvironment();
env.enableCheckpointing(60_000, CheckpointingMode.EXACTLY_ONCE);
env.getCheckpointConfig().setMinPauseBetweenCheckpoints(30_000);
env.getCheckpointConfig().setCheckpointTimeout(10 * 60_000);
env.getCheckpointConfig().setTolerableCheckpointFailureNumber(3);
env.getCheckpointConfig().setCheckpointStorage("hdfs:///flink/checkpoints/order-job");
env.getCheckpointConfig().enableExternalizedCheckpoints(
        CheckpointConfig.ExternalizedCheckpointCleanup.RETAIN_ON_CANCELLATION);
env.setStateBackend(new EmbeddedRocksDBStateBackend(true)); // true: 增量快照

DataStream<OrderEvent> stream = env.addSource(kafkaSource);
stream.keyBy(OrderEvent::getOrderId)
      .process(new KeyedProcessFunction<String, OrderEvent, OrderEvent>() {
          private ValueState<Long> lastEventTime;

          @Override
          public void open(Configuration parameters) {
              ValueStateDescriptor<Long> desc =
                      new ValueStateDescriptor<>("last-event-time", Long.class);
              // 状态 24 小时未访问自动清理
              desc.enableTimeToLive(StateTtlConfig.newBuilder(Time.hours(24))
                      .setUpdateType(StateTtlConfig.UpdateType.OnCreateAndWrite)
                      .setStateVisibility(StateTtlConfig.StateVisibility.NeverReturnExpired)
                      .build());
              lastEventTime = getRuntimeContext().getState(desc);
          }

          @Override
          public void processElement(OrderEvent e, Context ctx, Collector<OrderEvent> out)
                  throws Exception {
              Long last = lastEventTime.value();
              if (last != null && e.getEventTime() <= last) {
                  return; // 乱序到达的旧事件直接丢弃，或输出到侧输出流
              }
              lastEventTime.update(e.getEventTime());
              out.collect(e);
          }
      });
```

`StateTtlConfig` 的清理是延迟发生的：配置 TTL 不会立刻释放状态。默认行为是读取到过期值时清理，后台再由状态后端周期性回收：堆后端默认每次访问顺带检查 5 条（增量清理），RocksDB 后端靠 compaction filter，每处理约 1000 条状态查询一次当前时间。所以状态量不会随 TTL 到期立刻下降，内存或磁盘水位仍要按峰值预留；另外 `cleanupFullSnapshot()` 对 RocksDB 的增量 Checkpoint 不生效。

## Checkpoint 如何做到状态一致

JobManager 的 Checkpoint Coordinator 周期性触发 Checkpoint，让所有 Source 记录当前位点（如 Kafka offset）并向数据流中注入一个 Barrier。Barrier 随数据一起流动：算子收到所有输入流的 Barrier 后，先停止处理后续数据（**Barrier 对齐**），把当前状态做成快照上传到 Checkpoint 存储，再把 Barrier 发往下游。全部算子完成并确认后，这次 Checkpoint 才是完整的。

对齐保证了快照切面一致，但下游反压时，先到 Barrier 的通道要等慢通道，期间后续数据被缓存，Checkpoint 时间变长甚至超时。Flink 1.11 起支持**非对齐 Checkpoint**（Unaligned Checkpoint）：先到达的通道不等待，直接把缓冲区里尚未处理的数据也写入状态快照，从而绕过对齐等待。它要求恰好一次模式且最大并发 Checkpoint 数为 1，适合持续反压、对齐时间过长的作业；代价是快照体积变大、恢复更慢，开启前要实测 Checkpoint 大小和恢复时间。

Checkpoint 默认落在 JobManager 内存（`JobManagerCheckpointStorage`），只适合本地测试，状态稍大就撑不住；生产要配置到 HDFS/S3 等持久文件系统，并用 `state.checkpoints.num-retained` 控制保留份数，避免占满存储。Savepoint 是手动触发的全量快照，用于发版升级、改并行度或迁移作业，不会自动过期，和自动 Checkpoint 属于不同用途。

## 端到端 Exactly-Once 的条件

Checkpoint 只能回滚并恢复 Flink 自身状态和输入位点。要做到外部结果也不重不漏，需要两端配合：

**输入端可重放**：Source 支持按位点回放，位点在 Checkpoint 中保存。Kafka 消费的 offset 以 Checkpoint 中记录的为准，提交到 Kafka 的 offset 只影响监控和重平衡，不能代替 Checkpoint 管理。

**输出端事务或幂等**：Flink 提供 `TwoPhaseCommitSinkFunction` 抽象，Sink 在 Checkpoint 的 `preCommit` 阶段开启/准备事务，在 `notifyCheckpointComplete` 时提交事务，未提交的事务句柄随状态一起保存，故障恢复时根据状态提交或回滚。Kafka Sink 在 1.14 之后推荐用 `KafkaSink`，配置 `DeliveryGuarantee.EXACTLY_ONCE` 与唯一的 `transactionalIdPrefix`，下游消费者需要 `isolation.level=read_committed`。事务在 Checkpoint 完成前对下游不可见，所以 Checkpoint 间隔也决定了数据可见延迟；`transaction.timeout.ms` 要小于 broker 的 `transaction.max.timeout.ms`（默认 15 分钟），同时大于最大 Checkpoint 耗时加最大重启耗时，否则事务会被 broker 提前中止导致丢数。Kafka 生产者该配置默认只有 60 秒，通常需要显式调大。

```java
// Kafka Sink 两阶段提交：transactionalIdPrefix 在重启/恢复时必须保持不变
Properties producerProps = new Properties();
producerProps.setProperty("transaction.timeout.ms", "600000"); // 小于 broker 默认上限 15 分钟

KafkaSink<String> sink = KafkaSink.<String>builder()
        .setBootstrapServers("10.0.0.21:9092")
        .setRecordSerializer(KafkaRecordSerializationSchema.builder()
                .setTopic("dwd_order_event")
                .setValueSerializationSchema(new SimpleStringSchema())
                .build())
        .setDeliveryGuarantee(DeliveryGuarantee.EXACTLY_ONCE)
        .setTransactionalIdPrefix("order-dwd-sink")
        .setKafkaProducerConfig(producerProps)
        .build();
```

数据库 Sink 往往不具备分布式事务，比如 MySQL/ClickHouse 的 JDBC 写入无法加入 Flink 的两阶段提交。这时更务实的选择是"至少一次 + 幂等写"：用业务唯一键做 upsert，或用版本号让重复写入覆盖为同一结果。写入带自增主键的日志表则无法靠幂等消除重复，必须明确接受 at-least-once，或者在查询侧按事件 id 去重。另一个常被忽略的点是 Sink 的事务状态要能随 Checkpoint 恢复，像 Redis、ES 的批量写如果没有按事件 id 去重，恢复后重放同样会产生重复数据。

## 常见坑点

- **事务超时与悬挂事务**：Kafka 事务的 `transaction.timeout.ms` 不能大于 broker 限制，Checkpoint 间隔太长或作业卡住会导致事务超时；恢复时还要确保同一 subtask 使用相同的 transactional id，让旧生产者被 fence 掉。
- **并行度变化**：Savepoint 恢复时修改并行度会触发 Operator State 重分布，Keyed State 按 key group 迁移；两阶段提交的 Sink 需要关心事务 id 与 subtask 索引的对应关系，发版前在预发验证恢复。
- **Checkpoint 很大但恢复很慢**：观察 Checkpoint 大小、耗时与失败原因；RocksDB 开启增量 Checkpoint、本地恢复（`state.backend.local-recovery: true`）可以减少全量拉取，但本地恢复只覆盖 keyed state，还要预留本地磁盘，节点丢失时仍会退回到远端快照。
- **外部副作用不可回滚**：发短信、调第三方支付这类操作不在 Checkpoint 管辖范围内，Exactly-Once 只描述 Flink 状态与数据的一致性，业务效果需要靠幂等键和补偿机制保证。
- **Checkpoint 失败阈值别调太大**：`setTolerableCheckpointFailureNumber` 给临时抖动留余量，但设置过高会让作业在状态长期无法持久化时继续跑，一旦再遇到 TaskManager 故障就会从很早的快照回放；失败次数和告警要一起配置。

## 参考文档

- [Apache Flink 1.15 Documentation — Working with State](https://nightlies.apache.org/flink/flink-docs-release-1.15/docs/dev/datastream/fault-tolerance/state/)
- [Apache Flink 1.15 Documentation — Checkpointing](https://nightlies.apache.org/flink/flink-docs-release-1.15/docs/dev/datastream/fault-tolerance/checkpointing/)
- [Apache Flink 1.15 Documentation — Stateful Stream Processing](https://nightlies.apache.org/flink/flink-docs-release-1.15/docs/concepts/stateful-stream-processing/)
- [Apache Flink 1.15 Documentation — State Backends](https://nightlies.apache.org/flink/flink-docs-release-1.15/docs/ops/state/state_backends/)
- [Apache Flink Blog — An Overview of End-to-End Exactly-Once Processing in Apache Flink](https://flink.apache.org/2018/02/28/an-overview-of-end-to-end-exactly-once-processing-in-apache-flink-with-apache-kafka-too/)
