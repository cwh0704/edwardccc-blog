---
title: "消息队列选型：Kafka、Pulsar 与 RocketMQ 5.x"
date: 2024-10-14 21:08:00
description: "从存储模型、延迟消息、事务消息、多租户隔离和运维复杂度几个维度对比 Kafka、Pulsar 与 RocketMQ 5.x，并结合典型业务场景给出选型清单与落地注意事项。"
categories:
  - 架构与分布式
tags:
  - 消息队列
  - 选型
cover: /img/covers/mq-selection-kafka-pulsar-rocketmq.svg
---

给新业务线选消息中间件，候选通常是 Kafka、Pulsar 和 RocketMQ 5.x。三者的常见标签都很清晰：Kafka 吞吐高、周边集成全，Pulsar 计算存储分离、多租户原生，RocketMQ 对业务消息的封装完整。单独看这些说法都有道理，但选型先要回答两个问题：业务最不能接受哪种失败模式，运维团队能不能长期兜住这套系统。

存储模型决定了很多能力上限，也影响运维成本。先拆开三套实现，再对比延迟消息、事务消息、多租户和运维投入。

<!-- more -->

## 三套存储模型的差别

**Kafka** 以分区为基本单位，每个分区是一个只追加的日志，物理上由若干 segment 文件组成，并配有稀疏索引。Leader 副本所在 broker 负责该分区的读写，Follower 通过拉取保持同步。这种无共享（shared-nothing）、贴近本地磁盘顺序写的模型简单可靠，吞吐上限高，代价是 broker 有状态：扩缩容或故障恢复都要做分区副本重分配，单块磁盘和网卡要承接其上全部分区的流量。Kafka 的生态围绕流处理展开，Connect、Streams、Schema Registry 配套都比较成熟。3.x 的 KRaft 模式已经可以脱离 ZooKeeper 运行元数据，但生产上仍需关注 Controller 元数据规模和分区数量。

**Pulsar** 采用计算存储分离：Broker 基本无状态，只负责协议处理、分发和缓存，消息持久化到 BookKeeper 的 Bookie 节点，以 ledger 和 segment 形式组织，元数据放在 ZooKeeper 或 etcd。Broker 可以快速水平扩展，存储通过增加 Bookie 扩容；租户模型天然分 tenant/namespace/topic 三层，内置跨机房复制、保留策略和冷数据分层。代价是组件多，Broker、Bookie、元数据存储和监控都要维护，延迟稳定性受 Bookie 磁盘与 JVM GC 影响，排查链路由一跳变成多跳。BookKeeper 的写确认由 ensemble、write quorum、ack quorum 决定，调低 ack quorum 能降写延迟，但可用性边界也跟着收窄。

**RocketMQ 5.x** 延续了 CommitLog 模型：单个 broker 上所有 topic 的消息顺序写入共享的 CommitLog，再异步构建按队列组织的 ConsumeQueue 索引和按消息 key 的 IndexFile。大量 topic 共享顺序写，磁盘 IO 比较平稳，代价是读路径存在读放大，需要索引文件配合定位。5.x 引入了 Proxy 和 gRPC 协议、独立时间轮调度的定时消息，并把元数据管理往 Controller 模式演进，但核心存储仍然是 broker 本地文件。

## 关键能力逐项对比

| 能力 | Kafka 3.x | Pulsar 3.x | RocketMQ 5.x |
| --- | --- | --- | --- |
| 延迟消息 | 无原生支持，靠多级延迟 topic 或外部调度 | 原生 `deliverAfter`/`deliverAt`，仅持久化 topic 且 Shared/Key_Shared 订阅生效 | 5.x 支持任意秒级定时消息，开源 Broker 默认上限 3 天；4.x 为 18 档固定延迟 |
| 事务消息 | 事务 API 面向 Kafka 内部分区原子写 | 事务 API 支持发送与消费确认原子化 | 半消息加 Broker 回查，面向本地事务与发消息一致 |
| 多租户隔离 | ACL、配额，通常按集群隔离 | tenant/namespace 级隔离与配额 | namespace 隔离与配额 |
| 消费模型 | 拉取为主，分区内有序 | 拉取与订阅型并存，队列/共享订阅 | 推拉结合，支持顺序消息、重试队列与死信 |
| 运维复杂度 | 中等，KRaft 模式不再依赖 ZooKeeper | 较高，Broker、Bookie、元数据组件都要管 | 中等偏低，NameServer 轻量，Java 技术栈友好 |

