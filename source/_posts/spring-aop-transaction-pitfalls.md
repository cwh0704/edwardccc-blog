---
title: "Spring AOP 与事务失效的常见原因"
date: 2018-09-16 22:49:00
description: "同一个类里标了 @Transactional 的方法抛异常后数据仍然入库，问题要从 Spring AOP 的代理机制说起。本文梳理自调用、非 public 方法、异常被吞、传播行为和多数据源等失效场景及排查方法。"
categories:
  - 后端开发
tags:
  - Spring
  - 事务
cover: /img/covers/spring-aop-transaction-pitfalls.svg
---

写一个退款接口时，我把校验和入库都放在同一个 Service 类里，为了复用，在入口方法里直接调用 `this.saveRecord()`，而 `saveRecord()` 上标了 `@Transactional`。我一直以为异常会让记录回滚，结果测试时发现异常抛出后记录仍然写进了库。查了一圈才意识到，事务注解根本没生效。

<!-- more -->

## 代理机制：注解为什么失效

Spring 的事务管理基于 AOP。启动时 `@EnableTransactionManagement` 会注册一个 Advisor，`AbstractAutoProxyCreator` 在 Bean 初始化后扫描方法上的 `@Transactional`，给匹配的 Bean 生成代理对象。容器里真正被注入的是代理，调用方拿到 proxy 后，方法调用会先经过 `TransactionInterceptor`，再进入目标对象。如果是类内部 `this.xxx()` 或者直接写方法名调用，这就是目标对象自己的指针，不会经过代理，拦截器没有机会执行。

Spring Boot 2.0 之后的默认代理方式改为 CGLIB（`spring.aop.proxy-target-class=true`），但原理一样：CGLIB 通过生成子类覆盖方法织入拦截逻辑，所以 `private`、`static`、`final` 方法无法被覆盖，标了注解也不生效。JDK 动态代理则只能代理接口里声明的方法。

## 常见失效场景清单

把踩过和见过的归一下类：

1. 自调用：同类里 `this.method()` 或直接方法名调用。解决方式是把被调方法拆到另一个 Bean，或者注入自身代理、`AopContext.currentProxy()`（需要 `@EnableAspectJAutoProxy(exposeProxy = true)`）。后两种写法会让代码对 Spring 产生耦合，新项目更推荐拆服务。
2. 非 public 方法：早期版本直接忽略；即便某些版本通过 CGLIB 可以拦截，也不要依赖这种未定义行为。
3. 异常被吞：方法内 `try/catch` 后没有再抛出，事务拦截器看到的是一次正常返回，会提交。
4. 回滚规则不对：默认只对 `RuntimeException` 和 `Error` 回滚，受检异常不会回滚，需要 `rollbackFor = Exception.class`。
5. 传播行为理解错：`REQUIRES_NEW` 挂起外层事务另开连接；如果外层锁着某行数据，内层再去更新同一行就会自己等自己直到锁超时。
6. 多数据源时用错 `TransactionManager`：`@Transactional` 默认按类型找唯一的事务管理器，有多个数据源又没有指定 `transactionManager` 属性时，可能压根没开启事务。
7. `@Async` 或新线程里调用的方法：事务上下文绑定在 `ThreadLocal`（`TransactionSynchronizationManager`）上，跨线程不会传播。
8. 表引擎是 MyISAM 或者走的是非事务存储，注解再对也没用。这种情况在今天少见，但接手老库时确实会碰到。

```java
@Service
public class RefundService {

    @Resource
    private RefundMapper refundMapper;

    public void refund(RefundRequest req) {
        // 自调用：this 是目标对象，不是代理，@Transactional 不会生效
        this.saveRefund(req);
    }

    @Transactional(rollbackFor = Exception.class)
    public void saveRefund(RefundRequest req) {
        refundMapper.insert(req.toRecord());
        throw new IllegalStateException("模拟后续失败");
    }
}
```

拆到另一个 Bean 之后，注入的对象是代理，调用才会进入事务拦截器：

```java
@Service
public class RefundService {

    @Resource
    private RefundRecordService recordService;

    public void refund(RefundRequest req) {
        // recordService 是代理对象，saveRefund 上的事务注解才会生效
        recordService.saveRefund(req);
    }
}
```

## 传播行为：REQUIRED 与 REQUIRES_NEW 的边界

默认传播行为是 `Propagation.REQUIRED`：当前有事务就加入，没有就新建。加入同一个事务意味着内层和外层共享回滚标记，内层抛异常被外层 `catch` 住也没用——事务已经被标记为 rollback-only，外层提交时会抛 `UnexpectedRollbackException`，日志里常见 “Transaction rolled back because it has been marked as rollback-only”。第一次看到这个异常的人往往觉得奇怪：明明已经捕获了异常。

如果确实需要“内层失败不影响外层”，要用 `REQUIRES_NEW`，代价是占用第二个数据库连接，并且内外层之间没有原子性。在连接池不大、外层事务又持有行锁的场景下，嵌套 `REQUIRES_NEW` 很容易把连接池打满，排查时表现为请求全部卡在获取连接上。另一个方向是 `NESTED`，基于 savepoint 做部分回滚，适合“主流程成功即可、子步骤失败只回滚自己”的情况，但它要求底层驱动和存储支持 savepoint，事务挂起和恢复的语义也和新建事务不同。

## 怎么确认事务真的生效

不要只用眼睛看注解。几种手段：打开 `logging.level.org.springframework.transaction.interceptor=TRACE` 看拦截器有没有打印开启和提交日志；在方法里打印 `TransactionSynchronizationManager.isActualTransactionActive()` 和 `getCurrentTransactionName()`；单元测试里注入 `TransactionTemplate` 手动执行一段抛异常的逻辑，确认事务管理器和数据源配置正确。如果用了 `@Transactional(readOnly = true)`，也要注意它主要是给驱动和 ORM 的提示，能否真正只读取决于数据库，不能拿它当权限控制。

最重要的是把事务边界想清楚：事务只覆盖一次数据库连接上的本地操作，发消息、调远程接口、写 Redis 都不在事务里。数据库回滚了，消息可能已经发出去了。这类跨系统一致性需要靠本地消息表、重试或补偿来解决，而不是指望多标一个注解。
