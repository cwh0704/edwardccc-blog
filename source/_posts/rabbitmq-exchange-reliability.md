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

生产者调用发布接口没有报错，消费者却没有收到消息。默认交换机按队列名匹配 routing key，名称不一致时就可能无法路由。确认生产者发出了字节、确认 Broker 接管消息、确认消费者完成业务，是三种不同的结果，可靠性设计需要分别取得证据。

<!-- more -->

## 交换机只负责路由

生产者把消息发到交换机，交换机按类型与绑定选择队列。direct 精确匹配绑定键；topic 的星号匹配一个点分单词，井号匹配零个或多个；fanout 忽略路由键；headers 根据消息头条件匹配。消息可以进入多个队列，也可能没有任何目标队列。

多个消费者监听同一个队列是竞争消费，要广播给多个业务服务，就应为每个服务设置独立队列并绑定到同一个交换机。默认交换机名字为空，每个队列自动按自身名字绑定；不能把空交换机与一个自建 direct 交换机当成同一对象。

交换机存在但没有匹配队列，默认会丢弃消息。发布时启用 mandatory，可以通过返回监听器收到无法路由结果。交换机根本不存在则通常关闭通道，不能靠返回监听器处理。备用交换机可以提供兜底路由，但也要监控其目标队列，不能让未匹配消息长期隐藏。

队列和交换机声明必须与已有属性兼容。同名队列换了持久化标志或参数，会产生协议错误并关闭 Channel。调整死信路径更适合使用受控策略或新队列迁移；在运行消费者上反复重声明，不能修复不兼容拓扑。

## 三段确认分别保证什么

| 环节 | 使用机制 | 成功结果不包含什么 |
| --- | --- | --- |
| 生产者到 Broker | publisher confirm | 消费者业务已成功 |
| 交换机到队列 | mandatory 返回或兜底路由 | 消息已经被消费 |
| 队列到消费者 | 手动 ACK | 数据库与 MQ 自动原子提交 |
| 故障后的重复处理 | 业务幂等键 | 外部副作用天然不会重复 |

交换机和队列 durable 保存拓扑，消息的持久化属性保存消息，两者缺一不可。持久消息进入持久队列后，发布确认需要满足相应的落盘条件；普通瞬时消息的确认不能被解释成耐久保证。确认也无法覆盖存储设备自身失效，仍需要备份和可重放来源。

无法路由的消息也可能得到发布 ACK，因为 Broker 已经完成路由判定。启用 mandatory 后会先返回消息，再确认发布，因此“confirm 成功”与“return 发生”可以同时成立。只检查发布确认，不检查返回结果，仍会把路由失败当成成功。

确认超时属于结果不确定：Broker 可能已经接管，响应只是没有到达生产者。异步确认表需要按通道发布序号记录消息，正确处理 multiple 标志并限制未确认量。重发使用同一个业务消息标识，消费者需要容忍重复。

消费 ACK 的 delivery tag 也属于 Channel，但与发布序号是不同计数。恢复连接或更换 Channel 后，不能把旧 tag 发到新通道。业务完成后再 ACK 可以降低丢失概率，业务成功到 ACK 之间的断连又会导致重复，正确性应由业务存储约束保证。

## 本地验证返回、重投与死信

### 独立拓扑与完整客户端

实验使用 RabbitMQ 3.7.8、Java 客户端 5.4.0、JDK 8 和 Maven。主队列与死信队列都只属于实验，先验证无法路由的返回，再验证重入队标记，最后拒绝消息使其进入死信队列。客户端关闭自动恢复，以便失败直接暴露。

保存依赖为 `pom.xml`，程序为 `src/main/java/RabbitProbe.java`。

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <groupId>demo</groupId><artifactId>rabbit-probe</artifactId><version>1.0</version>
  <properties><maven.compiler.source>1.8</maven.compiler.source><maven.compiler.target>1.8</maven.compiler.target></properties>
  <dependencies>
    <dependency><groupId>com.rabbitmq</groupId><artifactId>amqp-client</artifactId><version>5.4.0</version></dependency>
    <dependency><groupId>org.slf4j</groupId><artifactId>slf4j-simple</artifactId><version>1.7.25</version></dependency>
  </dependencies>
  <build><plugins>
    <plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-dependency-plugin</artifactId><version>2.10</version></plugin>
  </plugins></build>