延迟消息是差异最大的能力。Kafka 没有内置的任意延迟投递，常见做法是建 1 分钟、5 分钟、30 分钟等多级延迟 topic，消费到期后再转发到下一级，实现复杂且精度取决于轮询和转发链路。Pulsar 和 RocketMQ 5.x 都由 Broker 端调度，业务只需指定投递时间。有两个容易踩的限制：Pulsar 的延迟投递只在 Shared 或 Key_Shared 订阅下生效，Exclusive/Failover 订阅会忽略延迟立即投递；RocketMQ 5.x 开源 Broker 的默认 `timerMaxDelaySec` 为 3 天（259200 秒）、精度默认 1 秒，而且目标 topic 要显式声明为 `DELAY` 消息类型，超过上限会被 Broker 校验拒绝，只有定时时间早于当前时间才会立即投递。

```java
// RocketMQ 5.x 经典 remoting 客户端：指定相对延迟，Broker 端定时调度
Message msg = new Message("order-delay-topic", "order-timeout",
        orderId.getBytes(StandardCharsets.UTF_8));
msg.setKeys(orderId);
msg.setDelayTimeSec(30 * 60); // 30 分钟后投递，开源 Broker 默认上限 3 天（259200 秒）
SendResult result = producer.send(msg);
```

```java
// Pulsar：由服务端保存延迟投递，不占用同分区普通消息的消费位点
producer.newMessage()
    .key(orderId)
    .value(orderId.getBytes(StandardCharsets.UTF_8))
    .deliverAfter(30, TimeUnit.MINUTES)
    .send();
```

事务消息是另一处容易混淆的地方。Kafka 的事务解决的是“消费一批消息、处理、再产出另一批消息”的原子提交，配合 `isolation.level=read_committed` 实现流处理内部的精确一次，它并不把外部数据库事务和消息发送绑在一起。Pulsar 的事务也类似，把同一事务内的发送和消费确认打包，提交或中止一起生效。RocketMQ 的事务消息针对的是“本地事务成功才发消息”：先写半消息，本地事务执行后提交或回滚，Broker 对长时间未决的半消息回查业务状态。注意它必须用 `TransactionMQProducer` 并通过 `sendMessageInTransaction` 发送：

```java
// RocketMQ 事务消息：半消息 + 本地事务 + Broker 回查
TransactionMQProducer producer = new TransactionMQProducer("order-tx-producer");
producer.setNamesrvAddr("10.0.0.10:9876");
producer.setTransactionListener(new TransactionListener() {
    @Override
    public LocalTransactionState executeLocalTransaction(Message msg, Object arg) {
        try {
            orderService.createOrder((OrderCmd) arg); // 本地数据库事务
            return LocalTransactionState.COMMIT_MESSAGE;
        } catch (Exception e) {
            return LocalTransactionState.ROLLBACK_MESSAGE;
        }
    }

    @Override
    public LocalTransactionState checkLocalTransaction(MessageExt msg) {
        // 回查要按业务主键幂等查询；未查到记录时先返回 UNKNOW，
        // 避免本地事务尚未提交完成就被误回滚，超过时间窗口仍无记录再回滚
        if (orderService.exists(msg.getKeys())) {
            return LocalTransactionState.COMMIT_MESSAGE;
        }
        long elapsedMs = System.currentTimeMillis() - msg.getBornTimestamp();
        return elapsedMs > 60_000L
                ? LocalTransactionState.ROLLBACK_MESSAGE
                : LocalTransactionState.UNKNOW;
    }
});
producer.start();
TransactionSendResult sendResult =
        producer.sendMessageInTransaction(msg, new OrderCmd(orderId));
```

