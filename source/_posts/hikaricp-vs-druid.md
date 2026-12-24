---
title: "数据库连接池：HikariCP 与 Druid 对比"
date: 2021-08-21 21:12:00
description: "从 ConcurrentBag、字节码代理和 FilterChain 讲清 HikariCP 与 Druid 的实现差异，对照默认参数、泄漏检测、PSCache 与连接耗尽排查，给出容量估算和选型判断。"
categories:
  - 后端开发
tags:
  - Java
  - 连接池
cover: /img/covers/hikaricp-vs-druid.svg
---

Spring Boot 从 1.5 升到 2.x 的项目经常遇到一个现象：日志开始刷 `Connection is not available, request timed out after 30000ms`，线程 dump 里几十个工作线程卡在 `getConnection`，监控里的活跃连接贴着池上限。原因往往是默认连接池从 Tomcat JDBC 换成了 HikariCP，旧配置里的 `maxActive`、`maxWait` 没有映射到新前缀，池子按 HikariCP 默认值在跑：`maximumPoolSize` 只有 10，`connectionTimeout` 是 30 秒，平时够用，一到批量导出就排队。Spring Boot 2.x 里连接池参数要挪到 `spring.datasource.hikari.*`，或者显式配置 `spring.datasource.type` 指定实现。

<!-- more -->

## 池的实现差异

HikariCP 的核心是 `ConcurrentBag`。每个工作线程持有一份自己的连接缓存列表，借连接时先查线程本地，没有再去共享池里取，归还时如果有等待者就直接交接，否则放回本地列表，目的都是减少锁竞争和线程切换。为了在每次 `prepareStatement`、`setAutoCommit` 这类调用上省掉反射开销，它在启动时用 Javassist 生成 Connection、Statement、ResultSet 的代理类，把方法调用直接编译成字节码。它刻意不内置 PreparedStatement 缓存，理由是缓存只能按物理连接存，常用 SQL 多、连接多时会让数据库同时保留大量执行计划，这类缓存交给 JDBC 驱动更合适。配置项也很少，默认就是固定大小的池，因为 `minimumIdle` 默认等于 `maximumPoolSize`，此时 `idleTimeout` 实际不起作用。

Druid 的定位更接近“数据库访问治理组件”。它围绕 `FilterChain` 组织，`StatFilter` 统计 SQL 执行次数、耗时、慢 SQL、事务提交回滚，`WallFilter` 做 SQL 防火墙，`Slf4jLogFilter` 输出日志，另外提供 `StatViewServlet` 监控页面，能看到数据源状态、连接池活跃数和执行过的 SQL。为了支撑这些功能，Druid 维护的元数据更多，连接和语句代理也更重。`DruidDataSource` 用数组管理连接并配合锁，连接借出时会经过过滤器链。

| 维度 | HikariCP | Druid |
| --- | --- | --- |
| 定位 | 轻量、高性能的基础连接池 | 连接池 + 监控 + SQL 防护 |
| 获取连接 | ConcurrentBag，线程本地缓存减少竞争 | 数组管理 + 锁，经过过滤器链和代理 |
| 内置监控 | 只暴露 JMX/指标，展示交给外部系统 | 内置 StatFilter 与监控 Servlet |
| SQL 防火墙 | 无 | WallFilter |
| PS 缓存 | 不内置，交给驱动 | 可选 PSCache |
| 泄漏处理 | 超时只打堆栈日志 | 可配置强制回收 |
| Spring Boot 2 | 默认连接池 | 需引入 Druid starter |

## 配置对照

两边参数名和默认值差异很大，迁移时最怕的是配置“没报错但没生效”。两份配置放在一起对照，地址和口令都是占位写法：

