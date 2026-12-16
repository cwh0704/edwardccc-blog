---
title: "Kafka 消息可靠性：不丢、不重、有序"
date: 2020-06-15 22:19:00
description: "从生产者 acks、重试、幂等与事务，到消费者手动提交和幂等消费，拆解 Kafka 在至少一次、至多一次与精确一次投递语义下丢消息、重复和乱序的成因与取舍。"
categories:
  - 架构与分布式
tags:
  - Kafka
  - 消息队列
cover: /img/covers/kafka-reliability-delivery-semantics.svg
---

消费日志里发现同一笔支付回调处理了两次，库存多扣了一次。回看代码，消费者处理完业务逻辑才提交位点，看上去是“至少一次”，重复似乎不可避免；但再往上游查，生产者那边还配了 `retries=3` 和默认的 `acks`，网络抖动时同一条消息可能被重复写入。所谓“不丢、不重、有序”，从来不是改一个配置就能同时拿到的，得从生产端、Broker 和消费端分别拆开看。

<!-- more -->

## 生产端：acks、重试与幂等

生产者发送消息时，Broker 的确认级别由 `acks` 决定：`0` 表示发出就不管，性能最高但网络一抖就丢；`1` 表示只等分区 Leader 写入本地日志，Leader 在副本同步前宕机就会丢；`all`（等价于 `-1`）要求 ISR 中所有副本都写入成功。只设 `acks=all` 还不够，如果 Broker 上 `min.insync.replicas` 仍是默认的 1，一旦 ISR 收缩到只剩 Leader，它照样能确认成功，Leader 挂掉后数据还是可能消失。通常三副本配 `min.insync.replicas=2`，同时关闭 `unclean.leader.election.enable`，防止落后的副本被选为 Leader 导致数据回退。

重试又带来两个副作用：重复写入，以及同一分区内消息乱序。没有幂等机制时，一批消息发送超时重试，Broker 可能已经把之前那批写进去了；而如果同时有多个请求在途，重试的旧消息可能晚于新消息落盘。Kafka 0.11 之后生产者支持幂等：开启 `enable.idempotence=true` 后，Producer 会拿到 PID，并为每个分区维护单调递增的序列号，Broker 按序列号去重，同时保证最多 5 个在途请求下分区内顺序不乱。前提是 `acks=all`、`retries>0`、`max.in.flight.requests.per.connection<=5`。

```java
Properties props = new Properties();
props.put("bootstrap.servers", "10.0.0.21:9092,10.0.0.22:9092,10.0.0.23:9092");
props.put("key.serializer", "org.apache.kafka.common.serialization.StringSerializer");
props.put("value.serializer", "org.apache.kafka.common.serialization.StringSerializer");
props.put("acks", "all");
props.put("enable.idempotence", true);              // 需要 acks=all 且 retries>0
props.put("max.in.flight.requests.per.connection", 5);
props.put("retries", Integer.MAX_VALUE);
props.put("delivery.timeout.ms", 120000);           // 2.1 之后用总超时替代无限重试
props.put("linger.ms", 5);
```

幂等只覆盖**单次生产者会话、单个分区**内因重试产生的重复。生产者进程重启后 PID 会变化，业务层自己重发、或者跨分区就无法靠它去重；另外它不保证多个分区之间的顺序，只保证分区内有序。

## 事务与 exactly-once 的真实范围

Kafka 0.11 引入了事务型生产者。配置 `transactional.id` 后，生产者在多个分区上写入的消息以及消费位点可以组成一个原子事务，消费端设置 `isolation.level=read_committed` 只读取已提交的事务消息，配合 `sendOffsetsToTransaction` 可以在“消费—处理—再发送”链路里把结果和位点同时提交，Kafka Streams 的 exactly-once 就是这么实现的。

但这套机制只覆盖 Kafka 内部。一旦处理过程要写 MySQL、调第三方接口，Kafka 事务管不到外部系统：消息发出去了数据库没写，或者反过来，都会破坏原子性。想在数据库侧也做对，常见办法是幂等消费加唯一键，或者本地事务表（outbox）先记录待发送事件，再由独立任务投递到 Kafka。另一个容易忽略的点是事务的消息会占用未完成状态，如果事务超时或生产者卡住，`read_committed` 的消费者会被最后一个未提交事务卡住，读不到后面的消息，所以 `transaction.timeout.ms` 要合理设置并做好异常中止。

