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

同一笔支付回调被处理两次、库存被多扣一次，是消息队列里很常见的一类事故。消费者明明处理完业务才提交位点，看起来是至少一次语义，为什么还会重复？往上游查，生产者配置了重试，网络抖动时同一条消息可能被重复写入。所谓“不丢、不重、有序”，从来不是改一个配置就能同时拿到的，需要从生产端、Broker 和消费端分别拆开看。

<!-- more -->

## 生产端：acks、重试与幂等

生产者发送消息时，Broker 的确认级别由 `acks` 决定：`0` 表示发出就不管，性能最高但网络一抖就丢；`1` 表示只等分区 Leader 写入本地日志，Leader 在副本同步前宕机就会丢；`all`（等价于 `-1`）要求 ISR 中所有副本都写入成功。只设 `acks=all` 还不够，如果 Broker 上 `min.insync.replicas` 仍是默认的 1，一旦 ISR 收缩到只剩 Leader，它照样能确认成功，Leader 挂掉后数据还是可能消失。通常三副本配 `min.insync.replicas=2`，同时保持 `unclean.leader.election.enable=false`，防止落后的副本被选为 Leader 导致数据回退。

重试带来两个副作用：重复写入，以及同一分区内消息乱序。没有幂等机制时，一批消息发送超时重试，Broker 可能已经把之前那批写进去了；如果同时有多个请求在途，重试的旧批次还可能晚于新批次落盘。Kafka 0.11 之后生产者支持幂等：开启 `enable.idempotence=true` 后，Producer 会拿到 PID，并为每个分区维护单调递增的序列号，Broker 按序列号去重，每个分区只保留该生产者最近 5 个批次的序列状态，所以在途请求不超过 5 时既能去重，又能保证分区内顺序不乱。开启幂等要求 `acks=all`、`retries>0`、`max.in.flight.requests.per.connection<=5`，如果配置和这些条件冲突又显式打开了幂等，客户端会直接抛 `ConfigException`。2.x 版本里 `enable.idempotence` 默认还是关闭的，需要配置里显式打开。

```java
Properties props = new Properties();
props.put("bootstrap.servers", "10.0.0.21:9092,10.0.0.22:9092,10.0.0.23:9092");
props.put("key.serializer", "org.apache.kafka.common.serialization.StringSerializer");
props.put("value.serializer", "org.apache.kafka.common.serialization.StringSerializer");
props.put("acks", "all");
props.put("enable.idempotence", true);              // 需要 acks=all、retries>0、max.in.flight<=5
props.put("max.in.flight.requests.per.connection", 5);
props.put("retries", Integer.MAX_VALUE);
props.put("delivery.timeout.ms", 120000);           // 2.1 之后用总超时控制重试时长
props.put("linger.ms", 5);
```

`delivery.timeout.ms` 从 2.1 开始提供，限制从 `send()` 到成功或永久失败的总时长，包含等待批次、发送和重试的时间，默认 120000；它必须不小于 `request.timeout.ms` 与 `linger.ms` 之和。设了总超时之后，`retries` 可以保持很大的值，由总时长兜底，而不是去算重试次数和退避时间的组合。

幂等只覆盖**单次生产者会话、单个分区**内因重试产生的重复。生产者进程重启后 PID 会变化，业务层自己重发、或者跨分区就无法靠它去重；它也不保证多个分区之间的顺序，只保证分区内有序。配置了 `transactional.id` 的生产者可以跨会话延续状态，新的生产者实例会通过 epoch 把旧实例 fencing 掉，这一点在后面事务部分会用到。

## 事务与 exactly-once 的真实范围

Kafka 0.11 引入了事务型生产者。配置 `transactional.id` 后，生产者在多个分区上写入的消息以及消费位点可以组成一个原子事务。消费端必须显式把 `isolation.level` 设为 `read_committed`，只读取已提交事务的消息，否则默认的 `read_uncommitted` 仍然会读到已中止事务的数据；配合 `sendOffsetsToTransaction` 可以在“消费、处理、再发送”链路里把结果和位点同时提交，Kafka Streams 的 exactly-once 就是这么实现的。

这套机制只覆盖 Kafka 内部。一旦处理过程要写 MySQL、调第三方接口，Kafka 事务管不到外部系统：消息发出去了数据库没写，或者反过来，都会破坏原子性。想在外部系统也做对，常见办法是幂等消费加唯一键，或者本地事务表（outbox）先记录待发送事件，再由独立任务投递到 Kafka。

事务还有一个容易忽略的副作用：`read_committed` 消费者只能读到最后一个稳定偏移量（LSO）之前的消息，LSO 由该分区上第一个未结束事务的起始偏移决定。如果某个事务超时卡住或者生产者挂了没提交也没中止，这个分区里该事务之后的消息都会被卡住，消费者读不到。生产者的 `transaction.timeout.ms` 默认 60000 毫秒，Broker 的 `transaction.max.timeout.ms` 默认 900000 毫秒（15 分钟），超时后事务协调器会主动中止事务；需要根据业务处理时长合理设置超时，并在异常分支确保 `abortTransaction` 被调用，否则未完成事务会拖住整条消费链路。

## 消费端：自动提交与手动提交的坑

