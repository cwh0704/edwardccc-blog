---
title: "分布式事务：2PC、TCC 与最终一致性"
date: 2019-09-08 20:53:00
description: "对比两阶段提交、TCC、可靠消息与 Saga 的实现方式和代价，结合下单扣库存场景说明幂等、空回滚、悬挂与对账补偿的边界。"
categories:
  - 架构与分布式
tags:
  - 分布式事务
  - 微服务
cover: /img/covers/distributed-transactions-2pc-tcc.svg
---

单体应用拆成订单、库存、积分几个服务后，一次下单要写三个库。本地事务的 `@Transactional` 管不到另一个服务的数据库，“订单创建成功、库存没扣”和“库存扣了、积分没加”这类不一致就可能出现。可选方案从强一致的 XA 到最终一致的可靠消息、Saga 有好几类，差别不在名字，而在阻塞代价、业务侵入性、隔离性和失败处理方式。

<!-- more -->

## 2PC 与 XA：强一致但要接受阻塞

两阶段提交把提交拆成两步：协调者先让所有参与者在 Prepare 阶段锁定资源、写事务日志并回复“准备好了”；协调者收集齐后发 Commit，否则发 Rollback。XA 规范把这套流程暴露给应用服务器和数据库，MySQL 的 InnoDB 从 5.0 起支持 XA 事务，SQL 层面能看到 `XA START`、`XA END`、`XA PREPARE`、`XA COMMIT`、`XA ROLLBACK` 几条语句；在 Spring 里通常用 `JtaTransactionManager` 配合 Atomikos、Narayana 这类事务管理器，由它们充当协调者。

代价集中在 Prepare 之后到 Commit 之前的窗口：参与者一直持有行锁和数据库连接，协调者响应慢或网络抖动都会拉长锁的持有时间，后续改同一行的请求只能排队；协调者宕机时，参与者会停在 PREPARED 状态等待恢复，数据库重启后这些事务依然存在，可以用 `XA RECOVER` 查出来，再由人工或恢复流程决定提交还是回滚。还有部分参与者收到提交、部分收到回滚的启发式结果，这类情况通常需要业务侧对账兜底。2PC 解决的是原子提交问题，不解决高可用和性能问题，适合并发不高、必须原子提交的后台事务或账务批处理，不适合直接架在高并发下单链路上。

三段式提交（3PC）增加了预提交阶段以缓解阻塞，但它依赖网络可靠和时钟同步，真实分区场景下仍可能不一致，工程上很少使用，更多停留在协议讨论里。

## TCC：把两阶段提交搬到业务层

TCC（Try-Confirm-Cancel）是业务层的两阶段提交：Try 阶段只预留资源而不真正扣库存，例如在库存表上增加 `frozen_stock` 字段，把可用库存转入冻结库存；Confirm 阶段扣减冻结库存完成实扣；Cancel 阶段把冻结数量还回去。三个方法都由业务代码实现，每个服务只用保证自己的本地事务。

以库存扣减为例，Try 阶段的关键是条件更新，让“可用库存足够”的判断和冻结在一条 SQL 里完成，并发请求不会超卖：

```sql
-- Try：只有 可用库存 = stock - frozen_stock 足够时才冻结
UPDATE stock
SET frozen_stock = frozen_stock + #{count}
WHERE sku_id = #{skuId}
  AND stock - frozen_stock >= #{count};
```

工程上可以用 Seata 这类框架管理全局事务和分支重试，它的 TCC 模式用注解描述三个阶段：

```java
import io.seata.rm.tcc.api.BusinessActionContext;
import io.seata.rm.tcc.api.BusinessActionContextParameter;
import io.seata.rm.tcc.api.LocalTCC;
import io.seata.rm.tcc.api.TwoPhaseBusinessAction;

@LocalTCC
public interface InventoryTccAction {

    @TwoPhaseBusinessAction(name = "deductInventory", commitMethod = "confirm", rollbackMethod = "cancel")
    boolean tryDeduct(BusinessActionContext ctx,
                      @BusinessActionContextParameter(paramName = "orderNo") String orderNo,
                      @BusinessActionContextParameter(paramName = "skuId") long skuId,
                      @BusinessActionContextParameter(paramName = "count") int count);

    boolean confirm(BusinessActionContext ctx);

    boolean cancel(BusinessActionContext ctx);
}
```

`@BusinessActionContextParameter` 标注的参数会被放进 `BusinessActionContext`，Confirm 和 Cancel 通过 `ctx.getActionContext("skuId")` 取回；全局事务入口用 `@GlobalTransactional` 开启。和 XA 相比，TCC 不会让数据库长时间锁住行，Confirm 和 Cancel 都是本地短事务，吞吐好很多；代价是业务侵入最强，每个参与方都要改表、写三个接口，并处理三个经典问题：

- **幂等**：Confirm 或 Cancel 可能因重试被调用多次，需要用事务控制表或状态字段判断是否已执行；返回 `false` 时框架会继续重试，所以确认失败也要允许重试。
- **空回滚**：Try 还没执行（或执行失败），Cancel 先到了。Cancel 发现没有对应的 Try 记录时不能报错，应记录一条“已空回滚”状态后直接返回成功。
- **悬挂**：空回滚执行完后，延迟的 Try 请求又到了；如果放行就会冻结资源却没人解冻。Try 执行前要查事务记录，发现已经存在“回滚完成”标记就拒绝执行。

