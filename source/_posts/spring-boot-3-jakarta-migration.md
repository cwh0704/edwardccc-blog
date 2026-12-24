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

把服务从 Spring Boot 2.x 升到 3.0，改 parent 版本号只是开始：编译器往往先报 `package javax.servlet does not exist`，包名改完，启动阶段还容易卡在 Spring Security 6、Hibernate 6 或自动配置注册上。迁移的工作量主要落在依赖兼容、配置项和框架默认行为上，业务代码改动相对有限。

<!-- more -->

## 基线升级：Java 17 与依赖对齐

Spring Boot 3.0.1 要求最低运行环境为 Java 17，底层同步跨大版本升级的核心组件包括 Spring Framework 6.0、Tomcat 10.1（Servlet 6.0）、Hibernate 6.1、Spring Security 6.0 和 Micrometer 1.10。仍在 Java 8 或 11 上的服务，先把运行期和构建镜像升到 JDK 17 并跑通回归，再处理框架迁移。

跨度太大直接从 2.5/2.6 跳到 3.0 风险偏高，稳妥路线是先升到最新的 Spring Boot 2.7.x，把编译期废弃警告与配置迁移提示全部清零；权限模块复杂的服务还可以先在 2.7 下单独把 Spring Security 升到 5.8，按官方过渡期 API 改完再切入 6.0。

配置属性层面，升级期可以临时引入 `org.springframework.boot:spring-boot-properties-migrator` 依赖，在本地启动时让它自动扫描并打印已废弃或已改名的配置键。常见变动包括 `spring.redis.*` 迁至 `spring.data.redis.*`、`spring.flyway.*` 部分开关调整以及监控指标属性收拢。将所有配置修正完毕后，务必在打包上线前移除该临时依赖，避免运行期保留无谓的属性拦截开销。

外部依赖要逐项确认 Jakarta 适配版本：Spring Cloud 对应 2022.0.x（Kilburn）；接口文档组件 Springfox 已不再跟进 `jakarta.*`，需要替换为 `springdoc-openapi-starter-webmvc-ui` 2.0.x。

MyBatis Starter、连接池、Redis 客户端以及 Lombok、MapStruct、QueryDSL 等注解处理器也要一并升级到支持 JDK 17 与 Boot 3 的版本。JDBC 驱动底层只使用 JDK 内置的 `java.sql`，与 Servlet 命名空间无关，确认兼容 JDK 17 即可。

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

## javax 到 jakarta：替换边界与 OpenRewrite

Java EE 移交 Eclipse 基金会后，规范包名统一迁至 `jakarta.*`。涉及改动的常见包有 `javax.servlet`、`javax.validation`、`javax.persistence`、`javax.annotation`（`@PostConstruct`/`@PreDestroy` 等）、`javax.transaction`、`javax.inject`、`javax.ws.rs` 和 `javax.mail`。

JDK 标准库自带的 `javax.sql`、`javax.crypto`、`javax.net`、`javax.xml`、`javax.naming`、`javax.management` 和 `javax.annotation.processing` 并不属于 Jakarta EE，绝不能全局一刀切替换。小型服务可以先扫描全部 import 再分包替换，代码量大的多模块仓库更适合直接用 OpenRewrite 的官方配方批量改造源码与依赖：

```bash
# 方式一：先列出所有 javax.* import，人工核对后按指定包替换
grep -rn '^import javax\.' src/main/java | sort -u

# 方式二：使用 OpenRewrite Maven 插件批量执行 Boot 3 与 Jakarta 迁移配方
mvn -U org.openrewrite.maven:rewrite-maven-plugin:run \
  -Drewrite.recipeArtifactCoordinates=org.openrewrite.recipe:rewrite-spring:4.33.0 \
  -Drewrite.activeRecipes=org.openrewrite.java.spring.boot3.UpgradeSpringBoot_3_0
```

