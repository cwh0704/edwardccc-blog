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

选型讨论里最容易跑偏的是压测数字：本地示例环境里，单机 Kafka 和 Pulsar 都能跑到很高的吞吐，调好参数后差距往往不足以让架构改姓。真正决定选型的是另一组问题——存储和计算能不能分开扩容、几千个 topic 的成本、租户之间怎么隔离、跨机房复制是不是内建、团队愿意维护几个组件。

<!-- more -->

## 两种存储模型

Kafka 的核心抽象是分区日志。每个 topic 被切成若干 partition，每个 partition 是一个有序、追加写的日志，落在某个 broker 的磁盘上，leader 负责读写，follower 同步副本。计算和存储绑定在同一批 broker 上：加机器要搬迁分区、复制数据，分区数多到一定程度时控制器元数据、文件句柄和重平衡恢复时间都会成为瓶颈。Kafka 3.2 的主线元数据仍在 ZooKeeper 上，KRaft 在 3.x 早期版本仍处于预览和逐步成熟阶段，过去几年关于去掉 ZooKeeper 的讨论很多，但 2022 年中生产部署仍以 ZK 模式为主。

Pulsar 把这两层拆开：Broker 无状态，只负责协议处理、分发和缓存；BookKeeper 的 Bookie 负责持久化；ZooKeeper 保存元数据与协调。一个 topic 分区对应一个 ManagedLedger，由多个 Bookie 上的 ledger 分片组成，写入按 quorum 确认，读由 broker 从 Bookie 拉取。扩容存储只需加 Bookie，broker 可以随时加；topic 的存储开销较小，适合大量小 topic、多租户场景。代价是组件更多、链路更长，broker 和 Bookie 的 GC、bookie 故障恢复、ZooKeeper 运维都要纳入监控。

```java
// Pulsar 生产者：批量、压缩和队列控制对吞吐影响很大
PulsarClient client = PulsarClient.builder()
        .serviceUrl("pulsar://10.0.0.11:6650")
        .build();

Producer<byte[]> producer = client.newProducer()
        .topic("persistent://trade/orders/order-events")
        .batchingMaxMessages(1000)
        .batchingMaxPublishDelay(10, TimeUnit.MILLISECONDS)
        .compressionType(CompressionType.LZ4)
        .maxPendingMessages(2000)
        .sendTimeout(30, TimeUnit.SECONDS)
        .create();

// 原生延迟投递，不需要额外调度表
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
max.in.flight.requests.per.connection=5
```

## 功能维度对比

| 维度 | Kafka | Pulsar |
| --- | --- | --- |
| 存储模型 | broker 本地分区日志 | Broker + BookKeeper，计算存储分离 |
| 扩缩容 | 迁分区、复制数据，分区数有上限压力 | broker 无状态，bookie 可独立扩容 |
| 多租户 | 依赖 topic 命名与 ACL，隔离较弱 | tenant/namespace 原生多租户与配额 |
| 大量 topic | 分区数过多时元数据和恢复成本高 | 分段 ledger，更适合海量 topic |
| 分层存储 | 3.2 尚未内置生产可用的分层存储 | 支持把冷数据卸载到对象存储/HDFS |
| 跨机房复制 | 需 MirrorMaker 2 等外置工具 | 内建异步 Geo-Replication |
| 延迟消息 | 需要业务层延迟队列或定时重投 | 原生延迟投递、消息 TTL |
| 消费模型 | 分区 + consumer group，位点管理简单 | 四种订阅：Exclusive/Failover/Shared/Key_Shared |
| 生态 | Connect、Streams、Schema Registry、运维工具成熟 | Connectors、Functions、内置 Schema，生态较年轻 |

延迟消息是很多业务选 Pulsar 的直接原因：订单超时关闭、重试阶梯在 Kafka 上通常要自己建延迟 topic、时间轮服务或外部调度；Pulsar 的 `deliverAfter`/`deliverAt` 由 broker 直接支持。反过来，Kafka 在流处理生态上更成熟，Kafka Streams、Connect 连接器数量、事务型生产和消费（配合 `read_committed`）以及熟悉 Kafka 的工程师都更多，遇到问题可查的案例也更多。

## 副本与一致性机制的差异

Kafka 的副本同步在 broker 间完成，依靠 ISR 和 leader epoch 选主；消费端每个分区同一时刻只由组内一个消费者读取，顺序简单直接。Pulsar 的 BookKeeper 使用 ledger 副本，写入有 write quorum 和 ack quorum，单集群内可以做到强持久；跨集群复制则是 broker 之间异步推送，和单集群副本不是一回事。

Pulsar 的 `Shared` 订阅像传统队列：每条消息单独 ack，失败可重投，适合任务分发；`Key_Shared` 保证同 key 路由到同一消费者，兼顾负载均衡与顺序。但 `Shared` 下同一分区内的消息会被并发消费，如果业务依赖分区内严格顺序就要谨慎。Kafka 的 consumer group 重平衡在消费者变更时会停顿并重新分配分区，Pulsar 的共享订阅扩展消费者则平滑得多，这是两者在弹性上的一个明显差别。

## 怎么选

我的判断标准大致是：

- **已经有 Kafka 体系和流处理作业、团队熟悉其运维**：继续用 Kafka。它的生态、文档和人才储备是实打实的成本优势，单纯为了"存储计算分离"迁到 Pulsar 往往得不偿失。
- **topic 数量非常多、多租户隔离和配额是硬需求、需要内建跨机房复制或原生延迟消息**：Pulsar 更合适。尤其是大量中小租户共享集群的场景，namespace 级的保留、限流、配额策略能省很多平台化工作。
- **规模小、运维人力有限**：选团队最熟的。Pulsar 至少多出 BookKeeper 和 ZooKeeper 两层要照看，bookie 掉盘后的自动恢复、GC 停顿和 ledger 副本修复都需要经验，不能只看功能表。
- **不要同时引入两套**，除非有清晰的边界（例如不同业务域或收购整合），双消息中间件的监控、值班和故障定位成本会明显上升。

最后，选型时让对方把故障场景讲清楚：broker 挂一台、bookie 挂一块盘、机房断网、消费者长时间离线各自会发生什么，比单看峰值吞吐更有参考价值。
