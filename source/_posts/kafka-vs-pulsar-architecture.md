---
title: "Kafka vs Pulsar：架构与适用场景"
date: 2022-05-09 22:43:00
description: "从分区日志与计算存储分离两种架构出发，对比 Kafka 和 Pulsar 在扩缩容、多租户、分层存储、延迟消息和跨机房复制上的取舍，并给出不同规模团队的选型建议。"
categories:
  - 架构与分布式
tags:
  - Kafka
  - Pulsar
cover: /img/covers/kafka-vs-pulsar-architecture.svg
---

比较 Kafka 和 Pulsar 时，压测数字最容易让人跑偏：调好批次、压缩和线程模型后，两者在常见硬件上都能跑到很高的吞吐，差距往往不足以支撑一次架构迁移。影响选型的往往是另一组问题：存储和计算能不能分开扩容、大量 topic 的元数据与恢复成本、多租户隔离、跨机房复制是否内建、延迟投递要不要额外组件，以及团队愿意长期维护几个组件。

<!-- more -->

## 两种存储模型

Kafka 的核心抽象是分区日志。每个 topic 被切成若干 partition，每个 partition 是一个有序、追加写的日志，落在某个 broker 的磁盘上，leader 负责读写，follower 同步副本，ISR 和 leader epoch 负责故障时的副本选举。计算和存储绑定在同一批 broker 上：加机器要搬迁分区、复制数据，分区数多到一定程度时控制器元数据、文件句柄和重平衡恢复时间都会成为瓶颈。Kafka 3.1 的主线元数据仍在 ZooKeeper 上，KRaft 模式在 3.1 中仍处于预览阶段、不建议用于生产，2022 年初的生产部署基本还是 ZK 模式。

Pulsar 把这两层拆开：Broker 无状态，只负责协议处理、分发和缓存；BookKeeper 的 Bookie 负责持久化；ZooKeeper 保存元数据与协调。一个 topic 分区对应一个 ManagedLedger，由多个 Bookie 上的 ledger 分片组成，写入按 write quorum 和 ack quorum 确认，broker 默认配置是 2/2/2，生产跨可用区通常规划成 3/3/2；读由 broker 从 Bookie 拉取。扩容存储只需加 Bookie，broker 可以随时加；新写入会自动使用新 Bookie 的容量，已有 ledger 不会自动均匀迁移，需要靠自动恢复、搬运或等待旧 ledger 按保留策略过期来逐步均衡。topic 的存储开销较小，适合大量小 topic、多租户场景，但大量小 topic 仍会带来 ledger 数量和元数据压力。代价是组件更多、链路更长，broker 和 Bookie 的 GC、bookie 故障恢复、ZooKeeper 运维都要纳入监控。

```java
// Pulsar 生产者：批量、压缩和队列控制对吞吐影响很大
PulsarClient client = PulsarClient.builder()
        .serviceUrl("pulsar://10.0.0.11:6650")
        .build();

Producer<byte[]> producer = client.newProducer()
        .topic("persistent://trade/orders/order-events")
        .producerName("order-producer")
        .batchingMaxMessages(1000)
        .batchingMaxPublishDelay(10, TimeUnit.MILLISECONDS)
        .compressionType(CompressionType.LZ4)
        .maxPendingMessages(2000)
        .sendTimeout(30, TimeUnit.SECONDS)
        .create();

// 原生延迟投递；在 2.10 及更早版本中只对 Shared 订阅生效
producer.newMessage().key("order-1001").value(payload)
        .deliverAfter(30, TimeUnit.SECONDS).send();
```

Kafka 侧的典型配置则更依赖客户端参数调优：

```properties
# Kafka 生产者常用配置（示例）
acks=all
enable.idempotence=true
compression.type=lz4
linger.ms=5
batch.size=65536
# 幂等生产者要求 acks=all、retries>0；in-flight 不超过 5 时仍能保证单分区顺序
max.in.flight.requests.per.connection=5
```

## 延迟消息、分层存储与多租户对比

| 维度 | Kafka | Pulsar |
| --- | --- | --- |
| 存储模型 | broker 本地分区日志 | Broker + BookKeeper，计算存储分离 |
| 扩缩容 | 迁分区、复制数据，分区数有上限压力 | broker 无状态，bookie 可独立扩容 |
| 多租户 | 依赖 topic 命名与 ACL、配额，隔离较弱 | tenant/namespace 原生多租户与配额 |
| 大量 topic | 分区数过多时元数据和恢复成本高 | 分段 ledger，更适合海量 topic |
| 分层存储 | 3.1 尚未内置，靠保留策略与外部归档 | 支持把冷数据卸载到对象存储或 HDFS，需安装 offloader 插件 |
| 跨机房复制 | 需 MirrorMaker 2 等外置工具 | 内建异步 Geo-Replication |
| 延迟消息 | 需要延迟 topic、时间轮或外部调度 | 原生延迟投递、消息 TTL |
| 消费模型 | 分区 + consumer group，位点管理简单 | 四种订阅：Exclusive/Failover/Shared/Key_Shared |
| 周边工具 | Connect、Streams、Schema Registry、运维工具成熟 | Connectors、Functions、内置 Schema，周边工具较新 |