</project>
```

```java
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import com.rabbitmq.client.Channel;
import com.rabbitmq.client.Connection;
import com.rabbitmq.client.ConnectionFactory;
import com.rabbitmq.client.GetResponse;
import com.rabbitmq.client.MessageProperties;

public class RabbitProbe {
    private static GetResponse take(Channel channel, String queue) throws Exception {
        for (int i = 0; i < 100; i++) {
            GetResponse response = channel.basicGet(queue, false);
            if (response != null) return response;
            Thread.sleep(20);
        }
        throw new AssertionError("empty queue " + queue);
    }
    public static void main(String[] args) throws Exception {
        ConnectionFactory factory = new ConnectionFactory();
        factory.setHost("127.0.0.1");
        factory.setPort(5673);
        factory.setUsername("lab");
        factory.setPassword("local-test-only");
        factory.setAutomaticRecoveryEnabled(false);
        try (Connection connection = factory.newConnection(); Channel channel = connection.createChannel()) {
            channel.exchangeDeclare("lab.events", "direct", true);
            channel.exchangeDeclare("lab.dlx", "direct", true);
            Map<String, Object> parameters = new HashMap<>();
            parameters.put("x-dead-letter-exchange", "lab.dlx");
            parameters.put("x-dead-letter-routing-key", "dead");
            channel.queueDeclare("lab.main", true, false, false, parameters);
            channel.queueDeclare("lab.dead", true, false, false, null);
            channel.queueBind("lab.main", "lab.events", "hit");
            channel.queueBind("lab.dead", "lab.dlx", "dead");
            channel.queuePurge("lab.main");
            channel.queuePurge("lab.dead");
            CountDownLatch returned = new CountDownLatch(1);
            AtomicInteger replyCode = new AtomicInteger();
            channel.addReturnListener((code, text, exchange, key, props, body) -> {
                replyCode.set(code);
                returned.countDown();
            });
            channel.confirmSelect();
            channel.basicPublish("lab.events", "missing", true,
                    MessageProperties.PERSISTENT_TEXT_PLAIN, "drop-1".getBytes(StandardCharsets.UTF_8));
            channel.waitForConfirmsOrDie(5000);
            if (!returned.await(5, TimeUnit.SECONDS) || replyCode.get() != 312) throw new AssertionError("return");
            System.out.println("returned=" + replyCode.get() + " confirmed=true");
            channel.basicPublish("lab.events", "hit", true,
                    MessageProperties.PERSISTENT_TEXT_PLAIN, "event-1".getBytes(StandardCharsets.UTF_8));
            channel.waitForConfirmsOrDie(5000);
            GetResponse first = take(channel, "lab.main");
            channel.basicNack(first.getEnvelope().getDeliveryTag(), false, true);
            GetResponse second = take(channel, "lab.main");
            if (!second.getEnvelope().isRedeliver()) throw new AssertionError("redelivery");
            System.out.println("redelivered=true");
            channel.basicNack(second.getEnvelope().getDeliveryTag(), false, false);
            GetResponse dead = take(channel, "lab.dead");
            System.out.println("dead=" + new String(dead.getBody(), StandardCharsets.UTF_8));
            channel.basicAck(dead.getEnvelope().getDeliveryTag(), false);
            int readyMain = channel.queueDeclarePassive("lab.main").getMessageCount();
            int readyDead = channel.queueDeclarePassive("lab.dead").getMessageCount();
            if (readyMain != 0 || readyDead != 0) throw new AssertionError("remaining messages");
            System.out.println("remaining=" + readyMain + "/" + readyDead);
        }
    }
}
```

```bash
set -eu
mvn -q package dependency:copy-dependencies
docker run -d --name rabbit-lab --hostname rabbit-lab \
  -p 127.0.0.1:5673:5672 \
  -e RABBITMQ_DEFAULT_USER=lab -e RABBITMQ_DEFAULT_PASS=local-test-only \
  -e 'RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS=+S 2:2' rabbitmq:3.7.8 > /dev/null
trap 'docker rm -fv rabbit-lab > /dev/null 2>&1' EXIT
for i in $(seq 1 40); do
  if docker exec rabbit-lab rabbitmqctl status > /dev/null 2>&1; then break; fi
  test "$(docker inspect -f '{{.State.Running}}' rabbit-lab)" = true
  sleep 0.5
