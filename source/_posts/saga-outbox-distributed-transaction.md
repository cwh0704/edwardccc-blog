---
title: "分布式事务实战：Saga 与 Outbox 模式"
date: 2024-10-07 21:43:00
description: "用 Saga 编排跨服务长事务并设计幂等补偿，用 Outbox 表加 CDC 保证本地事务与消息发送一致，讨论消息重复、顺序与常见失效场景。"
categories:
  - 架构与分布式
tags:
  - 分布式事务
  - 架构
cover: /img/covers/saga-outbox-distributed-transaction.svg
---

下单链路要同时改订单库、扣库存、发起支付，拆成三个服务后，本地事务显然不够用了。XA 需要所有资源管理器配合，长事务持锁代价大；TCC 要求每个服务都实现 Try/Confirm/Cancel，对存量业务改造重。Saga 加 Outbox 的组合更常见：Saga 管跨服务业务流程和补偿，Outbox 管“本地事务提交成功之后事件一定发得出去”。这两个模式经常被分开讲，但实际项目里它们要配合使用，否则 Saga 的每一步都可能因为消息丢失而卡死。

<!-- more -->

## Saga 的两种组织方式

Saga 把一个分布式长事务拆成一串本地事务，每个正向操作都准备一个语义上的反向补偿：订单创建对应订单取消，库存预占对应库存释放，支付扣款对应退款。任一后续步骤失败时，按相反顺序执行已成功步骤的补偿。

组织方式上分编排和协同两类。**协同式**没有中心协调者，每个服务完成本地事务后发布事件，下一个服务订阅事件继续执行；实现简单、耦合低，但流程藏在各服务的事件处理里，链路一长很难看清全貌，出问题定位困难，还容易出现循环依赖。**编排式**由中心协调器显式驱动状态机：记录当前处于哪一步、调用哪个服务、失败后调用哪个补偿，超时重试也集中处理。编排器会多一个需要高可用的组件，但对订单这类步骤多、需要人工介入和查询进度的流程，我更倾向编排式，状态落库后天然可查、可重放。

设计补偿时有几个边界必须想清楚：补偿是业务上的“反向操作”，不是数据库回滚，退款只能退一次、库存释放必须幂等；有些步骤天然不可补偿，比如已经发出的短信或推送，这类动作要放到流程末尾，或者明确标记为不可补偿步骤；Saga 不提供隔离性，中间状态对其他事务可见，所以每个步骤要设计成“预占/待确认”状态，配合查询过滤，避免用户看到半成品订单。另一个容易忽略点是“悬挂”：补偿已经执行完后，迟到的正向请求才到达，必须以幂等键和状态机判断直接拒绝，不能让订单被重新扣一次库存。

```java
public class OrderSagaOrchestrator {
    // 进度落在 saga_state 表，每步完成后按版本号更新，崩溃后从断点恢复
    public SagaResult run(OrderSagaState state) {
        List<OrderSagaStep> steps = List.of(OrderSagaStep.values());
        for (int i = state.completedSteps(); i < steps.size(); i++) {
            OrderSagaStep step = steps.get(i);
            try {
                StepResult result = stepExecutor.execute(step, state);
                if (!result.isSuccess()) {
                    compensate(state, i); // 逆序补偿已完成步骤，并确认当前步骤是否产生副作用
                    return SagaResult.failed(result.reason());
                }
                state.markCompleted(step); // 持久化进度，已完成的步骤不会重复执行
            } catch (RetryableException e) {
                // 超时或网络异常不能直接判失败，先按幂等键查询下游状态再决定重试或补偿
                return SagaResult.retryLater(state, e.getMessage());
            } catch (Exception e) {
                compensate(state, i);
                return SagaResult.failed(e.getMessage());
            }
        }
        return SagaResult.succeeded(state);
    }
}
```

补偿本身也要支持重试，重试多次仍失败就进入人工处理队列，不能无限重试把下游打垮。所有补偿接口都要以业务单号作为幂等键，重复调用返回之前的处理结果。编排器更新状态时要用乐观锁或版本号，防止多个实例同时推进同一个订单；超时要能区分“还没执行”和“执行结果未知”，后者必须查询下游状态或依靠幂等重试，不能直接补偿，否则可能一边退款一边扣款。

## Outbox：本地事务与消息的一致性

只靠 Saga 还有一个致命空洞：某个服务在本地事务里更新了订单状态，接着调用消息队列发事件，如果进程在提交后、发送前挂了，或者发送超时重试，就会出现“库里成功了、下游永远收不到”，Saga 流程永远停在那里。反过来先发消息再提交数据库，则可能发出一条事务实际回滚了的假事件。

Outbox 模式把“发消息”变成数据库操作：在同一本地事务中写业务表并插入一条 outbox 记录，事务提交后由独立的 relay 把 outbox 记录投递到消息队列。关键前提是 outbox 表必须和业务表在同一个数据库、同一个事务范围内；如果拆到另一个库，本地事务就失去意义了。CDC 方案用 Debezium 这类工具订阅 binlog，把插入当作变更事件直接投递，业务代码零侵入，Debezium 自带的 outbox event router 单消息转换在配置好字段映射后，可以按 `aggregate_type`、`event_type` 决定目标 topic 和消息 key。使用 CDC 要确认 MySQL 开启 ROW 格式和 FULL 行镜像的 binlog，并处理首次快照把历史 outbox 记录当新事件发出去的问题，通常会在连接器里排除历史数据或上线前清理旧表。