跑完自动配方后仍需通过 `git diff` 逐文件复核，并排查传递依赖里是否夹带引用旧包名的三方 jar。改完命名空间后的 Servlet 过滤器主体逻辑保持不变：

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

### 传递依赖残留 javax 的定位方式

即使业务代码里已经找不到一行 `import javax.servlet`，编译也能顺利通过，启动阶段依然可能因为某个二方 SDK 或旧版日志/校验组件内部引用了 `javax.servlet.Filter` 或 `javax.validation.ConstraintViolation`，导致运行时报 `NoClassDefFoundError: javax/servlet/http/HttpServletRequest` 或 `BeanCreationException`。

排查这类残留依赖可以直接用 Maven 过滤出依赖树中的全部 `javax` 坐标：

```bash
mvn dependency:tree -Dincludes=javax.*
```

排查结果里只需保留 JDK 标准扩展无关冲突的必要组件，凡是 `javax.servlet-api`、`javax.validation:validation-api`、`javax.persistence-api` 等旧规范包，都要定位到引入它的上层 Starter 并升级或排除替换。

## Hibernate 6 不兼容改动与实操修复

很多服务在升级完包名后能够顺利编译，但在执行集成测试或写库时接连撞上 Hibernate 6.1 的破坏性变更，其中三类问题最集中。

### 主键策略 GenerationType.AUTO 的序列变化

Hibernate 5 默认让所有使用 `GenerationType.AUTO` 的实体共用一张全局 `hibernate_sequence`（步长 1）。Hibernate 6 改为按实体独立生成 `<entity_name>_SEQ` 序列，且默认步长（`allocationSize`）调整为 `50`。

在不支持原生序列的 MySQL 上，Hibernate 6 还会尝试查找或创建名为 `<table_name>_seq` 的序列表，老库升级后一执行插入就会报 `Table 'db.orders_seq' doesn't exist`。

如果数据库表实际使用自增主键，直接把实体声明改成显式 `GenerationType.IDENTITY` 最干净；若历史表确实依赖旧全局序列，可以配置 `spring.jpa.properties.hibernate.id.db_structure_naming_strategy=legacy`，或在 `@SequenceGenerator` 上显式指定序列名与 `allocationSize = 1`。

实体字段上的注解写法也有同步变化：Hibernate 5 里常见的 `@Type(type = "com.example.JsonMapUserType")` 字符串写法在 Hibernate 6 中已被移除，必须改成强类型的 `@Type(JsonMapUserType.class)`。

开启 `spring.jpa.hibernate.ddl-auto=validate` 的服务还常遇到布尔列（`BIT` 与 `TINYINT`）或枚举列类型校验收紧的报错。升级前应在测试库用真实表结构跑一遍启动校验，切忌在生产环境依赖 `ddl-auto=update` 自动改表。

### 自定义 UserType 接口签名重构

Hibernate 6 重写了类型系统，旧版自定义 `UserType` 接口几乎无法直接编译通过：返回 SQL 类型的方法从 `int[] sqlTypes()` 改为单列 `int getSqlType()`；读取结果集的方法从按列名数组取值的 `nullSafeGet(ResultSet rs, String[] names, ...)` 改为按列序号取值的 `nullSafeGet(ResultSet rs, int position, ...)`：