```yaml
spring:
  datasource:
    url: jdbc:mysql://10.0.0.10:3306/demo?useUnicode=true&characterEncoding=utf8&serverTimezone=Asia/Shanghai
    username: app
    password: ${DB_PASSWORD}
    hikari:
      maximum-pool-size: 20
      minimum-idle: 20          # 默认等于最大池大小，固定池减少突发建连
      connection-timeout: 3000  # 默认 30s，对 Web 请求太长
      validation-timeout: 1000
      idle-timeout: 600000
      max-lifetime: 1800000     # 要小于数据库和中间层的空闲断连时间
      leak-detection-threshold: 5000
```

```yaml
spring:
  datasource:
    druid:
      initial-size: 5
      min-idle: 5
      max-active: 20
      max-wait: 3000
      validation-query: SELECT 1
      test-while-idle: true
      time-between-eviction-runs-millis: 60000
      min-evictable-idle-time-millis: 300000
      filters: stat,wall
      connection-properties: druid.stat.slowSqlMillis=2000;druid.stat.mergeSql=true
      stat-view-servlet:
        enabled: true
        login-username: druid_admin
        login-password: ${DRUID_PASSWORD}
        reset-enable: false
```

HikariCP 的几个默认值：`maximumPoolSize` 10，`connectionTimeout` 30 秒（最低 250 毫秒），`idleTimeout` 10 分钟（只有 `minimumIdle` 小于 `maximumPoolSize` 时才生效），`maxLifetime` 30 分钟（低于 30 秒会被重置成默认值），`leakDetectionThreshold` 默认关闭，开启时必须不小于 2 秒。Druid 的 `maxWait` 默认是 -1，也就是无限等待，这是迁移时最需要显式改掉的项；`initialSize` 默认 0，`maxActive` 默认 8。

几个参数的作用容易混。`connection-timeout`（Druid 里是 `max-wait`）是从池里拿连接的等待上限，必须明显小于上游调用超时，否则下游故障时线程会长时间卡在取连接上，表现为整条链路一起变慢；设成 1 到 3 秒，拿不到连接就快速失败并走降级。`max-lifetime` 要看中间层：负载均衡器、数据库代理或 MySQL 自身的 `wait_timeout`（默认 28800 秒，但运维常调小）都会关闭空闲连接，池里留着一个已被对端悄悄关掉的连接，借出去就是 `CommunicationsException`。生命周期通常设在 30 分钟以内，并比所有中间层的空闲超时更短。HikariCP 走 JDBC4 的 `Connection.isValid()`，不写 `validationQuery` 也可以；Druid 则要配 `validation-query`，并优先用 `testWhileIdle`，避免每次借出都校验。

池多大同样要看全局。`maximum-pool-size` 不是越大越好，数据库并发处理能力才是瓶颈，连接太多只会增加上下文切换和锁竞争。可以用数据库 CPU 核数和磁盘并发估算一个起点，再用压测验证，但更硬的约束来自部署拓扑：MySQL 的 `max_connections` 默认 151，这对应用实例数是全局限制。4 个应用实例每个配 20，合计 80，还要给其他服务和运维连接留余量，是安全的；换成几十个实例照搬这个配置，数据库先被打满。先处理慢 SQL 和长事务，再考虑调大单实例池。

## 连接耗尽：先分清是泄漏还是长事务

HikariCP 的 `leakDetectionThreshold` 只负责在连接被借出超过阈值时打印借用方堆栈，帮助定位代码，不会关闭或回收连接。Druid 的 `removeAbandoned=true`、`removeAbandonedTimeout` 则会强制关闭超时未归还的连接，默认超时 300 秒。后者听起来省心，但生产上要非常谨慎：如果合法批处理或长事务执行时间超过阈值，强制回收会在业务线程还在用连接时把它关掉，轻则报连接已关闭，重则事务状态异常。开启时阈值必须大于最慢的合法 SQL 和事务时长，并且只当兜底；不少团队只在测试环境打开，用来尽早暴露漏关连接的代码。

排查时要对着应用和数据库两边看：

