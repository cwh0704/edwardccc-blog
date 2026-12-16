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

把一个分区的 Owner Broker 直接 kill 掉，生产者重连后可以继续发送，消费者停顿很短的几秒就继续消费，这是 Pulsar 存算分离架构下比较典型的表现。和 Kafka 分区副本跟着 Broker 本地磁盘走、扩容要跨 Broker 搬数据的模型不同，Pulsar 把“服务连接和协议处理”与“消息日志落盘”拆成了两层，扩容和故障恢复的方式也随之改变。

<!-- more -->

## 存算分离到底分离了什么

在 Pulsar 中，一个 topic 的消息并不落在处理它的 Broker 本地磁盘上，而是写入 Apache BookKeeper 的 Bookie 节点。Broker 负责连接管理、协议解析、分发、游标（cursor）和元数据协调，本身接近无状态；topic 在存储上由多个 Managed Ledger 组成，每个 Ledger 是一段只追加、单写者的复制日志，会按大小或时间滚动关闭并创建新的 Ledger。Ledger 的副本按 Ensemble 分布到多个 Bookie 上，写入时每条消息写入 WriteQuorum 个 Bookie，收到 AckQuorum 个确认就向生产者返回。

Bookie 的存储由三部分组成：journal 是顺序追加的预写日志，负责崩溃恢复，通常要求单独的高性能磁盘；entry log 保存实际的 Ledger 条目；index 记录每个 Ledger 在 entry log 中的位置索引。读取旧消息时 Broker 从 Bookie 取；如果消息还在 Broker 的 Managed Ledger 读缓存里，就直接从内存分发，backlog 很大时才回落到 Bookie 读盘。持久化消息和订阅游标都存在 BookKeeper 里，ZooKeeper 在当时的默认部署中保存集群配置、Ledger 元数据、topic 归属等协调信息。

这样带来两个直接结果。第一，扩存储只加 Bookie，扩连接和吞吐只加 Broker，两者不用一起搬数据；Broker 宕掉后，它持有的分区由其他 Broker 接管，新 Broker 直接从 BookKeeper 读取 Ledger，不依赖本地磁盘上的副本。第二，分区在 Pulsar 里更接近逻辑概念，Ledger 滚转后天然打散到不同 Bookie，单个大分区也不会把某块盘写满；把 WriteQuorum 设得小于 Ensemble 时，条目还会按 entry id 对 Ensemble 取模做条带化写入，进一步均衡各 Bookie 的 I/O。

Bookie 副本参数要满足 `Ensemble >= WriteQuorum >= AckQuorum`，否则 Ledger 创建失败。broker.conf 里默认三个值都是 2，下面示例是常见生产配置：

```properties
# conf/broker.conf 示例：三副本写入，至少两个副本确认
managedLedgerDefaultEnsembleSize=3
managedLedgerDefaultWriteQuorum=3
managedLedgerDefaultAckQuorum=2

# 分层存储需要部署 offload 插件，这里仅示意开启方式
managedLedgerOffloadDriver=aws-s3
# 超过阈值的旧 Ledger 段会被卸载到对象存储或 HDFS（不同小版本属性名略有差异）
```

Broker 上还可以配置分层存储（tiered storage）：旧的 Ledger 段卸载到对象存储或 HDFS，Bookie 只保留最近的热数据，历史消息仍可按游标读取。对需要长期保留消息、又不想一直堆 SSD 的场景，这个特性比单纯扩大磁盘更有吸引力。

```bash
bin/pulsar-admin topics create-partitioned-topic \
  persistent://example/ns/order-events --partitions 4
bin/pulsar-admin topics subscriptions persistent://example/ns/order-events
bin/pulsar-admin topics stats persistent://example/ns/order-events
```

`stats` 很值得经常看：它能看出每个订阅的 backlog、未确认消息数和消费速率。消息堆积到底是在 Broker 写不动、Bookie 响应慢，还是消费者处理不过来，这张输出比只看监控图更直接。

## 四种订阅模式怎么选

同一个 topic 可以被多个订阅组消费，每个订阅组内部再按订阅类型决定消息怎么分给多个消费者：

