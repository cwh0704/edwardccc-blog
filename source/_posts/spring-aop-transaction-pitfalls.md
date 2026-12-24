---
title: "Spring AOP 与事务失效的常见原因"
date: 2018-09-16 22:49:00
description: "同一个类里调用带 @Transactional 的方法抛异常后数据仍入库，根源是 Spring AOP 代理没有生效。梳理自调用、非 public、异常被吞、传播行为和多数据源等失效场景。"
categories:
  - 后端开发
tags:
  - Spring
  - 事务
cover: /img/covers/spring-aop-transaction-pitfalls.svg
---

测试时经常碰到这种情况：一个标了 `@Transactional` 的保存方法抛出了异常，数据库里却已经多了一条记录。代码看起来没问题，多半是事务注解根本没有生效，原因要从 Spring 的代理机制找。

<!-- more -->

## 代理机制：拦截器为什么没执行

Spring 的声明式事务建立在 AOP 之上。`@Transactional` 本身只是元数据，真正让它生效的是 `TransactionInterceptor`。容器启动时，`@EnableTransactionManagement`（Spring Boot 里由 `TransactionAutoConfiguration` 自动配置，一般不需要手写）会注册事务 Advisor 和一个自动代理创建器。Bean 初始化后，`AbstractAutoProxyCreator` 检查方法上有没有事务属性，有就生成代理对象放进容器。调用方注入到的是这个代理，调用方法时先经过 `TransactionInterceptor`，由它开启事务、执行目标方法、再提交或回滚。

问题就出在这里。类内部 `this.xxx()` 或者直接写方法名调用，`this` 指向目标对象本身，调用不会穿过代理，拦截器没有机会执行。同理，`@PostConstruct` 方法执行时 Bean 还没完成代理包装，也不会有事务。

Spring Boot 2.0 起默认把 `spring.aop.proxy-target-class` 设为 `true`，统一使用 CGLIB 代理：生成目标类的子类并覆盖方法，在覆盖方法里织入拦截逻辑。这让没有接口的类也能被代理，但也带来限制：`final` 类不能被继承，`final`、`static`、`private` 方法不能被覆盖，标了注解也不会生效；接口上的注解在 CGLIB 模式下也不是万无一失，最好把注解写在实现类的方法上。JDK 动态代理则只代理接口中声明的方法。

## 注解不生效的几种情况

平时碰到的问题大致有这几类：

1. **自调用**：同类里 `this.method()` 或直接调方法名。把被调方法拆到另一个 Bean，或者注入自身代理、使用 `AopContext.currentProxy()`（需要 `@EnableAspectJAutoProxy(exposeProxy = true)`）。后两种会让代码和 Spring 耦合，拆服务更干净。
2. **非 public 方法**：Spring 中，事务属性解析默认只看 `public` 方法，`protected`、包可见、`private` 上的 `@Transactional` 会被直接忽略，启动时也不会报错。CGLIB 虽然能继承 `protected` 方法，但注解不会被解析，不要依赖这种未定义行为。
3. **异常被吞**：方法里 `try/catch` 后没有继续抛出，拦截器看到正常返回，事务提交。
4. **回滚规则不对**：默认只对 `RuntimeException` 和 `Error` 回滚，受检异常（比如 `IOException`、自定义 `Exception`）不会触发回滚，需要 `rollbackFor = Exception.class`。
5. **传播行为理解错**：`REQUIRES_NEW` 会挂起外层事务、另开一个连接；如果外层已经锁住某行，内层又去更新同一行，就会自己等自己直到锁超时。
6. **多数据源下用错事务管理器**：`@Transactional` 默认按类型查找唯一的事务管理器，有多个数据源又没有通过 `transactionManager` 属性（或在默认 `PlatformTransactionManager` 的 `@Bean` 定义上标注 `@Primary`）指定时，可能连事务管理器都没绑定上。
7. **跨线程调用**：事务上下文挂在 `ThreadLocal`（`TransactionSynchronizationManager`）上，`@Async`、线程池或手工 `new Thread` 里执行的方法不会继承外层事务。
8. **存储引擎不支持事务**：表是 MyISAM 或者走的是非事务表，注解再正确也回滚不了。现在少见，接手老库时仍然会遇到。

一段典型的自调用代码：

