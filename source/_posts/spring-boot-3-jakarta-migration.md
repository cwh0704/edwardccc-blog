---
title: "Spring Boot 3 与 Jakarta EE 迁移笔记"
date: 2023-01-15 14:10:00
description: "记录一个后端服务从 Spring Boot 2.x 迁移到 3.0 的过程：Java 17 要求、javax 到 jakarta 的替换边界、自动配置注册变化、Spring Security 6 配置改写、Hibernate 6 与链路追踪调整，以及升级验证和回滚要点。"
categories:
  - 后端开发
tags:
  - Spring Boot 3
  - Java
cover: /img/covers/spring-boot-3-jakarta-migration.svg
---

元旦后把一个小服务升到 Spring Boot 3.0，本来以为改一下 parent 版本号就行，结果编译器先来了个下马威：`package javax.servlet does not exist`。改完包名，启动又挂在安全配置和 Hibernate 上。这次迁移踩的坑比较有代表性，趁记忆新鲜记下来，给后面几个服务的升级做参照。

<!-- more -->

## 升级前先算边界：Java 17 与依赖生态

Spring Boot 3.0 的最低 Java 版本是 17，底层一起升上来的还有 Spring Framework 6、Tomcat 10.1、Hibernate 6 和 Spring Security 6。如果服务还跑在 Java 8 或 11 上，先把运行环境升到 17 并跑完测试。从 2.x 直接跳到 3.0 风险较大，更稳的路径是先升到 2.7（最后一个 2.x 版本），清理废弃 API 和警告，再升 3.0。

第三方依赖要逐个确认支持情况：Spring Cloud 需要用与 Boot 3 匹配的 2022.0.x 版本；接口文档从 Springfox 换到 springdoc-openapi 2.x，Springfox 没有跟进 jakarta 命名空间；MyBatis、连接池、缓存客户端等 starter 也要换到对应版本，能用 BOM 管理的尽量由 BOM 对齐。JDBC 驱动本身改得不多，它依赖的是 JDK 自带的 `java.sql`，和 Servlet 命名空间没有关系。

```xml
<parent>
  <groupId>org.springframework.boot</groupId>
  <artifactId>spring-boot-starter-parent</artifactId>
  <version>3.0.2</version>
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

Java EE 移交 Eclipse 基金会后，包名从 `javax.*` 改为 `jakarta.*`，Spring Boot 3 基于 Jakarta EE 9/10。需要改的常见包包括 `javax.servlet`、`javax.validation`、`javax.persistence`、`javax.annotation`（例如 `@PostConstruct` 现在是 `jakarta.annotation`）、`javax.transaction` 等。但 JDK 自带的 `javax.sql`、`javax.crypto`、`javax.net`、`javax.xml` 绝对不能动，所以不要全局替换，先列出 import 再按包逐个处理：

```bash
# 先列出所有 javax.* import，人工区分 Jakarta EE 与 JDK 自带包
grep -rn '^import javax\.' src/main/java | sort -u

# 确认后按具体包替换，例如 servlet
grep -rl 'javax\.servlet' src/main/java | xargs sed -i 's/javax\.servlet/jakarta.servlet/g'
```

除了 Java 源码，还要检查 `web.xml`、校验配置文件、自定义注解处理器和代码生成模板。编译通过不代表没问题：依赖树里如果还残留引用 `javax.servlet` 的旧 jar，运行时可能报 `NoClassDefFoundError`，用 `mvn dependency:tree` 逐个排掉。下面是一个改完包名后的过滤器，业务逻辑没变：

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

- 自动配置注册方式：`META-INF/spring.factories` 里的 `EnableAutoConfiguration` 条目改为 `META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports`。2.7 已经引入新方式，3.0 移除了旧方式，维护内部 starter 的项目这里必改。
- 路径匹配：默认使用 PathPatternParser，尾斜杠匹配默认关闭，同时依赖 `/orders` 和 `/orders/` 的老接口升级后会 404，需要显式兼容或修改调用方；静态资源路径规则也顺手检查一遍。
- Spring Security 6：`WebSecurityConfigurerAdapter` 已移除，`authorizeRequests()`、`antMatchers()` 换成 `authorizeHttpRequests()`、`requestMatchers()`，并推荐 lambda DSL。升级失败卡在这里的居多，因为配置类一编译就红。
- 可观测性：Spring Cloud Sleuth 不再适用于 Boot 3，链路追踪改为 Micrometer Observation 加 Micrometer Tracing，底层可选 Brave 或 OpenTelemetry。日志 pattern 里的 MDC 字段名、日志采集解析规则和指标名称都要一起检查，否则大盘可能悄悄变空。
- Hibernate 6：很多场景会自动探测方言，手写的 `hibernate.dialect` 可能已过期甚至报错；部分 HQL 写法和类型映射更严格，实体懒加载与字段映射的问题通常要到集成测试才暴露。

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

## 上线前验证与边界

回归测试至少要覆盖：登录与鉴权链路（Security 6 最容易漏）、分页与日期序列化、统一异常返回格式、定时任务与异步线程池、健康检查与监控指标。若考虑 GraalVM 原生镜像，Boot 3 的 AOT 支持确实是亮点，但需要第三方库配合，2023 年初并不是所有依赖都能无痛支持，业务服务不必把它作为升级前置目标。

发布时采用灰度，新旧版本同时运行一段时间，重点看错误率、延迟和数据库访问行为差异；回滚方案提前准备，不要等出问题再临时想。整体感受是，Spring Boot 3 迁移的工作量大头不在业务代码，而在依赖兼容、安全配置和框架细节。守住几条顺序就行：先 Java 17 再升框架，先 2.7 再 3.0，先列出 javax import 再替换，先跑全量集成测试再灰度上线。