```sql
CREATE TABLE outbox_event (
  id                BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  event_id          CHAR(36)        NOT NULL,
  aggregate_type    VARCHAR(64)     NOT NULL,
  aggregate_id      VARCHAR(64)     NOT NULL,
  aggregate_version BIGINT UNSIGNED NOT NULL DEFAULT 0,
  event_type        VARCHAR(64)     NOT NULL,
  payload           JSON            NOT NULL,
  created_at        DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uk_event_id (event_id),
  KEY idx_created_id (created_at, id)
) ENGINE=InnoDB;
```

```java
@Transactional(rollbackFor = Exception.class)
public void createOrder(CreateOrderCmd cmd) {
    Order order = orderRepository.insert(cmd.toOrder());
    OutboxEvent event;
    try {
        event = OutboxEvent.of(
            "Order", order.getId(), "OrderCreated",
            objectMapper.writeValueAsString(order.toEvent()));
    } catch (JsonProcessingException e) {
        throw new IllegalStateException("serialize OrderCreated failed", e); // 触发回滚
    }
    outboxMapper.insert(event); // 与业务写入同一事务，一起成功或一起回滚
}
```

序列化失败要转成运行时异常或配置 `rollbackFor`，否则 Spring 默认只对运行时异常回滚，业务写入提交了而 outbox 记录没写进去，等于又造出了 Outbox 本来要避免的不一致。

如果不引入 CDC，也可以定时轮询 outbox 表，用 `FOR UPDATE SKIP LOCKED`（需要 MySQL 8.0+ 或 PostgreSQL）避免多个投递实例抢到同一批记录：

```sql
SELECT id, event_id, aggregate_type, aggregate_id, aggregate_version, payload
FROM outbox_event
WHERE created_at < NOW(3) - INTERVAL 1 SECOND
ORDER BY id
LIMIT 200
FOR UPDATE SKIP LOCKED;
```

轮询投递的难点在发送消息和标记已发送之间有个窗口：如果先删记录再发消息，进程崩溃会丢消息；如果先发再删，崩溃会重发，所以 Outbox 天然是至少一次语义。常见做法是在事务里把记录标记为处理中并写入租约，发送成功后更新状态或删除；租约超时后由其他实例接管重发，避免某条记录被永久卡住。不要在持有数据库行锁期间等待 Kafka 响应太久，可以把批次切成小批并设置合理的超时，防止长事务阻塞业务写入。

## 重复投递、顺序与使用约束

Outbox 保证的是至少一次投递：relay 发完消息还没删记录就崩溃，重启后会再发一遍；CDC 重启或位点回退也会重复。因此每个消费者都必须幂等。常见做法是在消费事务里插入一张去重表，以 `(consumer_group, event_id)` 为主键，插入冲突就直接确认跳过；或者利用业务状态机做条件更新，例如 `UPDATE orders SET status = 'PAID' WHERE id = ? AND status = 'PENDING'`，影响行数为 0 说明已经处理过。去重表写入和业务更新要放在同一个本地事务里，否则仍可能在两步之间崩溃；去重表也要按保留窗口定期清理，不能无限增长。Kafka 的幂等生产者、事务和 `acks=all` 能减少 broker 侧的重复和丢失，但端到端仍然依赖消费端幂等，除非整个处理链路都纳入 Kafka 事务。

顺序方面，Kafka 只保证单分区有序，所以 relay 投递时要用 `aggregate_id` 作为消息 key，保证同一个订单的事件落到同一分区。轮询式 relay 如果多线程并发发送同一聚合的事件，可能打乱顺序，宁可让同一聚合串行，或者由消费端按 `aggregate_version` 丢弃旧事件；同一消费组内如果对单个分区开多线程并行处理，也会破坏顺序，需要按 key 分线程或串行处理。开启幂等生产者时保持 `max.in.flight.requests.per.connection` 不超过 5，避免重试和并发发送打乱同一分区的消息顺序。

使用中容易忽略的几处：outbox 表不能无限增长，需要有归档或清理任务，但清理必须在确认下游已消费之后；CDC 初次快照会产出存量 outbox 记录，上线前要把历史表清掉或隔离；大量 outbox 写入会增大事务体积，payload 不要塞整张实体，只放事件必要字段，大字段可以放对象存储只传引用；监控必须覆盖 outbox 最老未投递记录的年龄和 Saga 卡在某个状态的订单数量，这两项比错误率更早暴露链路断裂。如果相关数据都在同一个数据库里，本地事务比 Saga 可靠得多，没必要为了架构形式额外拆出 Saga 和 Outbox。

## 参考文档

- [Azure Architecture Center — Saga Design Pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/saga)
- [Debezium 2.7 — Outbox Event Router](https://debezium.io/documentation/reference/2.7/transformations/outbox-event-router.html)
- [PostgreSQL 16 — SELECT (Locking Clause)](https://www.postgresql.org/docs/16/sql-select.html#SQL-FOR-UPDATE-SHARE)
- [Debezium Blog — Reliable Microservices Data Exchange With the Outbox Pattern](https://debezium.io/blog/2019/02/19/reliable-microservices-data-exchange-with-the-outbox-pattern/)
- [Microservices.io — Pattern: Saga](https://microservices.io/patterns/data/saga.html)