## 消费端：自动提交与手动提交的坑

消费者默认 `enable.auto.commit=true`，每隔 `auto.commit.interval.ms` 自动提交上一次 `poll` 返回的最大位点。如果业务处理是异步的，或者处理时间超过提交间隔，位点已经提交但消息还没处理完，进程崩溃就丢消息；如果先处理完再轮询，位点又没提交，重平衡后会重复。所以生产消费基本都会关掉自动提交，处理成功后手动 `commitSync`：

```java
props.put("enable.auto.commit", false);
props.put("auto.offset.reset", "earliest");
props.put("max.poll.records", 200);
props.put("max.poll.interval.ms", 300000);

while (running) {
    ConsumerRecords<String, String> records = consumer.poll(Duration.ofSeconds(1));
    for (ConsumerRecord<String, String> record : records) {
        // 幂等处理：业务键唯一索引 / 状态机判断，重复投递不会重复扣款
        orderService.handlePayCallbackIdempotent(record.value());
    }
    consumer.commitSync(); // 整批处理完再提交；崩溃会重放，由幂等兜底
}
```

手动提交后语义变成 at-least-once：处理成功但提交前崩溃，消息会重放。想把它变成“业务上不重”，只能靠消费端幂等。最直接的方式是给业务表加唯一键，或者建一张去重表，把去重记录和业务更新放在同一个本地事务里：

```sql
CREATE TABLE mq_consume_log (
  biz_key VARCHAR(64) NOT NULL,
  topic VARCHAR(64) NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (biz_key)
) ENGINE=InnoDB;

-- 在业务事务里先插入去重键，唯一键冲突说明已处理过，直接跳过
INSERT INTO mq_consume_log (biz_key, topic, created_at)
VALUES ('pay_20200615_000123', 'order-pay-callback', NOW());
-- 影响行数为 1 才继续执行订单状态更新、扣库存等业务 SQL
```

去重记录和业务写库必须在同一个事务里，否则可能出现去重表写入成功而业务失败，后面重试被误判为重复。还要防止消息处理超过 `max.poll.interval.ms` 被踢出消费组：被踢后再提交位点会抛 `CommitFailedException`，而另一个实例已经把消息拉走了，于是并发重复消费。处理慢时要么缩小 `max.poll.records`，要么把长耗时逻辑异步化并调整等待时间，别让整个批处理无限拉长。

## 有序性、重平衡与边界

Kafka 只保证**分区内有序**。要保证同一订单的事件按顺序处理，就按订单号作为消息 key，让它们进入同一个分区；但也因此要接受热点订单造成的分区倾斜。分区数只能增不能减，增加分区后同一个 key 的哈希取模结果会变，历史消息和新消息可能落到不同分区，切换期间顺序无法保证，所以核心 topic 的分区数要提前规划好，别等流量上来才随手扩。没有幂等生产者时，`max.in.flight > 1` 配合重试会造成乱序，保守做法是设成 1 或者开启幂等；消费端如果为了吞吐并行处理同一分区的消息，顺序也会丢，需要按 key 散列到单线程队列。

还有几类容易被忽略的坑：消费者遇到反序列化失败或业务永远处理不了的消息，会无限重试堵住整个分区，应该捕获后投递到重试 topic 或死信队列再提交位点；自动提交默认开启时，即使代码里没调用 commit，位点也在悄悄前进；Broker 的 `log.retention.*` 如果短于消费最长中断时间，消费者回来时 offset 已出界，`auto.offset.reset` 决定从头还是从最新开始，选错就会悄悄跳过一大段数据。

我的默认建议是：生产者开幂等、`acks=all`、副本数 3 加最小同步副本 2，消费者关自动提交、手动批量提交，并在业务侧用唯一键做幂等，这套组合提供有序的 at-least-once 和业务级去重，复杂度可控。只有在整条链路都在 Kafka 内部、且确实需要流式 exactly-once 时，才值得引入事务带来的额外延迟和运维负担。
