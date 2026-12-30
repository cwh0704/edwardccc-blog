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

保存方法标了 `@Transactional`，抛异常后记录却仍然存在。排查需要区分三种情况：调用没经过事务代理、异常没有满足回滚规则、写入根本不属于当前事务。只检查注解和异常日志，容易把三个问题混在一起，甚至用扩大事务范围掩盖真正的调用边界。

<!-- more -->

## 代理拦截器怎样建立事务

声明式事务把注解解析为事务属性，再由 `TransactionInterceptor` 执行。容器创建 Bean 后，符合事务 Advisor 的对象被包装成代理。外部调用经过代理时，拦截器选择事务管理器、获取或加入事务，再调用目标方法，最终根据返回和异常决定提交或回滚。

类内部的 `this.save()` 直接调用目标对象，不会重新经过代理。即使外层方法已经被代理，自调用也不会应用被调方法独立声明的传播规则。外层没有事务时，内层注解不起作用；外层已有事务时，内层数据库操作可能仍在外层事务中，这两种现象不能混为一谈。

Spring Boot 2.0 默认采用基于类的代理，没有接口也可被代理。基于类的代理需要继承目标类，不能拦截无法覆盖的方法；JDK 代理则通过接口暴露调用。给方法加 `final`、在初始化回调中自调用，或者自己通过 `new` 创建对象，都会改变预期的拦截路径。

把事务方法拆到独立 Bean，让调用跨过代理边界，通常比注入自身代理更容易验证。通过 `AopContext` 获取代理需要额外配置，还把业务代码绑定到 AOP。若本来就是一个明确的程序化事务边界，也可以使用 `TransactionTemplate`，但仍需使用管理实际数据源的事务管理器。

## 失效与提交需要分开判断

| 场景 | 事务是否可能存在 | 检查方式 |
| --- | --- | --- |
| 同类自调用 | 取决于外层，内层属性不被拦截 | 当前线程事务状态、代理入口 |
| 非 public 方法 | Spring 5.0 默认注解解析不支持 | 方法可见性与外部调用路径 |
| 受检异常 | 事务存在，默认可能提交 | rollbackFor 与实际异常类型 |
| 捕获异常后正常返回 | 可能提交，也可能已有回滚标记 | 是否跨过另一个事务代理 |
| 多数据源或异步线程 | 可能绑定了另一份资源 | 管理器、连接与线程关联 |

默认回滚规则针对 RuntimeException 和 Error。受检异常即使被调用方看到，也不自动意味着回滚；`rollbackFor = Exception.class` 可以覆盖受检异常，但不应为了统一写法把异常分类和补偿策略全部抹平。实际传播出去的异常类型才决定拦截器采用哪条规则。

目标方法内部捕获异常后返回，拦截器可能正常提交。另一个参与同一事务的 Bean 已经抛异常并被自己的拦截器标记回滚时，外层再捕获也不会消除标记。观察到“捕获后还是回滚”，需要找到最早设置回滚标记的代理调用。

多个事务管理器需要明确选择名称，并检查 JDBC 操作是否使用同一个数据源。事务管理器管住数据源甲，Mapper 却访问数据源乙，注解可以正常执行而写入仍不受它控制。原生连接若绕过 Spring 资源获取方式，也可能不参与线程绑定的事务。

## 用真实数据库操作复现四条路径

### 依赖与完整程序

实验使用 JDK 8、Spring Framework 5.0.8 和 H2 1.4.197。保存依赖为 `pom.xml`，程序为 `src/main/java/TxProbe.java`。H2 是本地内存数据库，只验证代理与回滚语义，不验证 MySQL 锁等待和连接池容量。

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <groupId>demo</groupId><artifactId>tx-probe</artifactId><version>1.0</version>
  <properties>
    <maven.compiler.source>1.8</maven.compiler.source>
    <maven.compiler.target>1.8</maven.compiler.target>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
  </properties>
  <dependencies>
    <dependency><groupId>org.springframework</groupId><artifactId>spring-context</artifactId><version>5.0.8.RELEASE</version></dependency>
    <dependency><groupId>org.springframework</groupId><artifactId>spring-jdbc</artifactId><version>5.0.8.RELEASE</version></dependency>
    <dependency><groupId>com.h2database</groupId><artifactId>h2</artifactId><version>1.4.197</version></dependency>
  </dependencies>
  <build><plugins>
    <plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-dependency-plugin</artifactId><version>2.10</version></plugin>
  </plugins></build>
