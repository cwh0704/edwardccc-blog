---
title: "数据库连接池：HikariCP 与 Druid 对比"
date: 2021-08-21 21:12:00
description: "从并发容器、字节码代理和监控过滤器讲清 HikariCP 与 Druid 的实现差异，对照参数配置、泄漏检测与容量估算，总结连接耗尽排查思路。"
categories:
  - 后端开发
tags:
  - Java
  - 连接池
cover: /img/covers/hikaricp-vs-druid.svg
---

一个后台管理服务从 Spring Boot 1.5 升到 2.x 后，日志里开始出现 `Connection is not available, request timed out after 30000ms`，线程 dump 里几十个工作线程卡在 `getConnection`，监控显示活跃连接正好贴在池上限 20。升级前用的是 Tomcat JDBC 池，升级后 Spring Boot 2 默认切到了 HikariCP，旧配置里的 `maxActive`、`maxWait` 没有对应上，池子直接按默认值在跑，平时够用，一到批量导出就排队。

借这个问题把 HikariCP 和 Druid 两个主流连接池放在一起梳理了一遍：它们不是简单的“谁更快”，而是设计取向不同——一个尽量轻、把性能路径做短，一个把监控、SQL 防护和诊断能力做到池子里。

<!-- more -->

## 实现与设计取向

HikariCP 的核心是 `ConcurrentBag`：每个工作线程持有一份自己的连接缓存（thread-local list），取连接时先看本地，减少锁竞争；归还时通过共享状态和等待队列协调。为了在每次 `prepareStatement`、`setAutoCommit` 这类调用上省掉反射开销，它会用 Javassist 在启动时生成 Connection、Statement、ResultSet 的代理类，把方法调用直接编译成字节码调用。它刻意不内置 PreparedStatement 缓存，认为这应该是 JDBC 驱动该做的事；整个配置项也很少，默认就是一个大小固定的池（`minimumIdle` 默认等于 `maximumPoolSize`）。

Druid 的定位更偏向“数据库访问治理组件”。它围绕 `FilterChain` 设计，`StatFilter` 负责统计 SQL 执行次数、耗时、慢 SQL、事务提交与回滚，`WallFilter` 做 SQL 防火墙，`Slf4jLogFilter` 负责日志；还提供 `StatViewServlet` 监控页面，可以直接看到数据源状态和执行过的 SQL。为了支撑统计，它维护的元数据更多，连接和语句代理也更重一些，但在排查“哪条 SQL 慢、连接被谁借走了”时非常省事。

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

两边的参数名和默认值差异很大，迁移时最怕的是配置“没报错但没生效”。下面是一份示例配置，数据库地址和口令都是占位符：

```yaml
spring:
  datasource:
    url: jdbc:mysql://10.0.0.10:3306/demo?useUnicode=true&characterEncoding=utf8&serverTimezone=Asia/Shanghai
    username: app
    password: ${DB_PASSWORD}
    hikari:
      maximum-pool-size: 20
      minimum-idle: 20          # 默认等于最大池大小，固定池减少突发建连
      connection-timeout: 3000  # 默认 30s 对 Web 请求太长
      validation-timeout: 1000
      idle-timeout: 600000
      max-lifetime: 1800000     # 要小于 DB 和中间层的空闲断连时间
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
```

几个参数值得单独解释。`connection-timeout`（Druid 里是 `max-wait`）必须明显小于上游调用超时，否则线程会长时间卡在取连接上，故障时表现为整条链路一起变慢；设成 1 到 3 秒，拿不到连接就快速失败并走降级。`max-lifetime` 的坑在于中间可能有负载均衡器或数据库代理，它们的空闲连接回收时间往往比 MySQL 的 `wait_timeout` 短得多，池里留着一个被对端悄悄关掉的连接，借出去就是 `CommunicationsException`；通常把生命周期设到 30 分钟以内，并保证比所有中间层的空闲超时更短。HikariCP 走 JDBC4 的 `isValid()`，不需要写 `validationQuery`；Druid 则要配 `validation-query`，并优先用 `testWhileIdle` 而不是每次借出都校验。