延迟消息是很多业务选 Pulsar 的直接原因：订单超时关闭、重试阶梯在 Kafka 上通常要自己建延迟 topic、时间轮服务或外部调度；Pulsar 的 `deliverAfter` 和 `deliverAt` 由 broker 直接支持。但要注意两点：在 2.10 及更早版本中，延迟投递只对 `Shared` 订阅生效，`Exclusive`、`Failover` 等订阅类型会把延迟消息立即投递；延迟消息长期不被消费还会阻止旧 ledger 被删除，并与 backlog quota 互相影响，长延迟场景要单独评估保留策略和配额。反过来，Kafka 在流处理周边组件上更成熟，Kafka Streams、Connect 连接器数量、事务型生产和消费（配合 `read_committed`）以及熟悉 Kafka 的工程师都更多，遇到问题可查的案例也更多；Pulsar 2.8 之后也提供了事务 API，但在 2.10 时期主要覆盖 Shared 订阅，周边组件和工具仍在完善。

## 副本与一致性机制的差异

Kafka 的副本同步在 broker 间完成，依靠 ISR、`min.insync.replicas` 和 leader epoch 选主；`acks=all` 配合足够的 ISR 才能在单 broker 故障时不丢已确认消息。消费端每个分区同一时刻只由组内一个消费者读取，顺序简单直接。Pulsar 的 BookKeeper 使用 ledger 副本，写入有 write quorum 和 ack quorum，单集群内可以做到强持久；跨集群复制则是 broker 之间异步推送，和单集群副本不是一回事。

Pulsar 的订阅类型分工更细：`Exclusive` 只允许一个消费者；`Failover` 允许多个消费者但只有主消费者接收，主挂掉后切换；`Shared` 像传统队列，每条消息单独 ack、失败可重投，适合任务分发，但不保证同一分区内的顺序，也不支持累积 ack；`Key_Shared` 保证同 key 路由到同一消费者，兼顾负载均衡与按键顺序，但 producer 必须设置 key，批量发送时还要使用按 key 分组的方式，否则同一 key 的消息可能落到不同批次而打乱顺序。如果业务依赖分区内严格顺序，Kafka 的分区消费模型更直接，Pulsar 则需要选 `Exclusive`、`Failover` 或按键使用 `Key_Shared`。

消费者弹性上两者也有差别。Kafka 的 consumer group 在消费者变更时会触发重平衡，即使使用增量协作式再均衡，分区迁移期间仍可能有短暂停顿；Pulsar 的 `Shared` 和 `Key_Shared` 订阅允许消费者平滑加入和离开，连接断开后未确认消息会重新分发给其他消费者。代价是 Pulsar 的位点管理和消息重投语义更复杂，需要更明确地设计 ack 和幂等。

消息去重方面，Kafka 靠幂等生产者和事务（`transactional.id`、`read_committed`）在单分区和事务范围内保证不重复写入与原子提交；Pulsar 的 broker 去重按 `producerName + sequenceId` 判断，需要在 broker 或 namespace 开启，且只在单集群单 topic 内生效，跨集群复制后不会自动去重。无论用哪套系统，消费端幂等仍然是最终一致场景的底线。

## 不同团队的选型建议

判断标准大致是：

已经有 Kafka 体系和流处理作业、团队也熟悉它的运维，继续用 Kafka。它的组件、文档和人才储备是实打实的成本优势，单纯为了“存储计算分离”迁到 Pulsar 往往得不偿失。

topic 数量非常多、多租户隔离和配额是硬需求、需要内建跨机房复制或原生延迟消息，Pulsar 更合适。尤其是大量中小租户共享集群的场景，namespace 级的保留、限流、配额策略能省很多平台化工作。

规模小、运维人力有限时，选团队最熟的。Pulsar 至少多出 BookKeeper 和 ZooKeeper 两层要照看，bookie 掉盘后的自动恢复、GC 停顿和 ledger 副本修复都需要经验，不能只看功能表。

除非有清晰的边界（例如不同业务域或收购整合），不要同时引入两套，双消息中间件的监控、值班和故障定位成本会明显上升。

选型时让对方把故障场景讲清楚：broker 挂一台、bookie 挂一块盘、机房断网、消费者长时间离线各自会发生什么，恢复时间、数据丢失范围和运维动作分别是什么，比单看峰值吞吐更有判断依据。把这些故障路径对齐到自己的业务 SLA，再去对比功能表，结论通常会更清楚。

## 参考文档

- [Apache Kafka 3.1 Documentation — Design: Replication](https://kafka.apache.org/31/design/design/#replication)
- [Apache Pulsar 2.10 — Architecture Overview](https://pulsar.apache.org/docs/2.10.x/concepts-architecture-overview/)
- [Apache Pulsar 2.10 — Messaging](https://pulsar.apache.org/docs/2.10.x/concepts-messaging/)
- [StreamNative Blog — A Guide to Apache Pulsar: Compare Features and Architecture to Apache Kafka](https://streamnative.io/blog/guide-apache-pulsar-compare-features-architecture-to-apache-kafka)
- [Digitalis Blog — Apache Kafka vs Apache Pulsar](https://digitalis.io/post/apache-kafka-vs-apache-pulsar)