- 应用侧活跃连接等于上限、线程都在等连接，数据库 `SHOW PROCESSLIST` 里对应连接大量处于 `Sleep`，说明连接被借出后应用在做远程调用、等待锁外的业务逻辑或者干脆没归还，重点查跨服务的 `@Transactional` 和异常分支漏关闭。
- 数据库侧大量连接处于 `Query` 或锁等待，说明是慢 SQL 或长事务占着连接，应该回到执行计划和索引优化，继续加池子解决不了问题。
- 监控页开放前一定配置访问控制。`StatViewServlet` 会把 SQL 文本、表结构和数据源地址展示出来，Druid 默认没有登录校验，示例配置里的 `login-username`、`login-password` 和网段限制都要补上。

```java
// try-with-resources 保证异常路径也会归还连接
try (Connection conn = dataSource.getConnection();
     PreparedStatement ps = conn.prepareStatement(
             "SELECT id, status FROM orders WHERE shop_id = ? AND created_at >= ?")) {
    ps.setLong(1, shopId);
    ps.setTimestamp(2, startTime);
    try (ResultSet rs = ps.executeQuery()) {
        while (rs.next()) {
            // 不要在遍历 ResultSet 时发起远程调用，否则连接会一直被占用
        }
    }
}
```

数据库侧还有一个限制来自 Druid 的 PSCache。Druid 的 `poolPreparedStatements` 默认关闭，`maxPoolPreparedStatementPerConnectionSize` 在源码里的默认值也是 `-1`（关闭），调用后者设置正数会自动打开前者；仅在显式开启 `poolPreparedStatements=true` 且未设置正数上限时，单连接缓存上限才会回落为 10。开启后每个物理连接会缓存一批 `PreparedStatement`；如果 JDBC 驱动同时开启服务端预处理（如 MySQL Connector/J 的 `useServerPrepStmts=true`），服务端也会保留执行计划并占用 `max_prepared_stmt_count` 配额（默认 16382），SQL 变体多、连接多时可能碰到 `Can't create more than max_prepared_stmt_count statements`。MySQL 场景下通常建议关掉 Druid 的 PSCache，让驱动侧的 `cachePrepStmts` 处理；客户端缓存本身也占内存，动态拼接表名、列名这类几乎没有复用价值的 SQL，命中率很低，开着反而拖慢。

## 怎么选

新项目基于 Spring Boot 2，直接用默认的 HikariCP 就够，配合 Micrometer 把 `hikaricp.connections.active`、`pending`、`timeout`、`acquire` 接入监控，排查时看指标和线程 dump 基本能定位。已经在用 Druid 的项目，如果重度依赖监控页面、慢 SQL 聚合或 `WallFilter` 做 SQL 审计，继续保留也有价值，但要按实例数重新核算连接池容量，并确认监控页权限配置到位。连接池层面最有效的优化通常是先把 `connection-timeout` 调短、把长事务拆掉、把借出连接的代码路径收窄，换实现排在后面；这些都做到之后，HikariCP 和 Druid 的差距远小于 SQL 本身的质量差距。

## 参考文档

- [HikariCP README — Configuration](https://github.com/brettwooldridge/HikariCP/blob/dev/README.md)
- [HikariCP Wiki — About Pool Sizing](https://github.com/brettwooldridge/HikariCP/wiki/About-Pool-Sizing)
- [Druid Wiki — DruidDataSource 配置属性列表](https://github.com/alibaba/druid/wiki/DruidDataSource%E9%85%8D%E7%BD%AE%E5%B1%9E%E6%80%A7%E5%88%97%E8%A1%A8)
- [Spring Boot 2.5 Reference — Connection Pool](https://docs.spring.io/spring-boot/docs/2.5.4/reference/htmlsingle/#features.sql.datasource.connection-pool)
- [Baeldung — Introduction to HikariCP](https://www.baeldung.com/hikaricp#bd-configuring-connection-timeouts)
