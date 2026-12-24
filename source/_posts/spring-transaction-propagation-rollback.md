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

订单表已经更新成功，积分流水却少了一条记录，接口返回的仍是成功：积分插入抛出的异常在方法内部被 `catch` 住只打印了日志，外层方法没有异常抛出，`@Transactional` 便按正常路径提交了事务。这类问题常被误判为“事务失效”，实际是代理边界和回滚规则没有对上。还有一点常被忽略：受检异常默认不会触发回滚；即使内层标记了回滚，外层捕获后试图提交，也会在提交阶段抛出 `UnexpectedRollbackException`。

<!-- more -->

## 事务是怎么被代理包起来的

Spring 声明式事务建立在 AOP 代理之上。容器启动时，`@Transactional` 标注的 Bean 会被包装成代理对象，调用方拿到的是代理，真正的方法执行前由 `TransactionInterceptor` 拦截：它读取方法和类上合并后的 `TransactionDefinition`（传播行为、隔离级别、超时、只读标记），向 `PlatformTransactionManager` 申请事务，方法返回或抛出异常后再决定提交或回滚。常见配置下底层是 `DataSourceTransactionManager`，它从数据源取一个连接，关闭 autoCommit 后通过 `TransactionSynchronizationManager` 绑定到当前线程。

这个链路能解释几个常见现象。同类内部方法调用 `this.createOrder()` 不经过代理，事务注解等于没写，需要拆到另一个 Bean、注入自身代理或改用 `TransactionTemplate`。`private`、`final`、`static` 方法上的注解不会被代理拦截，`final` 类也没法用 CGLIB 代理；JDK 动态代理只认接口方法，CGLIB 通过子类覆盖方法，Spring Boot 2.x 默认 `spring.aop.proxy-target-class=true`，也就是默认走 CGLIB。还有一种更容易忽略：事务边界只在进入和离开代理方法时生效，方法内部把异常吞掉，代理根本不知道出过错，自然提交。

Spring 的入口在 `AbstractPlatformTransactionManager#getTransaction`，它会检查当前线程是否已存在事务，再根据传播行为决定加入、挂起还是新建，七种传播行为都从这里分流。传播行为只决定逻辑事务如何映射到物理事务，异常是否回滚由 `RuleBasedTransactionAttribute` 根据异常类型判断，两者需要分开判断。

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

最常被误解的是 REQUIRES_NEW 和 NESTED。REQUIRES_NEW 会挂起外层事务，再从连接池拿一条新连接；外层的锁和未提交数据在另一个事务里看不到，内层提交后也不会随外层回滚。如果外层本身持有一条连接，内层又要求一条，高并发下连接池很容易被占满，所有请求都在等连接，形成类似死锁的僵局。还要注意，内层如果已经提交，外层后续失败回滚并不会撤销它，审计、日志这类“独立留痕”场景才适合这样做。

NESTED 共用同一条连接，通过 JDBC Savepoint 实现，内层抛异常时只回滚到保存点，外层可以选择继续提交。它要求事务管理器和底层方言同时支持保存点：`DataSourceTransactionManager` 默认 `nestedTransactionAllowed=true`，只要 JDBC 驱动支持 Savepoint 即可；`JtaTransactionManager` 不支持 NESTED，会直接抛出 `NestedTransactionNotSupportedException`，不会退化成 REQUIRED；`JpaTransactionManager` 默认关闭嵌套事务，且 Spring 默认的 `HibernateJpaDialect` 并不支持 JDBC Savepoint，即使手动开启 `setNestedTransactionAllowed(true)`，调用 `NESTED` 仍会抛出 `NestedTransactionNotSupportedException`（除非自定义支持保存点的 `JpaDialect`，而即便如此，JPA 的 `EntityManager` 一级缓存也不会随保存点回滚）。接入前要按实际事务管理器实测确认。

## 回滚规则：默认只认两类异常

`@Transactional` 默认只在抛出 `RuntimeException` 及其子类或 `Error` 时回滚，受检异常（比如 `IOException`、自定义的 `BusinessException extends Exception`）默认不会回滚，除非显式写 `rollbackFor = Exception.class`。反过来 `noRollbackFor` 可以排除某些异常，比如业务上期望“扣库存不足”也提交一条失败记录。`rollbackForClassName` 可以用类名模式匹配，适合无法直接引用异常类的场景。