隔离性也是 TCC 要自己回答的问题：Try 已经把库存冻在 `frozen_stock` 里，其他请求看到的是扣掉冻结后的可用库存，这靠查询条件和条件更新保证；如果业务查询直接读 `stock`，就会把已被预留的库存当成可用。TCC 适合核心链路短、资源可预留、能接受改造成本的场景，比如库存、余额、优惠券。

## 可靠消息与本地消息表：最常用的最终一致

多数业务只需要“最后对得上”，能接受短暂不一致。可靠消息是性价比最高的方式：把业务操作和待发消息放进同一个本地事务，事务提交后再投递到 MQ，下游消费时做幂等。

以支付成功后通知积分为例，在业务库里建一张本地消息表：

```sql
CREATE TABLE local_message (
  id            BIGINT PRIMARY KEY AUTO_INCREMENT,
  message_key   VARCHAR(64) NOT NULL COMMENT '业务唯一键，用于幂等',
  topic         VARCHAR(64) NOT NULL,
  payload       TEXT NOT NULL,
  status        TINYINT NOT NULL DEFAULT 0 COMMENT '0-待发送 1-已发送 2-发送失败',
  retry_count   INT NOT NULL DEFAULT 0,
  next_retry_at DATETIME NOT NULL,
  created_at    DATETIME NOT NULL,
  UNIQUE KEY uk_message_key (message_key),
  KEY idx_status_next (status, next_retry_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

业务事务里同时更新订单状态和插入 `local_message`，两者一起成功或一起回滚。发送时机要注意：不能在事务提交前发消息，否则事务回滚了消息已经出去；可以在 Spring 里注册 `TransactionSynchronization#afterCommit` 回调，提交后立即尝试发送一次。发送失败就依赖后台任务扫描 `status = 0 AND next_retry_at <= NOW()` 的记录补发，多实例扫描时 MySQL 8 可以用 `SELECT ... FOR UPDATE SKIP LOCKED` 抢占，5.7 下则按主键分批更新状态抢占；重试间隔按指数退避，超过次数上限转人工告警。下游消费端用 `message_key` 做唯一约束或状态判断，重复消息直接返回成功，这就是“至少一次投递 + 消费幂等 = 效果上的恰好一次”。

有些 MQ 提供事务消息，先发半消息、本地事务成功后再确认提交，broker 会回查本地状态；本质上也是这个思路，少维护一张消息表，但把状态查询接口和 MQ 语义绑在了一起。

这个方案的边界也要说清楚：消息表所在库和下游业务库接受短暂不一致；定时补偿带来秒级到分钟级延迟；业务事务里写消息表失败会让整个业务回滚；消息表本身会膨胀，需要定期归档已发送记录。好处是把不确定性收敛到一个可查询、可重试、可人工介入的地方。

## Saga 与选型对比

Saga 适合流程长、参与方多的业务，例如旅行预订里的机票、酒店、租车。每个步骤配一个补偿操作，正向依次执行，某一步失败就反向执行已成功步骤的补偿。它没有全局锁，可用性高，侵入性低于 TCC（业务只需提供反向操作），但没有隔离性，中间状态对其他事务可见，需要用“语义锁”或状态标记防止脏读。补偿是业务意义上的撤销，比如退款、释放额度，不是数据库回滚，必须设计成可重复执行且最终能成功。编排方式上，集中式编排器更容易看清流程和超时，事件驱动的协作式实现耦合更低但链路更难追踪。

把几种方案放在一起看：

| 方案 | 一致性 | 隔离性 | 性能 | 业务侵入 | 典型场景 |
| --- | --- | --- | --- | --- | --- |
| 2PC/XA | 强一致 | 有锁隔离 | 较低 | 低 | 低并发、必须原子提交的后台事务 |
| TCC | 最终一致 | 靠资源预留 | 高 | 高 | 库存、余额等核心资源 |
| 可靠消息 | 最终一致 | 无 | 高 | 中 | 异步通知、积分、物流等下游动作 |
| Saga | 最终一致 | 无（需补偿） | 高 | 中 | 长流程、多步骤编排 |

## 落地时的几个判断

能不做分布式事务就不要做。把必须原子的操作放回同一个库、合并不合理的服务边界，比引入任何事务框架都可靠。所有方案的前提都是幂等，重试在分布式系统里是常态，接口没有幂等设计，任何补偿都会被重复请求打乱。补偿只适用于可逆操作，扣款、发券要预留退款或回收路径，不可逆步骤尽量放到流程最后。

上线前还要准备两样东西：状态可查和对账兜底。每个分布式事务都要能回答“这笔单卡在哪一步、重试了几次、下一步该自动补偿还是人工处理”，事务状态表、消息发送失败数、补偿次数都应该进监控；再配一个定时对账任务，扫描长时间停在中间态的数据，例如“支付成功但积分超过半小时未到账”，告警或自动补推。选协议看一致性窗口和并发，跑起来稳不稳看的是这些兜底。

## 参考文档

- [ShardingSphere 4.0.0 文档 — XA](https://shardingsphere.apache.org/document/4.0.0/en/features/transaction/concept/xa/)
- [Azure Architecture Center — Compensating Transaction Pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/compensating-transaction)
- [Apache Seata Blog — Comprehensive Explanation of Distributed Transaction Seata and Its Three Modes](https://seata.apache.org/blog/seata-at-tcc-saga/)
- [Debezium Blog — Reliable Microservices Data Exchange With the Outbox Pattern](https://debezium.io/blog/2019/02/19/reliable-microservices-data-exchange-with-the-outbox-pattern/)
- [microservices.io — Pattern: Saga](https://microservices.io/patterns/data/saga.html)
