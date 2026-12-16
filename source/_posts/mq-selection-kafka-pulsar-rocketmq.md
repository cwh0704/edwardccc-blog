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

团队要为新业务线统一消息中间件，候选是 Kafka、Pulsar 和 RocketMQ 5.x。会上有人说“Kafka 吞吐最高”，有人说“Pulsar 架构最先进”，还有人说“RocketMQ 延迟消息和事务消息开箱即用”。这些说法单独看都有道理，但选型真正要回答的是：我们的业务最不能接受哪种失败模式，以及运维团队能长期兜住哪套系统。

架构没有绝对优劣，存储模型决定了各项能力的边界。下面按我实际评估时会问的问题逐项拆开。

<!-- more -->

## 存储模型决定能力边界

**Kafka** 以分区为基本单位，每个分区是一个只追加的日志，由若干 segment 文件组成，Leader 副本所在 broker 负责该分区的读写，Follower 通过拉取复制。这种“共享无、贴近本地磁盘顺序写”的模型简单可靠、吞吐高，但 broker 是有状态的：扩缩容或故障都要做分区副本重分配，单 broker 磁盘和网络要承接其上所有分区的流量。Kafka 的生态围绕流处理展开，Kafka Connect、Streams 和 Schema Registry 配套成熟。

**Pulsar** 采用计算存储分离：Broker 基本无状态，只负责协议处理与分发，消息写到 BookKeeper 的 Bookie 节点上，以 ledger 和 segment 形式保存。Broker 可以快速水平扩展，存储通过增加 Bookie 扩容；天然支持多租户（tenant/namespace/topic 三层），内置跨机房复制、保留策略和冷数据分层。代价是组件多：Broker、Bookie、元数据存储和 ZooKeeper 都要维护，延迟稳定性受 Bookie 磁盘与 GC 影响，故障排查链路更长。

**RocketMQ 5.x** 延续了 CommitLog 模型：每个 broker 上所有 topic 的消息顺序写入共享的 CommitLog，再异步生成按队列组织的 ConsumeQueue 索引和按消息 key 的 IndexFile。这个设计让大量 topic 的写入都有顺序 IO 收益，也带来了读放大问题，需要索引文件配合定位。5.x 引入了 Proxy 和 gRPC 协议、更灵活的定时消息，并把元数据管理往 Controller 模式演进，但核心存储仍是 broker 本地文件。

## 关键能力逐项对比

| 能力 | Kafka 3.x | Pulsar 3.x | RocketMQ 5.x |
| --- | --- | --- | --- |
| 延迟消息 | 无原生支持，需多级延迟 topic 或外部调度 | 原生支持 `deliverAfter`/`deliverAt` | 5.x 支持任意秒级定时消息，4.x 为固定延迟级别 |
| 事务消息 | 事务 API 面向 Kafka 内部多分区原子写 | 事务 API 支持消费确认与发送原子化 | 半消息加 Broker 回查，面向本地事务与发消息一致 |
| 多租户隔离 | ACL、配额，通常按集群隔离 | tenant/namespace 级别隔离与配额 | namespace 隔离与配额 |
| 消费模型 | 拉取为主，分区内有序 | 拉取与订阅型并存，队列/共享订阅 | 推拉结合，支持顺序消息、重试队列与死信 |
| 运维复杂度 | 中等，KRaft 模式不再依赖 ZooKeeper | 较高，Broker + Bookie + 元数据组件 | 中等偏低，NameServer 轻量，Java 技术栈友好 |

几个差异值得展开。延迟消息上，Kafka 的常见绕法是建立 1 分钟、5 分钟、30 分钟等多级延迟 topic，消费后再转发到下一级，实现复杂且延迟精度受限；Pulsar 和 RocketMQ 5.x 则由 Broker 端调度，业务只需要指定投递时间：

```java
// RocketMQ 5.x：指定秒级延迟，由 Broker 定时调度投递
Message msg = new Message("order-topic", "order-timeout", orderId.getBytes(StandardCharsets.UTF_8));
msg.setDelayTimeSec(30 * 60); // 30 分钟后投递，示例值
SendResult result = producer.send(msg);
```

```java
// Pulsar：deliveryAfter 由服务端保存延迟投递，不阻塞同分区其他消息消费
producer.newMessage()
    .key(orderId)
    .value(orderId.getBytes(StandardCharsets.UTF_8))
    .deliveryAfter(30, TimeUnit.MINUTES)
    .send();
```

事务消息则最容易被误解。Kafka 的事务解决的是“消费一批消息、处理、再产出另一批消息”的原子提交，配合 `read_committed` 实现流处理里的精确一次语义，它并不负责把数据库事务和消息发送绑在一起。RocketMQ 的事务消息针对的正是后者：

```java
// RocketMQ 事务消息：先发半消息，本地事务成功后提交，Broker 会回查未决状态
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
        // 回查必须按业务主键幂等查询，UNKNOW 会让 Broker 稍后再次回查
        return orderService.exists(msg.getKeys())
            ? LocalTransactionState.COMMIT_MESSAGE
            : LocalTransactionState.ROLLBACK_MESSAGE;
    }
});
```

不过即便用了事务消息，消费端依然要幂等，回查也有延迟成本；不少团队更愿意用本地消息表加 CDC 的 Outbox 方案，把一致性逻辑留在自己可控的数据库里。

## 结合场景的选型清单

先明确业务特征再对应产品：

- **日志采集、流式计算、事件溯源**：选 Kafka。它与 Flink、Spark、Connect 生态衔接最顺，社区资料和云上托管选择最多，团队容易招到熟悉的人。
- **多租户共享集群、跨机房复制、topic 数量多且租户差异大**：Pulsar 的租户隔离和计算存储分离优势明显，前提是有人能运维 BookKeeper，并能接受组件数量。
- **业务消息、订单状态流转、需要延迟消息或事务消息**：RocketMQ 5.x 更贴合，Java 客户端成熟，重试队列、死信、消息轨迹等功能完整，国内资料多。
- **规模很小、只需要简单的点对点或发布订阅**：别急着上重组件，云上托管服务或者 RabbitMQ 这种更轻的方案可能更合适。

评估时还要问清消息大小与保留时长：Kafka 默认单条上限较小，需要调整参数并评估内存页缓存；长时间保留大量消息会直接放大磁盘成本；Pulsar 的存储分离让分层到对象存储更自然；RocketMQ 大消息需要拆分或走对象存储引用。另外，顺序范围、消费重试语义、消息 TTL、是否需要消息查询都是必问项。

## 落地后的边界与坑点

Kafka 的坑集中在分区数与消费者组重平衡：topic 创建时分区太少会限制并行度，太多又会增加 Controller 元数据压力和重平衡耗时，延迟消息方案还要防止延迟消息积压拖住正常消息。Pulsar 要盯 Bookie 磁盘水位、ledger 复制延迟和 Broker 缓存，Bookie 故障或磁盘满时整体写入会受影响，且组件间的版本兼容要提前做矩阵。RocketMQ 的共享 CommitLog 让磁盘 IO 更平稳，但单个热 topic 的消费堆积和索引文件也会拖慢定位，顺序消息在重试时会阻塞后续消息，必须配合告警和死信处理。

我的最终建议是尽量统一到一种核心 MQ，减少团队要掌握的故障模型；如果确实同时有流处理和业务消息，可以按“Kafka 做数据管道、RocketMQ 做业务消息”的边界划分。选型文档里最好写清楚每个决定的取舍和退出成本，因为换消息中间件比换缓存难得多，宁可前期多花两周评测，也别靠“业界都说好”拍板。