```java
@Service
public class RefundService {

    @Resource
    private RefundMapper refundMapper;

    public void refund(RefundRequest req) {
        // this 是目标对象，不是代理，saveRefund 上的 @Transactional 不会生效
        this.saveRefund(req);
    }

    @Transactional(rollbackFor = Exception.class)
    public void saveRefund(RefundRequest req) {
        refundMapper.insert(req.toRecord());
        throw new IllegalStateException("模拟后续失败");
    }
}
```

把带事务的方法拆到另一个 Bean 后，注入进来的对象是代理，调用才会进入事务拦截器：

```java
@Service
public class RefundRecordService {

    @Resource
    private RefundMapper refundMapper;

    @Transactional(rollbackFor = Exception.class)
    public void saveRefund(RefundRequest req) {
        refundMapper.insert(req.toRecord());
    }
}
```

## REQUIRED 与 REQUIRES_NEW 的区别

默认传播行为是 `Propagation.REQUIRED`：当前有事务就加入，没有就新建。加入同一个事务意味着内外层共享一个回滚标记，内层抛异常被外层 `catch` 住也没用：事务已经被标记为 rollback-only，外层提交时会抛出 `UnexpectedRollbackException`，日志里的信息是 "Transaction rolled back because it has been marked as rollback-only"。第一次遇到的人往往觉得奇怪，明明异常已经捕获了。要么让内层异常继续向上传播，要么把内层改成 `REQUIRES_NEW`。

`REQUIRES_NEW` 的代价是占用第二个数据库连接，并且内外层没有原子性。连接池不大、外层事务又持有行锁时，嵌套 `REQUIRES_NEW` 很容易把连接池耗尽，表现出来是请求全部卡在获取连接上，同时 MySQL 侧能看到大量锁等待。还有 `NESTED`，基于 savepoint 实现部分回滚，适合“主流程成功即可、子步骤失败只回滚自己”的场景；它要求底层驱动和存储支持 savepoint，回滚语义和新建事务也不同。

`@Transactional(readOnly = true)` 主要是给驱动、连接池和 ORM 的优化提示，比如 Hibernate 可以跳过脏检查、某些驱动可走只读路由，但它不是权限控制，也不保证数据库真的拒绝写入。

## 怎么确认事务真的生效

不要只盯着注解看。常用的验证办法有几种：

- 打开事务拦截器日志：`logging.level.org.springframework.transaction.interceptor=TRACE`，走代理的调用会打印 `Getting transaction for [com.example.RefundRecordService.saveRefund]`；如果这行日志不出现，说明调用绕过了代理。
- 在方法里打印 `TransactionSynchronizationManager.isActualTransactionActive()` 和 `getCurrentTransactionName()`，确认当前线程上确实绑定了事务。
- 用 `TransactionTemplate` 在测试里执行一段会抛异常的写入，确认事务管理器和数据源配置正确，再排查业务代码。

事务边界也要想清楚：事务只覆盖一次数据库连接上的本地操作，发 MQ 消息、调远程接口、写 Redis 都不在事务里。数据库回滚了，消息可能已经发出去了。这类跨系统一致性要靠本地消息表、重试、补偿或对账来解决，多标一个注解解决不了。

## 参考文档

- [Spring Framework 5.0.x Reference — Understanding AOP Proxies](https://docs.spring.io/spring-framework/docs/5.0.8.RELEASE/spring-framework-reference/core.html#aop-understanding-aop-proxies)
- [Spring Framework 5.0.x Reference — Using @Transactional](https://docs.spring.io/spring-framework/docs/5.0.8.RELEASE/spring-framework-reference/data-access.html#transaction-declarative-annotations)
- [Spring Framework 5.0.x Reference — @Transactional Settings](https://docs.spring.io/spring-framework/docs/5.0.8.RELEASE/spring-framework-reference/data-access.html#transaction-declarative-attransactional-settings)
- [Spring Framework 5.0.x Reference — Rolling Back a Declarative Transaction](https://docs.spring.io/spring-framework/docs/5.0.8.RELEASE/spring-framework-reference/data-access.html#transaction-declarative-rolling-back)
- [Scary pitfalls when using Spring annotation based transactions](https://www.bitbreeds.com/Blog/scary-pitfalls-when-using-spring-annotation-based-transactions/)