</project>
```

```java
import java.io.IOException;
import javax.sql.DataSource;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.annotation.EnableTransactionManagement;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionSynchronizationManager;

@Configuration
@EnableTransactionManagement(proxyTargetClass = true)
public class TxProbe {
    @Bean public DataSource dataSource() {
        return new DriverManagerDataSource("jdbc:h2:mem:tx;DB_CLOSE_DELAY=-1", "sa", "");
    }
    @Bean public JdbcTemplate jdbc(DataSource ds) { return new JdbcTemplate(ds); }
    @Bean public DataSourceTransactionManager transactionManager(DataSource ds) {
        return new DataSourceTransactionManager(ds);
    }
    @Bean public Writer writer(JdbcTemplate jdbc) { return new Writer(jdbc); }

    public static class Writer {
        private final JdbcTemplate jdbc;
        public Writer(JdbcTemplate jdbc) { this.jdbc = jdbc; }
        public void self() { save(1); }
        @Transactional public void save(int id) {
            write(id);
            throw new IllegalStateException("stop");
        }
        @Transactional public void checked() throws IOException {
            write(3);
            throw new IOException("stop");
        }
        @Transactional(rollbackFor = Exception.class)
        public void checkedRollback() throws IOException {
            write(4);
            throw new IOException("stop");
        }
        private void write(int id) {
            System.out.println("id=" + id + " active="
                    + TransactionSynchronizationManager.isActualTransactionActive());
            jdbc.update("insert into entry(id) values (?)", id);
        }
    }
    private static void check(JdbcTemplate jdbc, String label, int expected) {
        int rows = jdbc.queryForObject("select count(*) from entry", Integer.class);
        if (rows != expected) throw new AssertionError(label + " rows=" + rows);
        System.out.println(label + " rows=" + rows);
        jdbc.update("delete from entry");
    }
    public static void main(String[] args) throws Exception {
        try (AnnotationConfigApplicationContext ctx = new AnnotationConfigApplicationContext(TxProbe.class)) {
            JdbcTemplate jdbc = ctx.getBean(JdbcTemplate.class);
            jdbc.execute("create table entry(id int primary key)");
            Writer writer = ctx.getBean(Writer.class);
            try { writer.self(); } catch (IllegalStateException expected) { }
            check(jdbc, "self", 1);
            try { writer.save(2); } catch (IllegalStateException expected) { }
            check(jdbc, "proxy", 0);
            try { writer.checked(); } catch (IOException expected) { }
            check(jdbc, "checked", 1);
            try { writer.checkedRollback(); } catch (IOException expected) { }
            check(jdbc, "checkedRollback", 0);
        }
    }
}
```

```bash
mvn -q package dependency:copy-dependencies
java -cp 'target/classes:target/dependency/*' TxProbe
```

本地 JDK 8 容器下载固定版本依赖后，直接编译同一程序，四个断言均执行通过。Maven 打包因仓库访问未完成，实际程序标准输出为：

```text
id=1 active=false
self rows=1
id=2 active=true
proxy rows=0
id=3 active=true
checked rows=1
id=4 active=true
checkedRollback rows=0
```

这里同时检查事务状态和最终记录数。单独打印事务存在，只能证明当前线程绑定了事务，无法证明某个写入已加入；单独看到零记录，也可能是 SQL 没执行。更换数据源或代理配置后，应重跑四条路径，保留失败断言，避免测试只检查“抛出了异常”。

### 验证事务参与，避免测试假通过

自调用那次插入通过自动提交连接完成，后续抛异常时已经没有可回滚的本地事务。经过代理时，事务管理器把同一数据源的连接绑定到线程，JDBC 操作复用它，异常才会撤销插入。两条路径的区别发生在连接获取边界，不是异常是否足够严重。

测试方法自己带事务时，自调用可能借用测试事务，最终又被测试框架回滚，掩盖业务入口的缺陷。应当让测试从无事务的入口调用实际代理，并在调用结束后重新查询数据库。需要覆盖提交行为的用例，不能只依赖测试结束时的统一回滚。

测试只查到没有记录，也可能因为连接了不同数据库、清理提前发生，或写入语句根本没走到。记录实际写入点，使用独立业务键，并把成功提交用例与失败回滚用例放在一起。异步写入还应等待明确完成信号，不能在任务尚未执行时断言记录数为零。

方法级事务属性可以覆盖类级默认属性，但自调用时被调方法的属性没有新的拦截机会。把事务从方法挪到类上不能修复同类绕过代理的问题，还可能把原本无关的公开方法纳入事务，延长锁与连接的占用时间。

注解放在实现类的公开方法上，更容易在不同代理方式下保持一致。改变为接口代理后，调用者应按接口使用 Bean；按具体实现类型查找可能失败。代理类型变化也要覆盖启动与注入测试，不能只检查数据库结果。

事务超时也不是整个方法的硬截止时间，具体资源需要支持并应用超时。线程仍可能继续做计算或远程调用，数据库操作失败后不能在同一已回滚事务里盲目重试。重试应从清晰的新事务边界开始，并重新核对业务是否已经部分生效。

数据库回滚失败、连接中断或提交结果不确定时，调用方必须保留业务标识并查询最终状态。把异常统一转成“保存失败”后立即重发，可能把已经提交的结果重复执行。代理修复解决本地边界，结果不确定仍需要幂等与对账。

## 传播规则怎样改变失败边界

### REQUIRED 与回滚标记

默认 REQUIRED 加入已有事务，内外层通常共用同一物理事务。内层代理将事务标记为仅回滚后，外层即使捕获异常并继续返回，提交阶段也会出现 `UnexpectedRollbackException`。把异常记录下来再吞掉，不会恢复事务的可提交状态。

REQUIRES_NEW 挂起外层资源并开启独立事务。内层成功后，外层回滚不会撤销内层写入；内层还可能需要第二个连接。外层持有行锁、内层更新同一行时，会等待外层释放，而外层又在等内层返回，最终依赖锁超时结束。

NESTED 通常通过保存点回滚子步骤，是否支持取决于事务管理器、驱动和数据库。它与新事务不同：外层最终回滚仍会撤销整个物理事务。不要仅为了消除回滚异常就改传播级别，应先决定哪些业务结果允许独立提交。

## 跨线程、远程副作用与恢复

事务资源通常绑定当前线程，异步方法和线程池不继承外层事务。异步 Bean 自己经过代理可以开启另一份事务，却不属于父调用的原子范围。复制日志上下文或线程本地变量，不能复制数据库事务，也不能让两个线程安全地共用一个事务连接。

只读属性主要提供优化提示，不是写权限控制。数据库、ORM 和驱动可能有不同处理，不能用它阻止错误写入。事务也不包含发消息、写缓存和远程扣款；数据库回滚后，外部操作可能已经成功，重试前必须查清业务状态。

修复代理调用后，需要检查已有误提交数据，再通过业务键补偿或对账。缩短数据库事务，把外部动作放进本地消息表或明确的补偿流程，可以降低锁持有时间。回滚只负责撤销参与的本地写入，无法自动撤销已经对外产生的事实。

## 参考文档

- [Spring Framework 5.0.x Reference — Understanding AOP Proxies](https://docs.spring.io/spring-framework/docs/5.0.8.RELEASE/spring-framework-reference/core.html#aop-understanding-aop-proxies)
- [Spring Framework 5.0.x Reference — Using @Transactional](https://docs.spring.io/spring-framework/docs/5.0.8.RELEASE/spring-framework-reference/data-access.html#transaction-declarative-annotations)
- [Spring Framework 5.0.x Reference — @Transactional Settings](https://docs.spring.io/spring-framework/docs/5.0.8.RELEASE/spring-framework-reference/data-access.html#transaction-declarative-attransactional-settings)
- [Spring Framework 5.0.x Reference — Rolling Back a Declarative Transaction](https://docs.spring.io/spring-framework/docs/5.0.8.RELEASE/spring-framework-reference/data-access.html#transaction-declarative-rolling-back)
- [Scary pitfalls when using Spring annotation based transactions](https://www.bitbreeds.com/Blog/scary-pitfalls-when-using-spring-annotation-based-transactions/)
