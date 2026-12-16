---
title: "DDD 入门：限界上下文与聚合"
date: 2022-11-06 14:18:00
description: "从领域语言和限界上下文划边界讲起，说明聚合根如何守住一致性、领域事件与事务发件箱如何落地，并给出避免把 DDD 做过头的判断标准。"
categories:
  - 架构与分布式
tags:
  - DDD
  - 架构
cover: /img/covers/ddd-bounded-context-aggregate.svg
---

不少团队引入 DDD 的起点是一个庞大的 `OrderService`：下单、改价、发货、退款、对账都从一个类进出，加需求时最怕的不是写新代码，而是不知道改完会牵连哪条老分支。于是开始建一堆 `xxxEntity`、`xxxRepository` 接口和 `xxxFactory`，领域层反而空得能跑马，复杂度还更高。DDD 真正难也最值钱的部分并不在这些模式里，而在先把业务语言和边界划清楚；模式只是边界确定之后的产物。

<!-- more -->

## 先划边界：领域语言与限界上下文

同一个词在不同业务语境里含义完全不同。“商品”在商品目录上下文里是标题、类目、上下架状态；在库存上下文里是 SKU 与可用数量；在交易上下文里则是下单时冻结的名称和价格快照。如果在代码里硬用一个 `Product` 类满足所有场景，最后一定会长满可空字段和按场景分支的 `if`。限界上下文（Bounded Context）就是明确约定：一套领域模型在哪条边界内有效，边界内使用统一的领域语言，边界外通过翻译层转换。

上下文之间不是老死不相往来，而是要明确上下游关系和集成方式。关系紧密且能协同演化时，可以共享一小块模型作为共享内核；上游不打算为下游定制模型时，下游要么跟随上游模型（Conformist），要么建防腐层（Anti-Corruption Layer）把外部模型翻译成自己的语言；上游服务多个下游时，常用开放主机服务加发布语言提供稳定契约。防腐层适合放在外部系统模型混乱且经常变化的地方，内部上下文之间不必处处再套一层映射。

落地上不必一个上下文拆一个微服务。模块化单体里用清晰的包边界和门面隔离，通常比急着拆服务更划算，边界还没想清楚时调整成本也低得多。等团队、部署和扩容真的需要独立时再拆，先画上下文映射图，再决定代码模块和团队边界。

## 聚合与聚合根：一致性边界

聚合（Aggregate）是一组需要一起保持不变量的实体和值对象，聚合根是外部访问的唯一入口。划分聚合的关键不是“怎么对应数据库表”，而是“哪些修改必须在一个事务里同时成立”。比如订单聚合根持有订单项、金额和状态，“已支付的订单不能直接取消”这条规则由聚合根的方法保证，外部只能通过它改状态，不能直接改字段。

跨聚合只保存对方的 ID，不持有对象引用；支付、库存扣减各自是独立聚合，通过领域事件保持最终一致。常见错误有两种：把所有相关对象塞进一个大聚合，任何修改都锁住一大片数据，并发一高就互相等待；或者一张表一个聚合，导致跨表不变量没有地方安放。判断边界可以问三个问题：这些修改必须原子吗？不原子会造成什么业务错误？同一个聚合被并发修改的频率高不高？把聚合设计得小一些，守住边界内不变量，跨边界用最终一致，通常比事后拆分容易得多。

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

聚合根的方法表达业务动作，状态变更和事件收集都在内部完成，应用服务只负责加载、调用、保存和发布事件，规则不会散落在多个 service 里。持久化时给聚合加一个乐观锁版本号是常见做法，可以避免两个并发请求都基于旧状态修改。值对象同样只在该封装校验规则时才有意义，`Money`、手机号这类有格式和不变量约束的适合做成值对象，把每个 `String` 都包一层只会制造噪音。

## 领域事件与一致性落地

领域事件是边界内已经发生的事实，命名用过去式，比如 `OrderPaid`、`InventoryReserved`。在聚合内收集事件，在应用服务完成持久化后发布。如果领域事件要跨上下文传输，通常会再转换成契约更稳定的集成事件：带上事件 ID、类型、版本、发生时间和必要的业务字段，不要把内部实体对象直接序列化发出去，否则对方会被迫耦合你的模型。