消费者默认 `enable.auto.commit=true`，每隔 `auto.commit.interval.ms`（默认 5000 毫秒）在 `poll()` 调用过程中自动提交上一轮拉取返回的最大位点。如果业务把消息交给异步线程池处理，主线程立刻继续 `poll()`，自动提交可能在异步任务完成之前就把位点推进了，进程崩溃这些消息就丢了；如果处理是同步的但耗时超过 `max.poll.interval.ms`（默认 300000 毫秒），消费者会被踢出消费组触发重平衡，另一个实例可能已经开始消费，而旧实例处理完再提交会抛 `CommitFailedException`。所以生产消费通常关掉自动提交，处理成功后手动 `commitSync`：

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

手动提交后语义变成 at-least-once：处理成功但提交前崩溃，或者提交超时但服务端已经生效，消息都会重放。想把它变成“业务上不重”，只能靠消费端幂等。最直接的方式是给业务表加唯一键，或者建一张去重表，把去重记录和业务更新放在同一个本地事务里：

```sql
CREATE TABLE mq_consume_log (
  biz_key VARCHAR(64) NOT NULL,
  topic VARCHAR(64) NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (biz_key)
) ENGINE=InnoDB;

-- 在业务事务里先插入去重键；INSERT IGNORE 遇到唯一键冲突返回 0 行，说明已处理过
INSERT IGNORE INTO mq_consume_log (biz_key, topic, created_at)
VALUES ('pay_20200615_000123', 'order-pay-callback', NOW());
-- 影响行数为 1 才继续执行订单状态更新、扣库存等业务 SQL
```

去重记录和业务写库必须在同一个事务里，否则可能出现去重表写入成功而业务失败，后面重试被误判为重复。注意普通 `INSERT` 遇到重复键会抛出错误，在 Spring 事务里会把整个事务标记为回滚，用 `INSERT IGNORE` 或在事务外捕获重复键异常再决定是否继续更稳妥。去重表会持续膨胀，需要按时间清理或分区归档，清理窗口要长于消息可能重放的最大时间，否则老消息被重放时去重记录已经没了。

另外，`auto.offset.reset=earliest` 只在消费者组没有已提交位点，或者已提交位点超出保留范围时才生效，并不是每次重启都从头消费。如果消费组离线时间超过 `offsets.retention.minutes`（2.0 起默认 10080 分钟，即 7 天），已提交位点可能被清理，重新上线时就会按 `auto.offset.reset` 决定从头还是从最新开始，选错会悄悄丢掉一大段数据。

## 有序性、重平衡与边界

Kafka 只保证**分区内有序**。要保证同一订单的事件按顺序处理，就按订单号作为消息 key，让它们进入同一个分区；但也因此要接受热点订单造成的分区倾斜。分区数只能增不能减，增加分区后默认分区器按 key 哈希取模的结果会变，同一个 key 的历史消息和新消息可能落到不同分区，切换期间顺序无法保证，所以核心 topic 的分区数要提前规划好，别等流量上来才随手扩。

没有幂等生产者时，`max.in.flight > 1` 配合重试会造成乱序，保守做法是设成 1 或者开启幂等；开启幂等后，在途请求不超过 5 就能在重试场景下保持分区顺序。消费端如果为了吞吐把同一分区的消息并行处理，顺序同样会丢，需要按 key 散列到单线程队列，或者在业务上接受乱序。

还有几类容易被忽略的坑：消费者遇到反序列化失败或业务永远处理不了的消息，会无限重试堵住整个分区，应该捕获后投递到重试 topic 或死信队列再提交位点；自动提交默认开启时，即使代码里没调用 commit，位点也在悄悄前进；Broker 的 `log.retention.*` 如果短于消费最长中断时间，消费者回来时 offset 已出界，又会被 `auto.offset.reset` 接管，选错就会跳过数据；重平衡期间消费会暂停，`max.poll.records` 不要一次调得太大，否则单批处理时间容易超过 `max.poll.interval.ms`。

我的默认建议是：生产者开幂等、`acks=all`、副本数 3 加最小同步副本 2，消费者关自动提交、手动批量提交，并在业务侧用唯一键做幂等，这套组合提供有序的 at-least-once 和业务级去重，复杂度可控。只有在整条链路都在 Kafka 内部、且确实需要流式 exactly-once 时，才值得引入事务带来的额外延迟和运维负担。

## 参考文档

- [Apache Kafka Documentation: Design - Message Delivery Semantics](https://kafka.apache.org/44/design/design/#message-delivery-semantics)
- [Apache Kafka Documentation: Producer Configs](https://kafka.apache.org/44/configuration/producer-configs/)
- [Apache Kafka Documentation: Consumer Configs](https://kafka.apache.org/44/configuration/consumer-configs/)
- [KIP-98: Exactly Once Delivery and Transactional Messaging](https://cwiki.apache.org/confluence/spaces/KAFKA/pages/66854913/KIP-98+-+Exactly+Once+Delivery+and+Transactional+Messaging)
- [Confluent Blog: Exactly-once Semantics is Possible](https://www.confluent.io/blog/exactly-once-semantics-are-possible-heres-how-apache-kafka-does-it/)
