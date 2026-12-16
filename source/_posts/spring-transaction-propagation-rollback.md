---
title: "深入 Spring 事务：传播行为与回滚规则"
date: 2022-01-07 20:23:00
description: "从一次异常被吞导致事务未回滚的问题切入，逐项拆解 Spring 七种事务传播行为、默认回滚规则和嵌套事务的保存点机制，给出业务场景下的代码示例与常见边界。"
categories:
  - 后端开发
tags:
  - Spring
  - 事务
cover: /img/covers/spring-transaction-propagation-rollback.svg
---

一次充值回调联调中，订单表已经更新成功，积分流水表却少了一条记录，接口返回的仍是成功。日志里能看到积分插入抛了异常，但被方法内部的 `catch` 捕获后只打印了日志；外层方法没有异常抛出，于是 `@Transactional` 按正常路径提交了事务。我一开始以为事务失效，后来才确认代理没有问题，是回滚规则没理解透，异常边界设计错了。

<!-- more -->

## 事务是怎么被代理包起来的

Spring 声明式事务建立在 AOP 代理之上。容器启动时，`@Transactional` 标注的 Bean 会被包装成代理对象，调用方拿到的是代理，真正的方法执行前由 `TransactionInterceptor` 拦截：它读取方法和类上合并后的 `TransactionDefinition`（传播行为、隔离级别、超时、只读标记），向 `PlatformTransactionManager` 申请事务，方法返回或抛出异常后再决定提交或回滚。常见配置下底层是 `DataSourceTransactionManager`，它从数据源取一个连接，关闭 autoCommit 后再绑定到当前线程。

理解这个链路能解释三个高频现象。第一，同类内部方法调用 `this.createOrder()` 不经过代理，事务注解等于没写，需要拆到另一个 Bean 或注入自身代理。第二，`private` 方法、`final` 方法上的注解不会被代理拦截。第三，事务边界只在进入和离开代理方法时生效，方法内部 catch 住异常，代理根本不知道出错过，自然提交。Spring 的源码头是 `AbstractPlatformTransactionManager#getTransaction`，它会检查当前线程是否已存在事务，再根据传播行为决定加入、挂起还是新建，这正是七种传播行为的落点。

## 七种传播行为分别意味着什么

| 传播行为 | 已有事务时 | 没有事务时 | 典型用途 |
| --- | --- | --- | --- |
| REQUIRED | 加入当前事务 | 新建事务 | 默认值，绝大多数业务方法 |
| REQUIRES_NEW | 挂起外层，新建独立事务 | 新建事务 | 审计日志、失败也不影响主流程的写操作 |
| NESTED | 在外层事务中建保存点 | 新建事务 | 部分失败时只回滚到保存点 |
| SUPPORTS | 加入当前事务 | 以非事务方式执行 | 查询方法，有事务就参与 |
| NOT_SUPPORTED | 挂起外层，非事务执行 | 非事务执行 | 耗时的非事务操作 |
| MANDATORY | 加入当前事务 | 抛异常 | 强制要求调用方已开启事务 |
| NEVER | 抛异常 | 非事务执行 | 明确禁止事务上下文 |

最常被误解的是 REQUIRES_NEW 和 NESTED。REQUIRES_NEW 会从连接池再拿一条连接，外层的锁和未提交数据在另一个事务里看不到；如果外层本身持有一条连接，内层又要求一条，高并发下连接池很容易被占满，出现“请求全在等连接”的死锁式现象。NESTED 共用同一条连接，通过 JDBC 保存点实现，内层抛异常时回滚到保存点、外层可以选择继续提交，但它要求事务管理器支持嵌套事务：`DataSourceTransactionManager` 可以，基于 JTA 的分布式事务管理器就不支持，遇到时会直接报错或退化成 REQUIRED，接入前要确认。

## 回滚规则：默认只认两类异常

`@Transactional` 默认只在抛出 `RuntimeException` 及其子类或 `Error` 时回滚，受检异常（比如 `IOException`、自定义的 `BusinessException extends Exception`）默认不会回滚，除非显式写 `rollbackFor = Exception.class`。反过来 `noRollbackFor` 可以排除某些异常，比如业务上期望“扣库存不足”也提交一条失败记录。方法内部 `try/catch` 是最常见的坑：catch 之后既不重新抛出也不调用 `setRollbackOnly`，事务就会正常提交。

还有一个更隐蔽的组合：外层 `REQUIRED` 调用内层 `REQUIRED`，内层因为异常被自己所在拦截器标记为回滚，异常被外层 catch 住后外层想提交，Spring 在提交阶段会检测到事务实际已被标记回滚，抛出 `UnexpectedRollbackException`。错误日志里看到的不是原始业务异常，而是这个包装异常，排查时要往上翻日志。要避免这种情况，要么外层不要吞异常，要么内层使用 `REQUIRES_NEW` 隔离失败。

## 业务代码怎么写更稳

用 `REQUIRES_NEW` 隔离非核心写入时，记住它需要走代理。下面把审计逻辑放到独立的 Bean 里：

```java
@Service
public class RefundService {
    private final RefundMapper refundMapper;
    private final AuditService auditService;

    @Transactional(rollbackFor = Exception.class)
    public void refund(Long orderId, BigDecimal amount) {
        refundMapper.insert(orderId, amount);
        try {
            auditService.record(orderId, "REFUND", amount);
        } catch (Exception e) {
            // 审计失败不回滚退款；内层 REQUIRES_NEW 已自行回滚
            log.warn("写审计失败, orderId={}", orderId, e);
        }
    }
}

@Service
public class AuditService {
    @Transactional(propagation = Propagation.REQUIRES_NEW,
                   rollbackFor = Exception.class)
    public void record(Long orderId, String action, BigDecimal amount) {
        // 独立连接、独立事务
        auditMapper.insert(orderId, action, amount);
    }
}
```

如果只想给方法中的一段代码加事务，或者需要在事务里明确控制回滚点，用 `TransactionTemplate` 比在同类方法上堆注解更清晰：

```java
transactionTemplate.executeWithoutResult(status -> {
    orderMapper.markPaid(orderId);
    try {
        pointClient.addPoints(orderId); // 远程调用尽量放在事务外
    } catch (RemoteException e) {
        status.setRollbackOnly();
        throw new IllegalStateException("积分服务调用失败", e);
    }
});
```

## 几个容易忽略的边界

`readOnly = true` 只是给事务管理器和 ORM 的提示，Hibernate 会跳过脏检查、部分 JDBC 驱动会设置连接只读，但它不是写保护，不能拿来防误更新。`timeout` 的单位是秒，超时标记位在方法执行期间不一定立刻中断 SQL，别把它当硬实时保证。事务绑定在 `ThreadLocal` 上，异步线程、线程池里的新任务不会继承当前事务，`@Async` 方法里的数据库操作是另一个事务。最后，事务里不要包远程 RPC 或长耗时计算，锁和连接都会被拖长；把通知、发消息这类动作移到 `TransactionSynchronization#afterCommit` 或事务外，能避开“事务回滚了消息却已发出”的不一致。事务注解只是声明边界，真正决定数据是否正确的是边界内有没有抛异常、边界外有没有副作用，这一点比背熟七种传播行为更重要。