直接“写完库再发 MQ”会遇到双写问题：数据库提交成功、消息发送失败，或者反过来。常见解法是事务发件箱：业务表和事件表在同一个本地事务里写入，再由后台轮询或 binlog 采集投递到消息队列，消费端按事件 ID 做幂等。轮询实现可以用 `SELECT ... FOR UPDATE SKIP LOCKED` 避免多个投递实例抢同一条记录，并记录重试次数和下一次重试时间；binlog 采集则少了轮询延迟，但依赖数据库日志格式和链路运维。

```sql
CREATE TABLE outbox_event (
  id            BIGINT PRIMARY KEY AUTO_INCREMENT,
  event_id      VARCHAR(64)  NOT NULL,
  aggregate_id  VARCHAR(64)  NOT NULL,
  event_type    VARCHAR(64)  NOT NULL,
  payload       JSON         NOT NULL,
  status        VARCHAR(16)  NOT NULL DEFAULT 'NEW',
  created_at    DATETIME(3)  NOT NULL,
  published_at  DATETIME(3)  NULL,
  UNIQUE KEY uk_event_id (event_id),
  KEY idx_status_created (status, created_at)
) ENGINE=InnoDB;
```

事务发件箱解决的是本地事务与消息投递的一致性，不保证下游业务成功。最终一致意味着业务上必须接受中间状态：支付成功后订单可能短暂显示“支付确认中”，库存扣减失败要靠重试和定时对账兜底。事件消费者按状态机做防护，重复消息不能重复扣款；跨聚合流程如果要回滚，尽量用取消或补偿事件（Saga），而不是幻想分布式事务。发件箱表会持续增长，投递成功的历史记录要定期归档或清理，不要让它变成新的性能瓶颈。

## 怎样避免把 DDD 做成过度设计

- 没有复杂领域就不要硬上。以增删改查为主、规则简单的管理后台，事务脚本加贫血模型完全够用，清晰比“正宗”重要。
- 不要先造接口再找实现。Repository 只在聚合持久化复杂到需要隔离存储细节时再引入，别每张表配一个仓储和一个 DTO 转换器。
- 不要默认上 CQRS 和事件溯源。没有审计回放、读写分离或高并发写入的刚需时，它们的成本远大于收益。
- 值对象要服务于不变量。Java 17 的 `record` 很适合表达简单值对象，但没有校验和规则的类型没必要硬包。
- 协作建模先于代码结构。用事件风暴之类的活动把业务流程、角色和关键事件过一遍，产出应该是术语表和上下文边界，而不是贴满墙的便签照片。
- 不要为了分层而分层。Controller、Service、Manager、DAO 一层层透传并不等于 DDD；如果领域层只是把参数转给下一层，不如合并掉。

## 落地顺序与判断标准

判断一个项目值不值得上 DDD，可以先看三个问题：业务里有没有复杂且必须原子维护的不变量？同一个概念在不同场景下是不是含义不同？领域专家愿不愿意一起把规则讲清楚？如果答案都是否，事务脚本通常就够了。

决定做的话，顺序和写代码反过来：先做事件风暴或领域访谈，产出术语表、上下文映射和关键业务流程；再挑最核心的聚合写代码，用不变量驱动方法；然后补领域事件和事务发件箱；最后才按需要引入 CQRS、事件溯源或拆分服务。守住“一次事务只改一个聚合”的底线，比类名后缀是不是 Entity 重要得多。如果团队连一份认可的业务术语表都还没有，先别急着建 `DomainEventBus`。

## 参考文档

- [Martin Fowler — BoundedContext](https://martinfowler.com/bliki/BoundedContext.html)
- [Martin Fowler — DDD_Aggregate](https://martinfowler.com/bliki/DDD_Aggregate.html)
- [Microsoft Learn — Use Tactical DDD to Design Microservices](https://learn.microsoft.com/en-us/azure/architecture/microservices/model/tactical-domain-driven-design)
- [microservices.io — Pattern: Transactional Outbox](https://microservices.io/patterns/data/transactional-outbox.html)
- [Microsoft Learn — Domain Events: Design and Implementation](https://learn.microsoft.com/en-us/dotnet/architecture/microservices/microservice-ddd-cqrs-patterns/domain-events-design-implementation)
