---
title: "Kafka 入门：分区、副本与消费组"
date: 2019-04-16 23:34:00
description: "从消费扩容却不见积压下降的问题入手，讲清 Kafka 的分区与顺序性约束、ISR 与 HW 如何保证消息不丢，以及消费组重平衡和 offset 提交时机对重复消费的影响与排查方法。"
categories:
  - 架构与分布式
tags:
  - Kafka
  - 消息队列
cover: /img/covers/kafka-partition-replica-consumer-group.svg
---

消费端加了实例，积压却一点没降。打开监控一看，Topic 只有 3 个分区，而消费者已经有 5 个，多出来的两个实例一直闲着，没有任何分区可分配。Kafka 的并行度上限由分区数决定，这是入门时最容易忽略、也最影响容量规划的一条规则。

<!-- more -->

## 分区、顺序与 key

Kafka 的 Topic 是逻辑概念，真正存储和并行的是分区（Partition）。每个分区是一个只能追加的日志文件，由一段段日志段（segment）组成，消息按 offset 顺序写入，分区内有序，跨分区没有全局顺序。消费组里每个分区同一时刻只能分给一个消费者，所以消费者实例数超过分区数时，多出来的实例只能做热备。

生产者在没有指定分区时，如果消息带 key，默认用 key 的哈希（murmur2）对分区数取模选择分区，同一个 key 会稳定落到同一个分区；如果 key 为空，2.x 的默认分区器按消息轮询各分区。注意分区数可以增加但不能减少，而增加分区会改变 `hash % 分区数` 的结果，原来落在同一分区的同 key 消息会被拆散，顺序保证被打破，同时还会触发一次消费组重平衡。分区数要在建 Topic 时按峰值吞吐和消费者并发估算好，宁可初期多给一点，也别事后随意扩。

生产者重试也会影响顺序：如果没开幂等，`max.in.flight.requests.per.connection` 大于 1 时，首批请求失败重试、后续批次成功，就可能出现乱序。需要严格顺序时，把该值设为 1，或者开启幂等生产者（`enable.idempotence=true`，要求 `acks=all`、重试次数大于 0），它会在 broker 端去重并保证重试不影响顺序。

## 副本、ISR 与水位线

每个分区有一个 leader 和若干 follower，副本数由 Topic 的 `replication.factor` 指定，建议至少 3。生产者只写 leader，消费者只读 leader，follower 主动从 leader 拉日志。参与同步且跟得上 leader 进度的副本集合叫 ISR（in-sync replicas），落后超过 `replica.lag.time.max.ms`（broker 配置）的 follower 会被移出 ISR。

生产者配置 `acks` 决定等待确认的级别：

- `0`：不等确认，吞吐最高，leader 异常时可能丢消息。
- `1`：leader 写入本地日志就返回，leader 在同步给 follower 前宕机会丢。
- `all`（等价 `-1`）：等待当前 ISR 中所有副本确认。注意 `acks=all` 要配合 `min.insync.replicas` 才安全：后者默认是 1，如果 ISR 萎缩到只剩 leader，acks=all 仍会成功。通常设置 `min.insync.replicas=2` 搭配三副本，ISR 数量不足时生产者会收到 `NotEnoughReplicasException`，宁可写失败也不丢已确认数据。

消费者只能读到 HW（high watermark）之前的消息。HW 是 ISR 中所有副本都已同步到的 offset，防止消费者读到之后可能因 leader 切换而被截断的数据。每个副本自己的日志末端叫 LEO（log end offset），follower 的 LEO 追上 leader 后 HW 才会向前推进。

leader 故障时，集群里的 controller（某个 broker 通过在 ZooKeeper 上创建 `/controller` 临时节点当选）从 ISR 里选一个新 leader。如果 ISR 中已经没有可用副本，是否允许非同步副本直接成为 leader 取决于 `unclean.leader.election.enable`，默认是 `false`：宁可该分区暂时不可写，也不丢已确认的消息。这是可用性与一致性的直接取舍，生产环境一般保持关闭，等副本追上即可恢复。

```bash
# 查看分区、leader、replicas、ISR（2.x 版本）
kafka-topics.sh --zookeeper 127.0.0.1:2181 --describe --topic order-events

# 查看消费组每个分区的当前 offset、日志末端 offset 和 LAG
kafka-consumer-groups.sh --bootstrap-server 127.0.0.1:9092 \
  --describe --group order-consumer
```

## 消费组、重平衡与 offset 提交

一个 Consumer Group 由若干消费者组成，组内分区分配策略由 `partition.assignment.strategy` 决定。2.1 版本默认是 `RangeAssignor`（按 Topic 逐个分配，每个 Topic 内按字典序排消费者再切分分区）；`RoundRobinAssignor` 把所有 Topic 的分区放在一起轮询分配；`StickyAssignor` 尽量保持已有分配不变，重平衡时搬动的分区更少。消费者通过心跳线程向 group coordinator 报活，`heartbeat.interval.ms` 默认 3 秒，`session.timeout.ms` 默认 10 秒，超过后 broker 认为消费者死亡并触发重平衡。另一个参数 `max.poll.interval.ms` 默认 5 分钟，限制两次调用 `poll()` 的最大间隔：业务处理太慢超过这个时间，即使心跳还在发，消费者也会被踢出组。

