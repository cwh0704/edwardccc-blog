---
title: "Spring Boot 3 与 Jakarta EE 迁移笔记"
date: 2023-01-15 14:10:00
description: "梳理 Spring Boot 2.x 升到 3.0 的关键改动：Java 17 要求、javax 到 jakarta 的替换边界、自动配置注册、Spring Security 6、Hibernate 6 与可观测性调整，以及验证与回滚要点。"
categories:
  - 后端开发
tags:
  - Spring Boot 3
  - Java
cover: /img/covers/spring-boot-3-jakarta-migration.svg
---

把服务从 Spring Boot 2.x 升到 3.0，改 parent 版本号只是开始：编译器往往先报 `package javax.servlet does not exist`，包名改完，启动阶段还容易卡在 Spring Security 6、Hibernate 6 或自动配置注册上。迁移的工作量大头通常不在业务代码，而在依赖兼容、配置项和框架默认行为的变化。

<!-- more -->

## 升级前先算边界：Java 17 与依赖生态

Spring Boot 3.0 的最低 Java 版本是 17，底层一起升上来的还有 Spring Framework 6、Tomcat 10.1（Servlet 6.0）、Hibernate 6、Spring Security 6 和 Micrometer 1.10。如果服务还跑在 Java 8 或 11 上，先把运行环境升到 17 并跑完测试。从 2.x 直接跳到 3.0 风险较大，更稳的路径是先升到最新 2.7.x，清理废弃 API 和编译警告；Spring Security 可以先单独升到 5.8，再按迁移指引进入 6.0。

第三方依赖要逐个确认支持情况：Spring Cloud 需要用与 Boot 3 匹配的 2022.0.x 版本；接口文档从 Springfox 换到 springdoc-openapi 2.x，Springfox 没有跟进 jakarta 命名空间；MyBatis、连接池、缓存客户端等 starter 也要换到对应版本，能用 BOM 管理的尽量由 BOM 对齐。Lombok、MapStruct、QueryDSL 这类注解处理器同样要升级到支持 JDK 17 的版本。JDBC 驱动改得不多，它依赖的是 JDK 自带的 `java.sql`，和 Servlet 命名空间没有关系。

```xml
<parent>
  <groupId>org.springframework.boot</groupId>
  <artifactId>spring-boot-starter-parent</artifactId>
  <version>3.0.1</version>
  <relativePath/>
</parent>

<properties>
  <java.version>17</java.version>
</properties>

<dependency>
  <groupId>org.springdoc</groupId>
  <artifactId>springdoc-openapi-starter-webmvc-ui</artifactId>
  <version>2.0.0</version>
</dependency>
```

## javax 到 jakarta：不能无脑全局替换

Java EE 移交 Eclipse 基金会后，包名从 `javax.*` 改为 `jakarta.*`，Spring Boot 3 基于 Jakarta EE 9/10，内嵌 Tomcat 10.1 对应 Servlet 6.0。需要改的常见包包括 `javax.servlet`、`javax.validation`、`javax.persistence`、`javax.annotation`（例如 `@PostConstruct` 现在是 `jakarta.annotation`）、`javax.transaction`、`javax.inject`、`javax.ws.rs`、`javax.mail` 等。但 JDK 自带的 `javax.sql`、`javax.crypto`、`javax.net`、`javax.xml`、`javax.naming`、`javax.management`、`javax.annotation.processing` 绝对不能动，所以不要全局替换，先列出 import 再按包逐个处理：

```bash
# 先列出所有 javax.* import，人工区分 Jakarta EE 与 JDK 自带包
grep -rn '^import javax\.' src/main/java | sort -u

# 确认后按具体包替换，例如 servlet
grep -rl 'javax\.servlet' src/main/java | xargs sed -i 's/javax\.servlet/jakarta.servlet/g'
```

除了 Java 源码，还要检查 `web.xml`、校验配置文件、自定义注解处理器和代码生成模板。`javax.xml.bind` 这类不在 JDK 11+ 里的包要单独确认来源，别误当成 JDK API 改掉。依赖树里如果还残留引用 `javax.servlet` 的旧 jar，运行时可能出现 `NoClassDefFoundError` 或 `ClassCastException`，用 `mvn dependency:tree` 逐个排掉。下面是一个改完包名后的过滤器，业务逻辑没变：

```java
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;

public class TraceFilter extends OncePerRequestFilter {
    @Override
    protected void doFilterInternal(HttpServletRequest request,
                                    HttpServletResponse response,
                                    FilterChain chain) throws ServletException, IOException {
        chain.doFilter(request, response);
    }
}
```

## 配置与框架行为的变化