方法内部 `try/catch` 是最常见的问题：catch 之后既不重新抛出也不标记回滚，事务就会正常提交。确实需要在 catch 里吞掉异常时，可以调用 `TransactionAspectSupport.currentTransactionStatus().setRollbackOnly()` 显式打上回滚标记，而不是依赖异常被吞后代理“猜”结果。

还有一个更隐蔽的组合：外层 `REQUIRED` 调用内层 `REQUIRED`，内层异常穿过自己的事务拦截器时，共享事务已经被标记为 rollback-only；异常被外层 catch 住后外层想提交，Spring 在提交阶段检测到事务实际已不可提交，抛出 `UnexpectedRollbackException`。错误日志里显示的是这个包装异常，原始业务异常在前面几行，排查时要往上翻日志。要避免这种情况，要么外层不要吞异常，要么内层使用 `REQUIRES_NEW` 隔离失败，要么在 catch 中明确调用 `setRollbackOnly` 让回滚发生在预期位置。

## 业务代码怎么写更稳

用 `REQUIRES_NEW` 隔离非核心写入时，它必须经过代理，所以审计逻辑要放到独立的 Bean 里，并通过注入的代理调用：

```java
@Service
public class RefundService {
    private static final Logger log = LoggerFactory.getLogger(RefundService.class);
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

如果只想给方法中的一段代码加事务，或者需要在事务里明确控制回滚点，用 `TransactionTemplate` 比在同类方法上堆注解更清晰。远程调用尽量放在事务外，避免网络耗时拖长锁和连接持有时间：

```java
// 远程调用放到事务外，失败时不占用数据库连接
PointResult pointResult = pointClient.addPoints(orderId);
transactionTemplate.executeWithoutResult(status -> {
    if (!pointResult.isSuccess()) {
        // 明确标记回滚，而不是靠吞掉异常
        status.setRollbackOnly();
        return;
    }
    orderMapper.markPaid(orderId);
    pointMapper.record(orderId);
});
```

## readOnly、超时与线程绑定

`readOnly = true` 只是给事务管理器和 ORM 的提示：JPA/Hibernate 通常会据此切换为手动 flush 并跳过脏检查，事务管理器是否把底层连接设为只读还取决于实现和驱动配置，它不是数据库层的写保护，不能拿来防误更新。`timeout` 的单位是秒，超时标记位在方法执行期间不一定立刻中断正在跑的 SQL，别把它当硬实时保证。隔离级别默认是 `DEFAULT`，最终由数据库决定，MySQL InnoDB 默认 REPEATABLE READ，PostgreSQL 默认 READ COMMITTED，跨库事务或迁移时不要假设默认值相同。

事务绑定在 `ThreadLocal` 上，异步线程、线程池里的新任务不会继承当前事务，`@Async` 方法里的数据库操作是另一个事务；在事务方法里启动线程写库，主事务回滚时子线程的写入不会跟着回滚。事务里不要包远程 RPC 或长耗时计算，锁和连接都会被拖长；把通知、发消息这类动作移到 `TransactionSynchronization#afterCommit` 或事务外，能避开“事务回滚了消息却已发出”的不一致。注意 `afterCommit` 回调里抛异常不会回滚已经提交的事务，只适合做尽力而为的通知，关键副作用还是要配合本地消息表或事务外补偿。

事务注解只说明边界在哪里，数据是否一致，还要看边界内有没有异常逃逸、边界外有没有副作用。代码评审时重点确认四件事：调用是否经过代理、异常有没有被吞、内层失败该不该影响外层、事务里有没有混入远程调用和异步任务。这些问题启动时都不会报错，却最容易在上线后变成脏数据。

## 参考文档

- [Spring Framework 5.3 Reference — Transaction Propagation](https://docs.spring.io/spring-framework/docs/5.3.x/reference/html/data-access.html#tx-propagation)
- [Spring Framework 5.3 Reference — Rolling Back a Declarative Transaction](https://docs.spring.io/spring-framework/docs/5.3.x/reference/html/data-access.html#transaction-declarative-rolling-back)
- [Spring Framework 5.3.14 API — @Transactional](https://docs.spring.io/spring-framework/docs/5.3.14/javadoc-api/org/springframework/transaction/annotation/Transactional.html)
- [Spring Framework 5.3.14 API — Propagation](https://docs.spring.io/spring-framework/docs/5.3.14/javadoc-api/org/springframework/transaction/annotation/Propagation.html)
- [Baeldung — Transaction Propagation and Isolation in Spring @Transactional](https://www.baeldung.com/spring-transactional-propagation-isolation#transaction-propagations)
