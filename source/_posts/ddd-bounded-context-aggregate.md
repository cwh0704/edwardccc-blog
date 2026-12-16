---
title: "DDD 入门：限界上下文与聚合"
date: 2022-11-06 14:18:00
description: "从一次把 DDD 写成接口堆砌的改造说起，讲清领域语言、限界上下文、聚合根与领域事件的分工，给出一致性落地方式，并总结哪些场景适合 DDD、哪些只是过度设计。"
categories:
  - 架构与分布式
tags:
  - DDD
  - 架构
cover: /img/covers/ddd-bounded-context-aggregate.svg
---

之前参与过一个单体后台的改造，代码里有一个 `OrderService`，几千行，下单、改价、发货、退款、对账都从里面进出。每次加需求，最怕的不是写新代码，而是不知道改完会碰到哪条老分支。后来有人提议引入 DDD，结果第一步就变成建一堆 `xxxEntity`、`xxxRepository` 接口和 `xxxFactory`，领域层空得能跑马，复杂度反而更高。那次之后我意识到，DDD 真正难也最值钱的部分不在这些模式，而在先把语言和边界说清楚。

<!-- more -->

## 先划边界：领域语言与限界上下文

同一个词在不同业务语境里含义完全不同。“商品”在商品目录上下文里是标题、类目、上下架状态；在库存上下文里是 SKU 与可用数量；在交易上下文里则是下单时冻结的名称和价格快照。如果在代码里硬用一个 `Product` 类满足所有场景，最后一定会长满可空字段和按场景分支的 `if`。限界上下文（Bounded Context）就是明确约定：一套领域模型在哪条边界内有效，边界内使用统一的领域语言，边界外通过翻译层转换。

上下文之间不是老死不相往来，而是要明确关系：谁是上游、谁是下游，谁提供模型、谁做适配，哪些概念可以共享内核。落地上不必一个上下文拆一个微服务。模块化单体里用清晰的包边界和门面隔离，通常比急着拆服务更划算，也更容易在边界没想清楚时调整。等团队、部署和扩容真的需要独立时再拆，成本低得多。

## 聚合与聚合根：一致性边界

聚合（Aggregate）是一组需要一起保持不变量的实体和值对象，聚合根是外部访问的唯一入口。划分聚合的关键不是“怎么对应数据库表”，而是“哪些修改必须在一个事务里同时成立”。比如订单聚合根持有订单项、金额和状态，“已支付的订单不能直接取消”这条规则由聚合根的方法保证，外部只能通过它改状态，不能直接改字段。

跨聚合只保存对方的 ID，不持有对象引用；支付、库存扣减各自是独立聚合，通过领域事件保持最终一致。常见错误有两种：把所有相关对象塞进一个大聚合，任何修改都锁住一大片数据，并发一高就互相等待；或者一张表一个聚合，导致跨表不变量没有地方安放。判断边界可以问三个问题：这些修改必须原子吗？不原子会造成什么业务错误？同一个聚合被并发修改的频率高不高？

```java
public class Order {
    private final OrderId id;
    private OrderStatus status;
    private final List<OrderItem> items = new ArrayList<>();
    private final List<DomainEvent> events = new ArrayList<>();

    public void pay(PaymentId paymentId, Money paid) {
        if (status != OrderStatus.PENDING_PAYMENT) {
            throw new IllegalStateException("当前状态不允许支付: " + status);
        }
        if (!total().equals(paid)) {
            throw new IllegalArgumentException("支付金额与订单金额不一致");
        }
        this.status = OrderStatus.PAID;
        this.events.add(new OrderPaid(id, paymentId, paid, Instant.now()));
    }

    public List<DomainEvent> pullEvents() {
        List<DomainEvent> result = List.copyOf(events);
        events.clear();
        return result;
    }

    // 构造器、total() 等省略
}
```

聚合根的方法表达业务动作，状态变更和事件收集都在内部完成，应用服务只负责加载、调用、保存和发布事件。这样规则不会散落在多个 service 里。

## 领域事件与一致性落地

领域事件是边界内已经发生的事实，命名用过去式，比如 `OrderPaid`、`InventoryReserved`。在聚合内收集事件，在应用服务完成持久化后发布。直接“写完库再发 MQ”会遇到双写问题：数据库提交成功、消息发送失败，或者反过来。常见解法是事务发件箱：业务表和事件表在同一个本地事务里写入，再由后台轮询或 binlog 采集投递到消息队列，消费端做幂等。

```sql
CREATE TABLE outbox_event (
  id            BIGINT PRIMARY KEY AUTO_INCREMENT,
  aggregate_id  VARCHAR(64)  NOT NULL,
  event_type    VARCHAR(64)  NOT NULL,
  payload       JSON         NOT NULL,
  status        VARCHAR(16)  NOT NULL DEFAULT 'NEW',
  created_at    DATETIME(3)  NOT NULL,
  published_at  DATETIME(3)  NULL,
  KEY idx_status_created (status, created_at)
) ENGINE=InnoDB;
```

最终一致意味着业务上必须接受中间状态：支付成功后订单可能短暂显示“支付确认中”，库存扣减失败要靠重试和定时对账兜底。事件消费者按状态机做防护，重复消息不能重复扣款；跨聚合流程如果要回滚，尽量用取消或补偿事件，而不是幻想分布式事务。

## 怎样避免把 DDD 做成过度设计

- 没有复杂领域就不要硬上。以增删改查为主、规则简单的管理后台，事务脚本加贫血模型完全够用，清晰比“正宗”重要。
- 不要先造接口再找实现。Repository 只在聚合持久化复杂到需要隔离存储细节时再引入，别每张表配一个仓储和一个 DTO 转换器。
- 不要默认上 CQRS 和事件溯源。没有审计回放、读写分离或高并发写入的刚需时，它们的成本远大于收益。
- 值对象要服务于不变量。Money、手机号这类有校验和格式化规则的值对象值得封装，但把每个 String 都包一层只是噪音。
- 协作建模先于代码结构。用事件风暴之类的活动把业务流程、角色和关键事件过一遍，产出应该是术语表和上下文边界，而不是贴满墙的便签照片。
- 防腐层只放在外部系统模型明显混乱且经常变化的地方，内部上下文之间不必处处再造一套映射。

## 小结

DDD 的收益来自把变化关进边界里，而不是类和接口的数量。先对齐语言和边界，再守住“一次事务只改一个聚合”的底线，最后才考虑事件、CQRS 这些战术工具。如果团队连一个清晰的领域术语表都还没写出来，就先别急着建 `DomainEventBus`。
