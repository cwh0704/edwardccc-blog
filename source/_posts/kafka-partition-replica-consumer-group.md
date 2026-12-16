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

消费端加了实例，积压却一点没降。打开监控一看，Topic 只有 3 个分区，而消费者已经有 5 个——多出来的两个实例一直闲着，没有任何分区可分配。Kafka 的并行度上限由分区数决定，这是入门时最容易忽略、也最影响容量规划的一条规则。

<!-- more -->

## Topic、Partition 与有序性

Kafka 的 Topic 是逻辑概念，真正存储和并行的是分区（Partition）。每个分区是一个只能追加的日志文件，消息按 offset 顺序写入，分区内的顺序可靠，跨分区没有全局顺序。生产者发消息时如果指定了 key，默认用 key 的哈希选择分区，同一个 key 的消息总进同一个分区；不指定 key 时按轮询或批次策略分布。

这就带来一个约束：分区数可以增加，不能减少。增加分区会重新分布 key 的哈希结果，原来落在同一分区的同 key 消息会拆到不同分区，顺序保证被打破；同时重分区还会触发消费者重平衡。分区数要在建 Topic 时按峰值吞吐和消费者并发估算好。另外，单个分区只能被同一个消费组里的一个消费者消费，所以“消费者实例数大于分区数”时多出来的实例只是热备。

## 副本、ISR 与水位线

每个分区有一个 leader 和若干 follower，副本数由 `replication.factor` 指定。生产者和消费者只和 leader 交互，follower 从 leader 拉日志。副本之间同步的集合叫 ISR（in-sync replicas），只有跟上 leader 进度的副本才算在内。生产者配置 `acks` 决定等待确认的级别：`0` 不等确认，性能最好但可能丢；`1` 等 leader 写入本地日志就返回；`all`（等价 `-1`）等待 ISR 中所有副本确认。配合 `min.insync.replicas` 可以防止“ISR 只剩 leader 一个仍然 acks=all 成功”的假安全——当 ISR 数量不足时生产者会直接收到异常。

消费者只能读到 HW（high watermark）之前的消息，HW 是 ISR 中所有副本都已同步到的 offset，这样消费者不会读到之后可能因 leader 切换而丢失的数据。每个副本自己的日志末端叫 LEO（log end offset），follower 的 LEO 追上 leader 后 HW 向前推进。

leader 故障时，Controller（由 ZooKeeper 选出的 broker）从 ISR 里选一个新 leader。如果 ISR 为空，是否允许非同步副本成为 leader 取决于 `unclean.leader.election.enable`，默认是 false，也就是宁可该分区暂时不可用，也不要丢失已确认的消息。这个选项是可用性和一致性的直接取舍，生产环境一般保持 false。

```bash
# 查看 Topic 分区、leader、ISR 和 HW/LEO
kafka-topics.sh --describe --zookeeper 127.0.0.1:2181 --topic order-events

# 查看消费组每个分区的 LAG
kafka-consumer-groups.sh --bootstrap-server 127.0.0.1:9092 \
  --describe --group order-consumer
```

## 消费组、重平衡与 Offset

一个 Consumer Group 由若干消费者组成，组内每个分区只分配给一个消费者，分配策略由 `partition.assignment.strategy` 决定：`RangeAssignor` 按主题逐个分配，`RoundRobinAssignor` 轮询，`StickyAssignor` 尽量保持已有分配不变以减少重平衡时的抖动。消费者通过心跳线程告诉 broker 自己还活着，`session.timeout.ms` 内没心跳会被认为死亡并触发重平衡；而 `max.poll.interval.ms` 限制两次 `poll()` 的最大间隔——业务处理太慢超过这个时间，消费者会被踢出组，即使心跳线程还活着。

重平衡发生时，组内所有消费者都要停止消费、重新分配分区，期间吞吐归零，还会造成重复消费（已处理但还没提交 offset 的消息会被新分配的消费者重新拉取）。所以处理逻辑要避免在 `poll()` 之后跑长任务，必要时减小 `max.poll.records`，或者把耗时处理丢给线程池但自己控制好 offset 提交。

Offset 的提交方式很关键：

```java
Properties props = new Properties();
props.put("bootstrap.servers", "127.0.0.1:9092");
props.put("group.id", "order-consumer");
props.put("enable.auto.commit", "false");        // 手动提交
props.put("max.poll.records", "100");
props.put("key.deserializer", "org.apache.kafka.common.serialization.StringDeserializer");
props.put("value.deserializer", "org.apache.kafka.common.serialization.StringDeserializer");

KafkaConsumer<String, String> consumer = new KafkaConsumer<>(props);
consumer.subscribe(Collections.singletonList("order-events"));
while (true) {
    ConsumerRecords<String, String> records = consumer.poll(Duration.ofMillis(500));
    for (ConsumerRecord<String, String> record : records) {
        process(record); // 业务处理；失败需自行重试或记录
    }
    // 处理完再提交当前位置（提交的是下一条要消费的 offset）
    consumer.commitSync();
}
```

如果开自动提交，offset 会在后台定期提交上一次 `poll()` 返回的最大位置，业务处理到一半崩溃时，这批消息已经被提交，重启后直接丢失。手动提交做到 at-least-once，代价是崩溃后可能重复消费最后一批，所以业务处理要幂等。此外，`auto.offset.reset` 决定没有已提交 offset 时从哪里开始：`latest` 会跳过历史消息，很多“消费者启动没收到数据”的问题都是因为消费组还没提交 offset 就先产生了消息，后来又期望从最早开始读。

## 顺序、并发与积压处理

- 需要全局严格有序时只能用一个分区，吞吐和并发都会受限；更常见的是按业务键（订单 ID、设备 ID）分区，保证单个实体的消息有序，同时利用多分区并行。
- 单个分区处理失败后如果阻塞重试，会卡住整个分区的进度。工程上通常本地重试几次，仍失败就写到重试 Topic 或死信 Topic，延迟任务或人工再处理，避免阻塞后面正常消息。
- 判断积压不要只看总消息数，要看每个分区的 LAG 和消费速率。如果所有消费者都满负荷、LAG 持续增长，才考虑扩分区或扩消费者；扩分区会改变 key 分布，要评估顺序影响。
- 消息保留策略也要算进去：Topic 默认按时间清理，`retention.ms` 过短时，消费停摆超过保留期的 offset 会越界，`auto.offset.reset` 又会介入，造成数据缺失或重复。

消费组模型把“读到哪里”变成了 broker 管理的状态，这比传统队列灵活，也意味着重平衡、提交时机和并发规划都会直接影响正确性。理解分区、ISR 和重平衡这三件事，基本就能解释大半 Kafka 的线上现象。
