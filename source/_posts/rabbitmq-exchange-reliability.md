---
title: "RabbitMQ 入门：交换机、队列与消息可靠性"
date: 2018-11-15 20:32:00
description: "从消息被静默丢弃的场景讲起，梳理 RabbitMQ 的交换机与绑定，以及 publisher confirm、手动 ACK、持久化、死信队列和消费幂等的配合，并总结队列堆积排查要点。"
categories:
  - 架构与分布式
tags:
  - RabbitMQ
  - 消息队列
cover: /img/covers/rabbitmq-exchange-reliability.svg
---

生产者端 `basicPublish` 发到默认交换机，消费者端监听一个队列，两边都启动成功、没有报错，消息却一条也没收到。查半天才发现：发到默认交换机（名字为空字符串）的消息只会路由到队列名与 routing key 完全相同的队列，双方声明的队列名不一样，消息就被直接丢弃了。RabbitMQ 里“发出去不等于送达”，是入门时最先要理解的一点。

<!-- more -->

## 交换机、绑定与路由

AMQP 里生产者不直接把消息写进队列，而是发给交换机（Exchange），交换机根据类型和绑定关系决定投递到哪些队列。常见四种类型：

- `direct`：routing key 与 binding key 完全匹配，适合按事件类型点对点分发。
- `topic`：binding key 支持 `*`（匹配一个单词）和 `#`（匹配零个或多个单词），例如 `order.*.paid`、`order.#`。
- `fanout`：忽略 routing key，广播到所有绑定的队列。
- `headers`：按消息头匹配，性能和可读性都一般，用得少。

有一个容易混的点：多个消费者监听同一个队列时是竞争消费，同一条消息只会被其中一个消费者处理；要做广播，每个服务各自声明队列并绑定到同一个 fanout 交换机。交换机收到消息但没有任何匹配的队列时，默认直接丢弃。想感知这种丢弃，可以发布时设置 `mandatory` 并注册 `ReturnListener`，或者给交换机配置备用交换机（`alternate-exchange`），把无法路由的消息转到兜底队列。

```java
ConnectionFactory factory = new ConnectionFactory();
factory.setHost("127.0.0.1");
factory.setPort(5672);
Connection conn = factory.newConnection();
Channel channel = conn.createChannel();

// durable=true，重启后交换机与队列仍然存在
channel.exchangeDeclare("order.exchange", "topic", true);
channel.queueDeclare("order.notify.queue", true, false, false, null);
channel.queueBind("order.notify.queue", "order.exchange", "order.*.paid");
```

## 可靠性要分三段做

“消息不丢”需要在生产端、Broker 和消费端各自做好，漏掉任何一段都会出现缺口。

生产端：交换机和队列声明为 durable，消息设置 `deliveryMode=2`（`MessageProperties.PERSISTENT_TEXT_PLAIN`），否则重启后队列和消息都没了。但只靠持久化还不够，Broker 需要确认接管了消息，靠的是 publisher confirm。开启 confirm 后，Broker 对每条消息回 `basic.ack` 或 `basic.nack`；对发往 durable 队列的持久化消息，ack 要等消息批量写入磁盘之后才返回，持续写入时延迟可能到几百毫秒。需要留意的是 RabbitMQ 队列在发送 ack 前并不保证 `fsync`，因此主机掉电仍有丢失已确认消息的可能；对数据安全要求更高的场景要额外评估，不能把 confirm 当成绝对保险。

```java
channel.confirmSelect();
channel.addConfirmListener(
    (seq, multiple) -> System.out.println("ack seq=" + seq),
    (seq, multiple) -> System.out.println("nack seq=" + seq));

// 路由键 order.domestic.paid 匹配上面 topic 绑定键 order.*.paid（* 匹配中间一个单词）
channel.basicPublish("order.exchange", "order.domestic.paid",
        MessageProperties.PERSISTENT_TEXT_PLAIN, payload);
```

异步 `ConfirmListener` 配合未确认消息的映射表，比 `waitForConfirms()` 逐条同步等待吞吐好很多；事务模式（`txSelect`、`txCommit`）同步阻塞，吞吐代价极大，一般只在特殊场景考虑。confirm 只表示 Broker 接管了消息，不代表消费者处理成功；发布失败重发，或者 confirm 超时但消息其实已经落库，都会带来重复消息。