```java
public class JsonMapUserType implements UserType<Map<String, Object>> {
    private static final ObjectMapper MAPPER = new ObjectMapper();

    @Override
    public int getSqlType() {
        return SqlTypes.VARCHAR; // 替代 Hibernate 5 的 int[] sqlTypes()
    }

    @Override
    public Class<Map<String, Object>> returnedClass() {
        return (Class<Map<String, Object>>) (Class<?>) Map.class;
    }

    @Override
    public Map<String, Object> nullSafeGet(ResultSet rs, int position,
            SharedSessionContractImplementor session, Object owner) throws SQLException {
        String raw = rs.getString(position); // 按位置索引读取，不再传 String[] names
        if (raw == null) return null;
        try {
            return MAPPER.readValue(raw, new TypeReference<>() {});
        } catch (IOException e) {
            throw new IllegalArgumentException("JSON parse failed", e);
        }
    }

    @Override
    public void nullSafeSet(PreparedStatement st, Map<String, Object> value, int index,
            SharedSessionContractImplementor session) throws SQLException {
        if (value == null) {
            st.setNull(index, Types.VARCHAR);
        } else {
            try {
                st.setString(index, MAPPER.writeValueAsString(value));
            } catch (JsonProcessingException e) {
                throw new IllegalArgumentException("JSON serialize failed", e);
            }
        }
    }
    @Override
    public boolean equals(Map<String, Object> x, Map<String, Object> y) { return Objects.equals(x, y); }

    @Override
    public int hashCode(Map<String, Object> x) { return Objects.hashCode(x); }

    @Override
    public Map<String, Object> deepCopy(Map<String, Object> value) {
        return value == null ? null : new HashMap<>(value);
    }

    @Override
    public boolean isMutable() { return true; }

    @Override
    public Serializable disassemble(Map<String, Object> value) { return (Serializable) deepCopy(value); }

    @Override
    public Map<String, Object> assemble(Serializable cached, Object owner) {
        return deepCopy((Map<String, Object>) cached);
    }
}
```

### HQL 严格类型检查与方言自动探测

Hibernate 6 启用了全新的 SQM（Semantic Query Model）解析器，对 HQL/JPQL 中的隐式类型转换不再宽容。在 Hibernate 5 里能糊弄过去的写法，升级后会在启动或查询期直接报错：

```text
-- 历史 HQL（u.id 为 Long，却和字符串字面量比较）
SELECT u FROM User u WHERE u.id = '1001'

-- Hibernate 6.1 启动期校验报错（本地测试复现输出）
org.hibernate.query.SemanticException: Cannot compare left expression of type 'java.lang.Long' with right expression of type 'java.lang.String'
```

自定义 SQL 函数也从继承 `Dialect` 构造函数注册改为通过 SPI 实现 `FunctionContributor`。此外，Hibernate 6 会根据 JDBC 元数据自动识别数据库版本，原本手写在配置里的 `org.hibernate.dialect.MySQL57Dialect` 或 `MySQL8Dialect` 均已废弃，直接删掉或统一指向 `org.hibernate.dialect.MySQLDialect` 即可。

## Micrometer Observation 替代 Sleuth

Spring Cloud Sleuth 不再支持 Spring Boot 3，官方把度量指标与分布式链路追踪统一收口到 Micrometer Observation 抽象层，底层追踪实现可以通过桥接器自由选择 Brave 或 OpenTelemetry。

### 依赖配置与日志 MDC 透传

以沿用 Zipkin 体系的 Brave 桥接为例，在 `pom.xml` 中替换掉原 Sleuth 依赖：

```xml
<dependency>
  <groupId>org.springframework.boot</groupId>
  <artifactId>spring-boot-starter-actuator</artifactId>
</dependency>
<dependency>
  <groupId>io.micrometer</groupId>
  <artifactId>micrometer-tracing-bridge-brave</artifactId>
</dependency>
<dependency>
  <groupId>io.zipkin.reporter2</groupId>
  <artifactId>zipkin-reporter-brave</artifactId>
</dependency>
```

迁移中最容易踩空的细节是日志里的 `traceId` 与 `spanId` 消失了。以前 Sleuth 会自动改写默认日志格式注入 MDC，而 Spring Boot 3.0 不会默认改动日志 pattern，必须在 `application.yml` 中显式配置 `logging.pattern.level`：

```yaml
spring:
  application:
    name: order-service
  mvc:
    problemdetails:
      enabled: false   # 仅在调用方接受 RFC 7807 ProblemDetail 时再开启

logging:
  pattern:
    level: "%5p [${spring.application.name:},%X{traceId:-},%X{spanId:-}]"

management:
  tracing:
    sampling:
      probability: 0.1
```

