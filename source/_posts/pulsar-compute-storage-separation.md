---
title: "Pulsar 初体验：计算存储分离与订阅模式"
date: 2020-08-11 23:11:00
description: "以 Pulsar 的 Broker、BookKeeper 与分层存储为线索，拆解计算存储分离的读写路径，并对比四种订阅模式的顺序与确认语义及实际使用中的踩坑。"
categories:
  - 架构与分布式
tags:
  - Pulsar
  - 消息队列
cover: /img/covers/pulsar-compute-storage-separation.svg
---

本地测试环境里建了一个 4 分区的 topic，把持有其中一部分分区的 Broker 进程直接 kill 掉，生产者重连后继续发送，消费者只停顿了很短的几秒。这个实验让我想起之前在 Kafka 集群上扩容分区的麻烦：分区副本要跨 Broker 迁移数据，流量越大搬迁越慢。Pulsar 把“服务连接和协议处理”与“消息日志落盘”拆成了两层，扩容和故障恢复的方式确实不一样。

<!-- more -->

## 存算分离到底分离了什么

在 Pulsar 中，一个 topic 的消息并不落在处理它的 Broker 本地磁盘上，而是写入 Apache BookKeeper 的 Bookie 节点。Broker 只负责连接管理、协议解析、分发、游标（cursor）和元数据协调，本身接近无状态；topic 被拆成一段段 Ledger，Ledger 的副本按 Ensemble 分布到多个 Bookie 上。Bookie 的存储由 journal（顺序追加、负责崩溃恢复）、entry log 和索引组成，Broker 写消息时要等 WriteQuorum 个副本落盘，并按 AckQuorum 决定什么时候向生产者确认。

这样带来两个直接结果。第一，扩存储只加 Bookie，扩连接和吞吐只加 Broker，两者不用一起搬数据；Broker 宕掉后，它持有的分区由其他 Broker 接管，新的 Broker 直接从 Bookie 读取 Ledger，不依赖本地磁盘上的副本。第二，分区在 Pulsar 里更接近逻辑概念，Ledger 会按大小或时间滚动，天然打散到不同 Bookie，单个大分区也不会把某块盘写满。

元数据在当时的默认部署里由 ZooKeeper 保存，包括 topic 归属、Ledger 元信息、游标位置等。Broker 上还可以配置分层存储（tiered storage）：旧的 Ledger 段卸载到对象存储或 HDFS，Bookie 只保留最近的热数据，历史消息仍可按游标读取。对需要长期保留消息、又不想一直堆 SSD 的场景，这个特性比单纯扩大磁盘更有吸引力。

```properties
# conf/broker.conf 示例：三副本写入，至少两个副本确认
managedLedgerDefaultEnsembleSize=3
managedLedgerDefaultWriteQuorum=3
managedLedgerDefaultAckQuorum=2

# 分层存储需要部署 offloader 插件，这里仅示意开启方式
managedLedgerOffloadDriver=aws-s3
# 超过阈值的旧 Ledger 段会被卸载到对象存储（不同小版本属性名略有差异）
```

```bash
bin/pulsar-admin topics create-partitioned-topic \
  persistent://example/ns/order-events --partitions 4
bin/pulsar-admin topics subscriptions persistent://example/ns/order-events
bin/pulsar-admin topics stats persistent://example/ns/order-events
```

最后一条 `stats` 很值得经常看：它能看出每个订阅的 backlog、未确认消息数和消费速率。消息堆积到底是在 Broker 写不动、Bookie 响应慢，还是消费者处理不过来，这张输出比只看监控图更直接。

## 四种订阅模式怎么选

同一个 topic 可以被多个订阅组消费，每个订阅组内部再按订阅类型决定消息怎么分给多个消费者：