即便用了事务消息，消费端依然要幂等，回查也有延迟成本。不少团队更倾向于本地消息表加 CDC 的 Outbox 方案，把一致性逻辑留在自己可控的数据库里。

## 结合场景的选型清单

先明确业务特征，再对应产品，比背参数表有效得多。

日志采集、流式计算和事件溯源场景，Kafka 更合适，和 Flink、Spark、Connect 集成最顺，托管选择也最多。多租户共享集群、跨机房复制、topic 数量多且租户差异大的场景，Pulsar 的租户隔离和计算存储分离优势明显，前提是有人能长期运维 BookKeeper，并接受组件数量。业务消息、订单状态流转、需要延迟或事务消息时，RocketMQ 5.x 更贴合，Java 客户端成熟，重试队列、死信、消息轨迹等功能都齐。规模很小、只需要简单的点对点或发布订阅的，云上托管服务或者 RabbitMQ 这类更轻的方案往往更合适，不必为高吞吐模型付运维成本。

评估时还要问清消息大小与保留时长。Kafka 默认单条消息上限约 1 MB，RocketMQ 默认约 4 MB，Pulsar 默认约 5 MB，大消息要么调高限制并评估内存和页缓存，要么改成对象存储传引用。长时间保留大量消息会直接放大磁盘成本；Pulsar 的存储分离让分层到对象存储更自然；RocketMQ 大消息需要拆分或走对象存储引用。顺序范围、消费重试语义、消息 TTL、是否需要消息查询也都是必问项。

## 上生产后容易忽略的限制

Kafka 容易出问题的地方集中在分区数与消费者组重平衡：分区太少限制并行度，太多会增加 Controller 元数据压力和重平衡耗时；`acks=all` 还要配合 `min.insync.replicas` 才有意义，否则 ISR 收缩到只剩一个副本时仍可能丢数据；延迟消息方案要防止延迟队列积压拖住正常消息。

Pulsar 要盯 Bookie 磁盘水位、ledger 复制延迟和 Broker 读缓存，Bookie 故障或磁盘写满时整体写入会受影响，组件之间的版本兼容和升级顺序要提前做矩阵。启用跨机房复制时还要算清复制流量和命名空间级别的保留策略，别让一边的堆积把另一边拖垮。

RocketMQ 的共享 CommitLog 让磁盘 IO 更平稳，但热点 topic 的消费堆积、索引文件膨胀也会拖慢定位；顺序消息重试时会阻塞同队列后续消息，必须配合告警、重试上限和死信处理。定时消息依赖 Broker 内部定时存储，升级或迁移集群时要确认定时消息的状态兼容。

建议尽量统一到一种核心 MQ，减少团队要掌握的故障模型；如果确实同时有流处理和业务消息，可以按“Kafka 做数据管道、RocketMQ 做业务消息”的边界划分。选型文档里写清每个决定的取舍和退出成本，比只列功能对比表更有用。换消息中间件的代价比换缓存高得多，上线前做一轮压测和故障演练，远比出问题后返工便宜。

## 参考文档

- [Apache Kafka 3.8 Documentation — Design](https://kafka.apache.org/38/design)
- [Apache Pulsar 3.3 Documentation — Messaging](https://pulsar.apache.org/docs/3.3.x/concepts-messaging/)
- [Apache RocketMQ 5.x Documentation — Delay Message](https://rocketmq.apache.org/docs/featureBehavior/02delaymessage/)
- [Apache RocketMQ 5.x Documentation — Transaction Message](https://rocketmq.apache.org/docs/featureBehavior/04transactionmessage/)
- [StreamNative Blog — How Pulsar's architecture delivers better performance than Kafka](https://streamnative.io/blog/how-pulsars-architecture-delivers-better-performance-than-kafka)