配置生效后，在本地启动服务并发起一次 HTTP 请求，控制台即可重新看到标准 MDC 透传格式：

```text
2023-01-15T11:24:08.412+08:00  INFO [order-service,63c37198f4a209b1c8e21a3094d10f12,c8e21a3094d10f12] 18422 --- [nio-8080-exec-1] c.e.order.OrderController : create order id=1001
```

### 自定义业务 Observation 埋点

旧版 Sleuth 的自定义 Span 或 `WebMvcMetricsFilter`、`TagProvider` 均已移除，业务关键链路可以直接注入 `ObservationRegistry` 同时产出一份 Timer 指标和一条 Trace Span：

```java
@Service
public class PaymentService {
    private final ObservationRegistry observationRegistry;

    public PaymentService(ObservationRegistry observationRegistry) {
        this.observationRegistry = observationRegistry;
    }

    public Receipt pay(String channel, long orderId) {
        return Observation.createNotStarted("order.pay", observationRegistry)
                .lowCardinalityKeyValue("channel", channel)
                .highCardinalityKeyValue("order.id", String.valueOf(orderId))
                .observe(() -> executeCharge(channel, orderId));
    }
}
```

写自定义 `Observation` 时要分清低基数与高基数标签的边界。`lowCardinalityKeyValue`（例如支付渠道 `channel`）会同时写入 Prometheus 指标标签和链路 Span，适合有限枚举值；`highCardinalityKeyValue`（例如 `order.id`、`user.id`）只挂在 Trace Span 上，不会进入指标维度，能避免时序库因为高基数标签发生时间序列爆炸。

Actuator 端点方面，`httptrace` 已更名为 `httpexchanges`，对应的存储接口也由 `HttpTraceRepository` 变为 `HttpExchangeRepository`，监控告警和大盘查询语句要一并更新。

## 老 Starter 失效排查、Security 6 与验证清单

除了 ORM 与链路追踪，启动期最常遇到的问题来自内部自研 Starter 悄悄不生效、安全配置报错以及 URL 尾斜杠返回 404。

### AutoConfiguration.imports 迁移与调试报告

Spring Boot 3.0 彻底移除了从 `META-INF/spring.factories` 读取 `EnableAutoConfiguration` 的机制。所有自动配置类必须注册到新路径 `META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports`，格式变为每行一个全限定类名，不再写键值对和反斜杠换行：

```text
# src/main/resources/META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports
com.example.starter.audit.AuditAutoConfiguration
com.example.starter.idempotent.IdempotentAutoConfiguration
```

新自动配置类统一加上 `@AutoConfiguration` 注解，用 `before`、`after` 属性控制加载顺序。如果需要同时兼容 Boot 2.7 与 3.0，可以在两份文件里同时声明，2.7 会自动去重。启动后若发现内部 Starter 的 Bean 缺失，加上 `--debug` 参数查看控制台打印的 `CONDITIONS EVALUATION REPORT`（本地启动验证样例）：

```text
============================
CONDITIONS EVALUATION REPORT
============================

Positive matches:
-----------------
   AuditAutoConfiguration matched:
      - @ConditionalOnClass found required class 'com.example.starter.audit.AuditClient' (OnClassCondition)
```

如果报告的 Positive、Negative 和 Unconditional 列表里都搜不到该类，八成说明依赖 jar 里的配置还留在旧 `spring.factories` 中，压根没有进入加载流程。

### Security 6 与尾斜杠路由变化

Spring Security 6 移除了 `WebSecurityConfigurerAdapter`，`authorizeRequests()` 与 `antMatchers()` 全部替换为 `authorizeHttpRequests()` 与 `requestMatchers()`。

方法级权限注解也同步演进，`@EnableGlobalMethodSecurity` 已废弃，改为 `@EnableMethodSecurity`，默认即开启 `@PreAuthorize` 与 `@PostAuthorize`，无需再手写开关参数。