- **Exclusive**：一个订阅只允许一个消费者连接，第二个消费者接入会报错。所有消息按发布顺序交给这一个消费者，适合必须严格串行处理、或者单消费者吞吐足够的场景。
- **Failover**：允许多个消费者连接同一个订阅，但同一时刻只有一个主消费者在工作，其余按消费者名字排序待命。主消费者断开后，待命者接管并从未确认的位置继续，顺序不丢。它解决的是消费端高可用，而不是并行吞吐。
- **Shared**：消息轮询分发给订阅内的多个消费者，吞吐能横向扩展，但消息之间没有顺序保证。某条消息处理失败不确认，会在超时后重新投递给其他消费者，因此业务必须能接受乱序和重复。
- **Key_Shared**：介于两者之间。带有相同 key 的消息始终交给同一个消费者，从而做到按 key 有序、消费者之间并行。它要求生产者为消息设置 key，且消费组 rebalance 时 key 的归属会变化，正在处理的消息需要靠超时重投兜底。

360 度对比下来，我的理解是：Failover 保证的是“这份订阅一直有人干活”，Shared 追求的是“大家一起把量吃完”，Key_Shared 想在并行和局部有序之间折中。很多团队从 Kafka 迁过来，最不习惯的就是 Kafka 用分区天然保证同 key 有序，而 Pulsar 的 Shared 订阅默认不保证顺序；如果业务依赖订单号有序，就必须显式选 Key_Shared 或自己按 key 做分发。

```java
PulsarClient client = PulsarClient.builder()
        .serviceUrl("pulsar://10.0.0.10:6650")
        .build();

Consumer<byte[]> consumer = client.newConsumer()
        .topic("persistent://example/ns/order-events")
        .subscriptionName("order-worker")
        .subscriptionType(SubscriptionType.Key_Shared)
        .ackTimeout(30, TimeUnit.SECONDS)                 // 超时未确认自动重投
        .negativeAckRedeliveryDelay(5, TimeUnit.SECONDS)  // 显式失败后延迟重投
        .subscribe();

while (running) {
    Message<byte[]> msg = consumer.receive();
    try {
        String orderId = msg.getKey();                    // Key_Shared 依赖业务 key
        handle(orderId, new String(msg.getPayload(), StandardCharsets.UTF_8));
        consumer.acknowledge(msg);                        // 单条确认
    } catch (Exception e) {
        consumer.negativeAcknowledge(msg);                // 交给其他消费者或稍后重试
    }
}
```

生产端相应地调用 `producer.newMessage().key(orderId).value(payload).send()`。要注意 Key_Shared 当时还在快速演进，升级小版本前最好在测试环境确认 key 分配、批量发送和 rebalance 的行为；另外如果开启批量发送，不同 key 混在同一批里，消费端按 key 拆分后的顺序语义也要额外验证。

## 踩坑与边界

第一个坑是 Bookie 的容量规划。三副本写入并不等于任意坏两台都能写：当可用 Bookie 少于 AckQuorum 时，写入会失败或被阻塞，Broker 会尝试补充新副本，但补副本本身要读其他 Bookie 的数据。Bookie 的 journal 最好和 ledger 存储分开磁盘，否则高吞吐写入时 fsync 互相拖慢；本地压测时我见过 journal 与数据同盘导致写延迟抖动明显的情况。

第二个坑是“Broker 无状态”不等于“随便杀”。Broker 不存消息，但缓存了 Ledger 元数据、分发状态和游标；重启后需要从 BookKeeper 和元数据存储重建，短时间内分区会经历所有权切换和重连。如果还开了去重（deduplication）或事务，状态恢复的代价会更高。

第三个坑是订阅与保留策略。消费者长时间离线时，只要订阅游标还在，Broker 默认会为它保留消息；不用的订阅要及时清理，否则 backlog 会一直占着 Bookie 空间。反过来，如果设置了较短的 retention，消费者离线超过这个时间，游标可能已经越界，回来时只能从可用范围重新定位，需要明确选择丢数据还是跳过。

至于要不要引入 Pulsar，我的判断是：如果现有 Kafka 集群用得顺、只需要“分区内有序 + 消费组”，迁移收益很小；如果确实需要存储与计算独立扩容、多租户隔离、分层存储或灵活的订阅语义，并且愿意承担 BookKeeper、ZooKeeper 这套组件的运维成本，Pulsar 值得认真评估。为了“存算分离”四个字就新上一套消息队列，往往低估了长期维护的账单。
