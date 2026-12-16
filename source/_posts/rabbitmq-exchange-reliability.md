---
title: "RabbitMQ 入门：交换机、队列与消息可靠性"
date: 2018-11-15 20:32:00
description: "从一次消息被静默丢弃的经历讲起，梳理 RabbitMQ 的交换机类型、绑定关系，以及 publisher confirm、手动 ACK、持久化、死信队列和消费幂等如何配合，并总结队列堆积排查等实践要点。"
categories:
  - 架构与分布式
tags:
  - RabbitMQ
  - 消息队列
cover: /img/covers/rabbitmq-exchange-reliability.svg
---

第一次用 RabbitMQ 时，我照着示例在生产者端 `basicPublish` 到默认交换机，消费者端声明了一个队列开始监听，结果两边都启动成功，消息却一条也没收到。查了半天才明白：发到默认交换机的消息只会路由到队列名和 routing key 完全相同的队列，而生产者和消费者声明的两个队列名字不一样，消息被直接丢弃，连报错都没有。

<!-- more -->

## 交换机、绑定与路由

AMQP 里生产者不直接往队列发消息，而是发给交换机（Exchange），交换机根据类型和绑定关系决定投到哪些队列。常见四种：

- `direct`：routing key 完全匹配 binding key，适合点对点按事件类型分发。
- `topic`：binding key 支持 `*`（匹配一个单词）和 `#`（匹配零个或多个单词），例如 `order.*.created`。
- `fanout`：忽略 routing key，广播到所有绑定的队列。
- `headers`：按消息头匹配，性能一般，用得少。

有几个容易混的点：一个队列可以被多个消费者监听，这时是竞争消费，同一条消息只会被其中一个消费者处理；如果要广播，需要每个服务各自声明队列并绑定到同一个 fanout 交换机。交换机收到消息若没有匹配的队列，默认直接丢弃，想拿到通知可以设置 `mandatory` 标志并注册 `ReturnListener`，或者给交换机配置备用交换机（alternate-exchange）。

```java
ConnectionFactory factory = new ConnectionFactory();
factory.setHost("127.0.0.1");
factory.setUsername("guest");
factory.setPassword("guest");
Connection conn = factory.newConnection();
Channel channel = conn.createChannel();

channel.exchangeDeclare("order.exchange", "topic", true);
channel.queueDeclare("order.notify.queue", true, false, false, null);
channel.queueBind("order.notify.queue", "order.exchange", "order.*.paid");
```

## 发和收的可靠性

“消息不丢”需要生产端、Broker、消费端三段都做对。

生产端：交换机和队列要声明为 durable，消息要设置 `deliveryMode=2`（`MessageProperties.PERSISTENT_TEXT_PLAIN`），否则重启后队列和消息都没了。但持久化不等于立即落盘，Broker 收到消息后会先写 page cache，合适时机才 fsync，单机掉电仍可能丢。要确认 Broker 确实接收，需要 publisher confirm：

```java
channel.confirmSelect();
channel.addConfirmListener(
    (seq, multiple) -> System.out.println("ack seq=" + seq),
    (seq, multiple) -> System.out.println("nack seq=" + seq));
channel.basicPublish("order.exchange", "order.paid",
    MessageProperties.PERSISTENT_TEXT_PLAIN, payload);
```

异步 `ConfirmListener` 比 `waitForConfirms()` 逐条同步等待吞吐好很多；事务模式（`txSelect`、`txCommit`）同步阻塞且吞吐差，一般只在需要批量原子提交时才考虑。注意 confirm 只说明 Broker 接管了消息，不代表消费者处理成功。

消费端：关掉自动 ACK，处理完再 `basicAck`；失败时 `basicNack(tag, false, false)` 拒绝且不重新入队，或者 `requeue=true` 重试——但要给重试次数设上限，否则一条坏消息会无限循环。`basicQos(prefetchCount)` 限制每个消费者的未确认消息数，避免某个消费者一口气被塞满内存，也让处理慢的消费者少拿消息。

```java
channel.basicQos(10);
channel.basicConsume("order.notify.queue", false, (consumerTag, delivery) -> {
    try {
        handle(delivery.getBody());
        channel.basicAck(delivery.getEnvelope().getDeliveryTag(), false);
    } catch (Exception e) {
        // 不重回队列，配合 DLX 进入死信处理
        channel.basicNack(delivery.getEnvelope().getDeliveryTag(), false, false);
    }
});
```

## 死信队列与重复投递

声明队列时加 `x-dead-letter-exchange` 和可选的 `x-dead-letter-routing-key`，消息被拒绝不重回队列、过期（TTL）或队列达到长度限制时会被转发到死信交换机。用 TTL 加死信可以做延迟消息，但按消息设置的 TTL 在较早的版本里只检查队头消息是否过期：如果先入队一条很长的 TTL 消息，后面短 TTL 的消息会被堵住，延迟不准。需要精确延迟消息时更适合用 `rabbitmq_delayed_message_exchange` 插件，或者干脆在业务侧用定时表扫描。

消息重复是常态而不是异常：生产者 confirm 超时重发、消费者处理完还没来得及 ack 就断开、网络分区都可能造成重投。RabbitMQ 提供的是 at-least-once 语义，业务侧必须自己保证幂等，通常用数据库唯一索引或独立的去重表，记录业务唯一键和处理状态。不要试图在 MQ 层追求 exactly-once。

## 排查与边界

队列堆积时先看 `rabbitmqctl list_queues name messages messages_ready messages_unacknowledged consumers`，区分是没人消费还是消费太慢。`unacknowledged` 一直涨而 `consumers` 不为零，多半是消费者卡在某个调用上或者忘记 ack。连接和通道都不是线程安全的，特别是 `Channel`，多个线程共用一个 Channel 并发发布会出现帧交错和奇怪的错误，应该每个线程或每次操作单独获取 Channel。消息体也别太大，几十 KB 以上就要想想是不是该传对象存储地址。

最后一点认知：MQ 解决的是异步解耦和削峰，不是免费的可靠性。每引入一个交换机和一个重试路径，都要把积压告警、死信告警和重放手段一起设计好，否则出问题时只能手工从日志里捞消息。