done
docker exec rabbit-lab rabbitmqctl status > /dev/null
java -cp 'target/classes:target/dependency/*' RabbitProbe
```

本地测试环境预期输出，服务实验尚未运行，不把这组结果作为实测值：

```text
returned=312 confirmed=true
redelivered=true
dead=event-1
remaining=0/0
```

实验采用同步拉取，适合验证协议语义，不是高吞吐消费方式。发布确认不证明消息已从另一条连接可见，死信转发也可能异步进行，所以拉取等待设置明确次数与上限。出现空结果时程序抛断言，不用无限等待掩盖拓扑错误。

## 消费事务、死信与重试边界

手动 ACK 应放在业务事务成功之后。去重记录和业务更新最好位于同一个数据库事务，以唯一业务键阻止重复执行。只在内存里记消息标识，消费者重启后会失去历史；先写去重标记再单独做业务，也可能留下“标记完成但业务失败”的状态。

`basicNack` 或 `basicReject` 的 requeue 选项决定是否回到原队列。立即重入队会让永久失败消息反复占用消费者，必须限制次数并退避。redelivered 只是提示曾经投递，不能当成精确重试次数；业务侧应保留明确的尝试记录。

死信常见于拒绝且不重入队、TTL 到期和队列长度淘汰。死信交换机也必须存在并能路由，经典队列的死信转发不能视为另一段无条件可靠交付。目标不可用或路由错误时仍需告警和补偿，死信队列不提供无条件的持久与投递保证。

每条消息的 TTL 在队列头部处理过期时，长延迟消息可能挡住后面的短延迟消息。固定延迟可以拆成不同队列，精确调度则需要独立机制。死信重放应重新校验业务状态，保留原消息标识和失败原因，避免把已经成功的操作再执行一次。

## 积压、资源告警与拓扑回滚

观察 `messages_ready`、`messages_unacknowledged` 和消费者数量，可区分没有消费与已经投递但处理不完。未确认量高时先检查数据库、远程调用和 ACK 路径；预取数量限制消费者的未确认窗口，不能直接增加下游处理能力。

Connection 可长连接复用，Channel 不适合多个线程并发发布。帧交错、确认序号与 ACK 归属会增加排查难度，线程应持有明确的通道。磁盘和内存告警可能阻塞发布连接，消费者仍能继续处理，客户端超时和未确认上限要避免无限积压。

消息体过大同时占用生产者、Broker 和消费者内存。大文件更适合传受控位置与校验信息，但对象存储保留期要覆盖重放窗口。回滚队列或交换机配置前先停止新发布、排空或迁移积压，再切换绑定；直接删除队列会删除消息，恢复拓扑不能恢复已经丢失的内容。

数据库业务提交与消息发布之间也有缺口。可靠发布可以把待发送记录与业务更新写入同一个本地事务，再由工作进程发布并等待确认。确认后更新发送状态仍有崩溃窗口，所以消费者幂等不能省掉，待发送表还需要失败重试和过期告警。

消费 ACK 的 multiple 为真时，会确认该通道上不大于给定 tag 的多条投递。并行处理若按完成顺序直接批量确认，可能提前确认尚未完成的消息。安全做法是单条确认，或跟踪连续完成水位后再推进，不能只看最大完成编号。

拉取示例没有验证消费者预取窗口。预取主要约束订阅消费者的未确认投递，不能拿同步拉取结果推导订阅下的吞吐和内存。调整预取前应检查单条业务时间、消息大小及下游并发上限，再逐步验证积压变化。

自动 ACK 让 Broker 在投递时就不再等待业务结果，消费者收到后崩溃可能失去处理机会。手动 ACK 下的连接中断又会带来重投。本例只测试显式重入队，没有测试断网恢复，发布与消费的连接恢复策略需要另做故障验证。

## 参考文档

- [RabbitMQ — Reliability Guide](https://www.rabbitmq.com/docs/reliability)
- [RabbitMQ — Consumer Acknowledgements and Publisher Confirms](https://www.rabbitmq.com/docs/confirms)
- [RabbitMQ — Dead Letter Exchanges](https://www.rabbitmq.com/docs/dlx)
- [RabbitMQ — Exchanges](https://www.rabbitmq.com/docs/exchanges)
- [RabbitMQ Delayed Retry Approaches (That Work)](https://jack-vanlightly.com/blog/2017/3/24/rabbitmq-delayed-retry-approaches-that-work)