- 自动配置注册方式：`META-INF/spring.factories` 里的 `EnableAutoConfiguration` 条目改为 `META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports`，每行写一个自动配置类全限定名。2.7 已经引入新方式并兼容旧方式，3.0 移除了旧方式，维护内部 starter 的项目这里必改；同时兼容 2.x 和 3.x 的库可以在两边都列一份，2.7 会去重。新自动配置类推荐加 `@AutoConfiguration`，用它的 `before`/`after` 属性声明顺序。
- 路径匹配：Spring MVC 默认使用 PathPatternParser，尾斜杠匹配默认关闭，同时依赖 `/orders` 和 `/orders/` 的老接口升级后会 404，需要显式兼容或修改调用方；也可以用 `PathMatchConfigurer#setUseTrailingSlashMatch(true)` 临时恢复旧行为，但长期还是统一路由更清晰。静态资源路径规则也顺手检查一遍。
- Spring Security 6：`WebSecurityConfigurerAdapter` 已移除，`authorizeRequests()`、`antMatchers()` 换成 `authorizeHttpRequests()`、`requestMatchers()`，并推荐 lambda DSL。Security 6 还会对所有 dispatch type 应用授权，Boot 3 默认把安全过滤器配置到所有 dispatch 类型，错误页转发、内部 forward 等路径的行为可能和以前不同，相关属性是 `spring.security.filter.dispatcher-types`。升级失败卡在这里的居多，因为配置类一编译就红。
- 可观测性：Spring Cloud Sleuth 不再适用于 Boot 3，链路追踪改为 Micrometer Observation 加 Micrometer Tracing，底层可选 Brave 或 OpenTelemetry。Actuator 的 `httptrace` 端点改名为 `httpexchanges`，`HttpTraceRepository` 换成 `HttpExchangeRepository`；旧的 `WebMvcMetricsFilter` 等埋点类被移除，改由 Observation 机制统一处理，自定义的 `TagProvider`、`TagContributor` 也被废弃，改用 Observation 约定。日志 pattern 里的 MDC 字段名、日志采集解析规则和指标名称都要一起检查，否则大盘可能悄悄变空。
- Hibernate 6：很多场景会自动探测方言，手写的 `hibernate.dialect`（例如带版本后缀的旧方言类）可能失效甚至报错；部分 HQL 写法、类型映射和字段映射更严格，实体懒加载问题通常要到集成测试才暴露。Hibernate 6 生成 DDL 的默认细节也有变化，不要在生产依赖 `ddl-auto=update` 自动改表，先检查生成的 DDL 再执行。

安全配置改完后大致是这样：

```java
@Bean
SecurityFilterChain securityFilterChain(HttpSecurity http) throws Exception {
    http
        .authorizeHttpRequests(auth -> auth
            .requestMatchers("/actuator/health", "/public/**").permitAll()
            .requestMatchers("/admin/**").hasRole("ADMIN")
            .anyRequest().authenticated())
        .oauth2ResourceServer(oauth -> oauth.jwt())
        .csrf(csrf -> csrf.disable());
    return http.build();
}
```

与链路追踪和 MVC 相关的几项配置：

```yaml
spring:
  jpa:
    open-in-view: false
    properties:
      hibernate:
        format_sql: true
  mvc:
    problemdetails:
      enabled: true

management:
  tracing:
    sampling:
      probability: 0.1
```

## 验证、回滚与原生镜像

回归测试至少要覆盖：登录与鉴权链路（Security 6 最容易漏）、分页与日期序列化、统一异常返回格式（开启 `problemdetails` 后响应结构可能变化）、定时任务与异步线程池、健康检查与监控指标、错误页和 forward 场景。升级前可以把新旧版本并行跑一份流量或做影子比对，重点看错误率、延迟和数据库访问行为差异；回滚方案提前准备，别等出问题再临时想。

若考虑 GraalVM 原生镜像，Boot 3 的 AOT 支持确实是亮点，但它需要 GraalVM 22.3 及以上以及第三方库提供可达性元数据或反射配置；2023 年初并不是所有依赖都能无痛支持，业务服务不必把它作为升级前置目标。

迁移的工作量大头不在业务代码，而在依赖兼容、安全配置和框架细节。按顺序推进能少踩不少坑：先把 Java 升到 17、Boot 升到 2.7 并清掉废弃 API；再处理 javax import、自动配置文件和 Security 配置；然后用全量集成测试覆盖鉴权、路径匹配、异常格式和监控指标；最后灰度上线并准备好回滚。

## 参考文档

- [Spring Boot 3.0 Migration Guide](https://github.com/spring-projects/spring-boot/wiki/Spring-Boot-3.0-Migration-Guide)
- [Spring Boot 3.0.1 Reference — System Requirements](https://docs.spring.io/spring-boot/docs/3.0.1/reference/html/getting-started.html#getting-started.system-requirements)
- [Apache Tomcat 10 Migration Guide](https://tomcat.apache.org/migration-10.html)
- [Spring Blog — Spring Boot 3.0 Goes GA](https://spring.io/blog/2022/11/24/spring-boot-3-0-goes-ga/)
- [Spring Blog — Spring Security 5.8 and 6.0 are now GA](https://spring.io/blog/2022/11/21/spring-security-5-8-and-6-0-are-now-ga/)