- **Exclusive**：一个订阅只允许一个消费者连接，第二个消费者接入会报错。所有消息按发布顺序交给这一个消费者，适合必须严格串行处理、或者单消费者吞吐足够的场景。
- **Failover**：允许多个消费者连接同一个订阅，但同一时刻只有一个主消费者在工作，其余按消费者名字排序待命。主消费者断开后，待命者接管并从未确认的位置继续，顺序不丢。它解决的是消费端高可用，而不是并行吞吐。
- **Shared**：消息轮询分发给订阅内的多个消费者，吞吐能横向扩展，但消息之间没有顺序保证。某条消息处理失败不确认，会在超时后重新投递给其他消费者，因此业务必须能接受乱序和重复。
- **Key_Shared**：介于两者之间。带有相同 key 或 orderingKey 的消息始终交给同一个消费者，从而做到按 key 有序、消费者之间并行。它要求生产者为消息设置 key，且消费组 rebalance 时 key 的归属会变化，正在处理的消息需要靠超时重投兜底；Key_Shared 当时也不支持累计确认，生产者需要关闭批量发送或使用按 key 分批的 batch builder，否则不同 key 混在一批里会让顺序语义变得难以验证。

对比下来，Failover 保证的是“这份订阅一直有人干活”，Shared 追求的是“大家一起把量吃完”，Key_Shared 想在并行和局部有序之间折中。很多团队从 Kafka 迁过来，最不习惯的就是 Kafka 用分区天然保证同 key 有序，而 Pulsar 的 Shared 订阅默认不保证顺序；如果业务依赖订单号有序，就必须显式选 Key_Shared 或自己按 key 做分发。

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

生产端相应地调用 `producer.newMessage().key(orderId).value(payload).send()`。Key_Shared 当时还在快速演进，升级小版本前最好在测试环境确认 key 分配、批量发送和 rebalance 的行为。

## 踩坑与边界

Bookie 的容量规划不能只看“三副本”。AckQuorum=2 意味着写入收到两个副本确认就算成功，可以容忍一个 Bookie 丢失而不丢数据；但如果集群里只剩一个健康 Bookie，或者凑不齐 WriteQuorum 个可用 Bookie，写入就会失败或被阻塞。Bookie 故障时 Broker 会触发 ensemble 变更，把坏掉的 Bookie 从 Ensemble 里替换掉，前提是集群里还有多余的健康 Bookie 可以顶上；只有三个 Bookie 的集群坏掉两个时，副本数再高也写不进去。Bookie 的 journal 最好和 ledger 存储分开磁盘，否则高吞吐写入时 fsync 互相拖慢，写延迟抖动会非常明显。

“Broker 无状态”也不等于可以随便杀。Broker 不存消息，但缓存了 Ledger 元数据、分发状态、Managed Ledger 读缓存和游标；重启后需要从 BookKeeper 和元数据存储重建，短时间内分区会经历所有权切换和客户端重连。如果还开启了去重（deduplication），或者启用了事务协调器（2.6 里 `transactionCoordinatorEnabled` 默认还是关闭的），状态恢复的代价会更高，做滚动重启时要留出足够时间。

订阅与保留策略是另一个容易混淆的点。Pulsar 默认只保留订阅 backlog 里未确认的消息，已经被所有订阅确认的消息会被删除；retention 策略是让已确认的消息再额外保留一段时间或容量，默认是关闭的；消息过期 TTL 控制未确认消息最多存活多久，默认同样关闭。也就是说，只要订阅游标还在，未确认消息会一直占着 Bookie 空间；不用的订阅要及时清理，否则 backlog 会无限增长。如果要给长期离线的消费者兜底，应该根据场景配置 backlog quota 和 TTL，并明确选择生产端阻塞、抛异常还是丢弃最旧的积压消息，而不是把 retention 当成过期清理来用。

至于要不要引入 Pulsar，我的判断是：如果现有 Kafka 集群用得顺、只需要“分区内有序 + 消费组”，迁移收益很小；如果确实需要存储与计算独立扩容、多租户隔离、分层存储或灵活的订阅语义，并且愿意承担 BookKeeper、ZooKeeper 这套组件的运维成本，Pulsar 值得认真评估。为了“存算分离”四个字就新上一套消息队列，往往低估了长期维护的账单。

## 参考文档

- [Apache Pulsar 2.6 Documentation: Architecture Overview](https://pulsar.apache.org/docs/2.6.0/concepts-architecture-overview/)
- [Apache Pulsar 2.6 Documentation: Messaging Concepts](https://pulsar.apache.org/docs/2.6.0/concepts-messaging/)
- [Apache Pulsar 2.6 Documentation: Tiered Storage](https://pulsar.apache.org/docs/2.6.0/concepts-tiered-storage/)
- [Apache BookKeeper Documentation: BookKeeper Concepts and Architecture](https://bookkeeper.apache.org/docs/4.9.2/getting-started/concepts/)
- [StreamNative Blog: A Guide to Apache Pulsar](https://streamnative.io/blog/guide-apache-pulsar-compare-features-architecture-to-apache-kafka)