至于池多大，`maximum-pool-size` 不是越大越好。数据库的并发处理能力才是瓶颈，连接太多只会增加上下文切换和锁竞争。一个常用的起点是按数据库 CPU 核数和磁盘并发估算，再用压测去验证，但更硬的约束来自部署拓扑：MySQL 的 `max_connections` 是全局上限，假如 4 个应用实例每个配 20，再加上其他服务和运维连接，必须留出余量。示例环境里 4 个实例配 20 是安全的，换成几十个实例还照搬就会把数据库打满。与其调大单实例池，不如把慢 SQL 和长事务解决掉。

## 连接耗尽：先分清是泄漏还是长事务

HikariCP 的 `leakDetectionThreshold` 只负责在连接被借出超过阈值时打印借用方的堆栈，帮助定位代码，**不会**关闭或回收连接；Druid 的 `removeAbandoned=true`、`removeAbandonedTimeout` 则会强制关闭超时未归还的连接。后者听起来更省心，但要非常谨慎：如果某个合法批处理或长事务执行时间超过阈值，强制回收会在业务线程还在用连接时把它关掉，轻则报连接已关闭，重则造成事务状态异常。开启它时阈值必须大于最慢的合法 SQL 和事务时长，并且只作为兜底。

排查时不要只盯着应用日志，要和应用、数据库两边对照：

- 应用侧活跃连接等于上限，线程都在等连接；数据库 `SHOW PROCESSLIST` 里对应连接大量处于 `Sleep`，说明连接被借出后应用在做远程调用、等待锁外的业务逻辑或者根本没归还，重点查跨服务的 `@Transactional` 和异常分支漏关闭。
- 数据库侧大量连接处于 `Query` 或锁等待，说明是慢 SQL 或长事务占着连接，需要回到执行计划和索引优化，而不是加连接池。
- 开启 Druid 监控页之前一定配置访问控制，`StatViewServlet` 默认会暴露 SQL 文本、表结构和数据源地址，示例环境内部用也要加登录与网段限制。

```java
// 正确的获取方式：try-with-resources 保证异常路径也归还连接
try (Connection conn = dataSource.getConnection();
     PreparedStatement ps = conn.prepareStatement(
             "SELECT id, status FROM orders WHERE shop_id = ? AND created_at >= ?")) {
    ps.setLong(1, shopId);
    ps.setTimestamp(2, startTime);
    try (ResultSet rs = ps.executeQuery()) {
        while (rs.next()) {
            // 注意：不要在遍历 ResultSet 期间发起远程调用，否则连接一直被占用
        }
    }
}
```

还有一个数据库侧的边界与 Druid 的 PSCache 有关。开启 `poolPreparedStatements` 后，每个物理连接会缓存一批 `PreparedStatement`；如果 JDBC 驱动同时开启了服务端预处理（如 `useServerPrepStmts=true`），这些语句也会占用 MySQL 的 `max_prepared_stmt_count` 配额。SQL 变体多、连接多的时候可能碰到 `Can't create more than max_prepared_stmt_count statements`，需要限制缓存上限，或者干脆关掉 PSCache，让驱动自己处理。客户端缓存本身也要占内存，动态拼接表名、列名之类几乎没有复用价值的 SQL，缓存命中率很低，开着反而拖慢。

## 怎么选

新项目如果基于 Spring Boot 2，直接使用默认的 HikariCP 就够，配合 Micrometer 把 `hikaricp.connections.active`、`pending`、`timeout` 接入监控，排查时看指标和线程 dump 完全够用。已经使用 Druid 的项目，如果重度依赖它的监控页面、慢 SQL 聚合或 WallFilter 做 SQL 审计，继续保留也有价值，但要把插件参数和连接池容量重新按实例数核算一遍。我的经验是：连接池层面最有效的优化往往不是换实现，而是把 `connection-timeout` 调短、把长事务拆掉、把借出连接的代码路径收窄；这些都做到之后，HikariCP 和 Druid 的差距远小于 SQL 本身的质量差距。