2019 年常见的重平衡协议是 eager 模式：重平衡发生时组内所有消费者先停止消费、放弃全部分区，再统一重新分配，期间吞吐归零，还会产生重复消费（已拉取处理但没提交 offset 的消息会被新分配者重新拉取）。要避免在 `poll()` 之后跑长任务，必要时调小 `max.poll.records`（默认 500），或者把耗时处理丢给线程池，由自己控制 offset 提交。

```java
Properties props = new Properties();
props.put("bootstrap.servers", "127.0.0.1:9092");
props.put("group.id", "order-consumer");
props.put("enable.auto.commit", "false");        // 关闭自动提交
props.put("max.poll.records", "100");
props.put("key.deserializer", "org.apache.kafka.common.serialization.StringDeserializer");
props.put("value.deserializer", "org.apache.kafka.common.serialization.StringDeserializer");

KafkaConsumer<String, String> consumer = new KafkaConsumer<>(props);
consumer.subscribe(Collections.singletonList("order-events"));
while (true) {
    ConsumerRecords<String, String> records = consumer.poll(Duration.ofMillis(500));
    for (ConsumerRecord<String, String> record : records) {
        process(record); // 业务处理；失败需自行重试、死信或记录
    }
    // 提交的是这一批之后下一个要消费的 offset
    consumer.commitSync();
}
```

如果开启自动提交（默认开启，间隔 `auto.commit.interval.ms=5000`），offset 会在后台提交“上一次 `poll()` 返回的最大位置”。业务处理到一半进程崩溃，这批 offset 可能已经提交，重启后这部分消息就丢了。手动提交实现 at-least-once，代价是崩溃后可能重复消费最后一批，所以业务处理必须幂等。还可以注册 `ConsumerRebalanceListener`，在 `onPartitionsRevoked` 里同步提交已处理 offset，减少重平衡带来的重复。

`auto.offset.reset` 决定消费组没有已提交 offset（或 offset 已越界）时从哪里开始，默认是 `latest`。很多“新起了一个消费者却收不到历史数据”的问题，就是因为消费组第一次启动前 Topic 里已经有消息，而默认从末尾开始读；要读历史得显式设为 `earliest`，或者换一个 group id 重新消费。提交的 offset 存在内部 Topic `__consumer_offsets` 里，所以监控里能看到每个分区的 LAG，也就是日志末端 offset 与当前提交 offset 的差值。

## 顺序、重试与积压排查

- 需要全局严格有序只能用一个分区，吞吐和并发都会受限；更常见的是按业务键（订单 ID、设备 ID）分区，保证单个实体的消息有序，同时利用多分区并行处理。
- 单个分区里某条消息处理失败后如果原地阻塞重试，会卡住整个分区后面的消息。工程上通常本地重试几次，仍失败就写到重试 Topic 或死信 Topic，由延迟任务或人工处理，避免阻塞正常消息。
- 判断积压不要只看总消息数，要看每个分区的 LAG 和消费速率。如果消费者数小于分区数，扩消费者有效；如果消费者数已经等于或大于分区数，扩消费者没用，只能优化单条处理速度、批量处理或扩分区，但扩分区会改变 key 分布，要评估顺序影响。
- 保留策略也要算进去：Topic 默认按时间保留 7 天（`retention.ms`），也支持按大小删除。消费停摆超过保留期后，已提交 offset 小于日志起始 offset（越界），`auto.offset.reset` 会重新介入，造成数据缺失或重复，所以积压本身也是一种需要告警的故障。

分区决定并行度，副本和 ISR 决定写入可靠性，重平衡和提交时机决定消费语义。把这三件事串起来看，大半 Kafka 线上现象都能找到解释。

## 参考文档

- [Apache Kafka 2.2 Documentation — Replication](https://kafka.apache.org/22/design/design/#replication)
- [Apache Kafka 2.2 Documentation — The Consumer](https://kafka.apache.org/22/design/design/#the-consumer)
- [Apache Kafka 2.2 Documentation — Consumer Configs](https://kafka.apache.org/22/configuration/consumer-configs/)
- [Introducing the Kafka Consumer: Getting Started with the New Apache Kafka 0.9 Consumer Client](https://www.confluent.io/blog/tutorial-getting-started-with-the-new-apache-kafka-0-9-consumer-client/)
- [Hands-Free Kafka Replication: A Lesson in Operational Simplicity](https://www.confluent.io/blog/hands-free-kafka-replication-a-lesson-in-operational-simplicity/)