消费端：关闭自动 ACK，处理完再 `basicAck`。失败时用 `basicNack(tag, false, false)` 拒绝且不重新入队，交给死信交换机；如果选 `requeue=true` 重试，必须限制重试次数，否则一条坏消息会在队列里反复循环。`basicQos(prefetchCount)` 限制单个消费者的未确认消息数，既避免某个消费者被塞满内存，也能让慢消费者少拿消息。

```java
channel.basicQos(10); // 每个消费者最多 10 条未确认消息
channel.basicConsume("order.notify.queue", false, (consumerTag, delivery) -> {
    long tag = delivery.getEnvelope().getDeliveryTag();
    try {
        handle(delivery.getBody());
        channel.basicAck(tag, false);
    } catch (Exception e) {
        // 不重回队列，由死信交换机接管
        channel.basicNack(tag, false, false);
    }
}, consumerTag -> {});
```

## 死信队列、TTL 与重复投递

声明队列时通过参数加上 `x-dead-letter-exchange`，必要时再配 `x-dead-letter-routing-key`，消息在三种情况下会被转到死信交换机：被消费者 `reject`/`nack` 且 `requeue=false`、消息 TTL 过期、队列达到长度限制被挤掉。

```java
Map<String, Object> args = new HashMap<>();
args.put("x-dead-letter-exchange", "order.dlx");
args.put("x-dead-letter-routing-key", "order.dead");
channel.queueDeclare("order.notify.queue", true, false, false, args);
```

用 TTL 加死信可以实现延迟消息，但按消息设置的 TTL（`expiration` 属性）在队列里只会在消息到达队头时检查是否过期：如果先入队一条长 TTL 消息，后面短 TTL 的消息只能排队等着，被堵到长消息过期为止，延迟并不准确。需要较精确的延迟投递时，可以按固定延迟拆成多个队列，或者使用 `rabbitmq_delayed_message_exchange` 插件，再或者退回到业务侧的定时表扫描。

消息重复是常态：生产者超时重发、消费者处理完还没来得及 ack 连接就断开、网络抖动都可能造成重投。RabbitMQ 提供的是 at-least-once 语义，业务侧必须自己保证幂等，常见做法是数据库唯一索引或去重表，记录业务唯一键和处理状态。不要在 MQ 层追求 exactly-once。

## 积压排查与几个运行时行为

队列堆积时先看 `rabbitmqctl list_queues name messages messages_ready messages_unacknowledged consumers`，区分是没人消费还是消费太慢。`unacknowledged` 持续上涨而 `consumers` 不为零，多半是消费者卡在某个远程调用上或者忘记 ack。也可以用 `rabbitmqctl list_consumers`、`list_channels` 查看消费者和通道状态。

`Connection` 是线程安全的，推荐在进程内作为长连接复用；非线程安全的是 `Channel`，多个线程共用一个 Channel 并发发布会出现帧交错和各种 channel 协议错误，应该每个线程或每次操作单独获取 Channel。消息体也别太大，几十 KB 以上就要考虑改成传对象存储地址。

还有两个容易忽略的系统级行为：磁盘或内存触发告警时，RabbitMQ 会阻塞所有发布连接，表现是生产者卡住而消费者正常；队列、交换机名打错或 binding key 不匹配时消息会被静默丢弃。每引入一个交换机和重试路径，都要把积压告警、死信告警和消息重放手段一起设计好，否则真出问题时只能手工从日志里捞消息。

## 参考文档

- [RabbitMQ — Reliability Guide](https://www.rabbitmq.com/docs/reliability)
- [RabbitMQ — Consumer Acknowledgements and Publisher Confirms](https://www.rabbitmq.com/docs/confirms)
- [RabbitMQ — Dead Letter Exchanges](https://www.rabbitmq.com/docs/dlx)
- [RabbitMQ — Exchanges](https://www.rabbitmq.com/docs/exchanges)
- [RabbitMQ Delayed Retry Approaches (That Work)](https://jack-vanlightly.com/blog/2017/3/24/rabbitmq-delayed-retry-approaches-that-work)