另一个容易踩空的默认变化是：Security 6 默认会对 `FORWARD`、`ERROR` 等所有 DispatcherType 执行授权校验。如果升级后原本正常的统一错误页转发突然变成 401 或 403，需要在 `SecurityFilterChain` 中显式放行 `/error`，或核对 `spring.security.filter.dispatcher-types` 配置：

```java
@Bean
SecurityFilterChain securityFilterChain(HttpSecurity http) throws Exception {
    http
        .authorizeHttpRequests(auth -> auth
            .requestMatchers("/actuator/health", "/error", "/public/**").permitAll()
            .requestMatchers("/admin/**").hasRole("ADMIN")
            .anyRequest().authenticated())
        .oauth2ResourceServer(oauth -> oauth.jwt())
        .csrf(csrf -> csrf.disable());
    return http.build();
}
```

Spring MVC 6 默认关闭了尾斜杠匹配，原本 `/orders` 与 `/orders/` 通吃的接口升级后后者会直接返回 404。长期方案是统一调用方路径或在 Controller 上双路径兼容，紧急过渡期可在 `WebMvcConfigurer` 里临时调用 `PathMatchConfigurer#setUseTrailingSlashMatch(true)`。

异常响应格式也要提前和调用方对齐。Spring Boot 3.0 新增了对 RFC 7807 `ProblemDetail` 的原生支持，开启 `spring.mvc.problemdetails.enabled=true` 后，框架异常会返回包含 `type`、`title`、`status`、`detail` 的标准结构。

如果网关或前端解析依赖历史统一的 `{code, message, data}` 包装体，贸然开启会直接破坏客户端反序列化逻辑，保持默认关闭并沿用自定义 `@RestControllerAdvice` 更为稳妥。

### 升级前后回归验证清单

灰度发布前按固定清单逐项压实回归，同时备好回滚到 2.7 镜像的应急开关：

| 检查模块 | 迁移前需核对 | 迁移后必测项 |
| :--- | :--- | :--- |
| 构建与依赖 | JDK 17、BOM 对齐、清理 2.7 废弃警告 | `mvn dependency:tree` 无旧 `javax.servlet` 残留 |
| 自动配置 | 自研 Starter 迁至 `AutoConfiguration.imports` | `--debug` 条件报告命中全部预期配置类 |
| 安全与路由 | Security 5.8 过渡、梳理带尾斜杠的老调用方 | 匿名接口、JWT 鉴权、`/error` 转发与尾斜杠路径 |
| JPA / Hibernate 6 | 核对主键策略、自定义 `UserType` 与 HQL 参数类型 | 新增写库序列无报错、复杂查询与分页 SQL 结果一致 |
| 可观测性 | 替换 Sleuth、配齐 `logging.pattern.level` | 日志出现 `traceId`/`spanId`、`/actuator/prometheus` 指标不断流 |

至于 Spring Boot 3 带来的 AOT 与 GraalVM 22.3+ 原生镜像支持，2023 年初仍有不少三方库缺少完整反射可达性元数据，常规业务服务不必把原生编译绑进这次大版本迁移里，先把 JVM 模式下的升级稳稳跑通再单独评估更划算。

## 参考文档

- [Spring Boot 3.0 Migration Guide](https://github.com/spring-projects/spring-boot/wiki/Spring-Boot-3.0-Migration-Guide)
- [Spring Boot 3.0.1 Reference — System Requirements](https://docs.spring.io/spring-boot/docs/3.0.1/reference/html/getting-started.html#getting-started.system-requirements)
- [Apache Tomcat 10 Migration Guide](https://tomcat.apache.org/migration-10.html)
- [Spring Blog — Spring Boot 3.0 Goes GA](https://spring.io/blog/2022/11/24/spring-boot-3-0-goes-ga/)
- [Spring Blog — Spring Security 5.8 and 6.0 are now GA](https://spring.io/blog/2022/11/21/spring-security-5-8-and-6-0-are-now-ga/)
