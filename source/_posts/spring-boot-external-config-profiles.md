---
title: "Spring Boot 2.x 配置外置与 Profile 实践"
date: 2019-09-20 21:13:00
description: "梳理 Spring Boot 2.x 的配置加载顺序与覆盖规则，讲清外置文件、多环境 Profile 组织、配置中心动态刷新以及敏感信息管理的常见坑点。"
categories:
  - 后端开发
tags:
  - Spring Boot
  - 配置
cover: /img/covers/spring-boot-external-config-profiles.svg
---

本地开发一切正常，打成 jar 丢到测试环境后却连上了开发库。排查发现 jar 里的 `application.yml` 写了 `spring.profiles.active: dev`，运维在启动脚本里用 `spring.config.location` 指定的外置目录又把 classpath 下的默认配置整个替换掉了，结果 profile 没生效、数据库地址也用了错的。配置外置看起来只是把 yml 挪个位置，实际难点全在“谁覆盖谁”和“什么环境下加载什么”。

<!-- more -->

## 配置的加载位置与优先级

Spring Boot 2.x 的配置来源很多，优先级从高到低大致是：命令行参数、`SPRING_APPLICATION_JSON`、Servlet 上下文参数、JNDI、Java 系统属性、操作系统环境变量、`application-{profile}` 外部文件、`application-{profile}` 包内文件、`application` 外部文件、`application` 包内文件、`@PropertySource`、默认属性。实际排错时最需要记住的是这四行：

1. 外置的 `application-{profile}.yml` 优先级最高；
2. 其次是包内的 `application-{profile}.yml`；
3. 再次是外置的 `application.yml`；
4. 最后是包内的 `application.yml`。

默认会从 `classpath:/`、`classpath:/config/`、`file:./`、`file:./config/` 四个位置找配置。外部目录可用 `spring.config.location` 指定，但它会替换默认位置；如果只是想追加一个目录、保留 jar 内的默认配置，用 `spring.config.additional-location`，路径结尾要带 `/`，否则会被当成文件名处理。

```bash
# 追加外置配置目录，并指定 profile
java -jar app.jar \
  --spring.config.additional-location=file:/opt/app/config/ \
  --spring.profiles.active=prod
```

如果外部配置目录下同时放了 `application.yml` 和 `application-prod.yml`，启动时后者的键会覆盖前者，而且都会比 jar 内的同名文件优先。环境变量和命令行参数又比所有配置文件都高，所以密码这类不想落盘的值可以走 `SPRING_DATASOURCE_PASSWORD`，不需要写进任何 yml。

## 多环境怎么组织

我习惯把配置分成三层：jar 内只放不随环境变化的默认值和应用名；按环境差异拆分 `application-dev.yml`、`application-test.yml`、`application-prod.yml`，放连接地址、线程池大小、开关；真正敏感的密码和密钥通过环境变量或配置中心注入。仓库里的示例配置用占位符给出默认值：

```yaml
spring:
  application:
    name: order-service
  datasource:
    url: jdbc:mysql://${DB_HOST:127.0.0.1}:${DB_PORT:3306}/orders?useUnicode=true&characterEncoding=utf8
    username: ${DB_USER:order_app}
    password: ${DB_PASSWORD}
  profiles:
    include: common

app:
  payment:
    timeout: 3s
    retry-times: 2
```

`spring.profiles.include` 在 2.1 里只能写在非 profile 专属的文档中，用来引入公共 profile。多文档 yml 用 `---` 分隔时，2.1 的写法是 `spring.profiles: prod`，每个文档可以单独声明激活条件，排查加载问题时可以对照启动日志确认哪一段生效。

Profile 不只用来切配置文件，也可以控制 Bean 是否注册：`@Profile("prod")` 的定时任务或 Mock Client 只在对应环境装配。但不要用它做业务开关，运行期动态调整的开关应该走配置中心，否则改个值还得重启。

## 类型安全配置与动态刷新

`@Value("${app.payment.timeout}")` 写起来直接，但字段多了之后散落在各处，也不方便做校验。中大型项目更适合用 `@ConfigurationProperties` 把一组配置绑定到对象上，支持松散绑定和 JSR-303 校验：

```java
@Component
@Validated
@ConfigurationProperties(prefix = "app.payment")
public class PaymentProperties {
    @NotNull
    private Duration timeout = Duration.ofSeconds(3);
    @Min(0) @Max(5)
    private int retryTimes = 2;
    // getter / setter 省略
}
```

有了这个类，yml 里写 `timeout: 3s`、`retry-times: 2` 能自动绑定到 `timeout` 和 `retryTimes`；环境变量写成 `APP_PAYMENT_TIMEOUT` 或 `APP_PAYMENT_RETRY_TIMES` 同样能识别。`@Value` 的占位符匹配更严格，遇到连字符和驼峰转换时容易对不上，这是踩过的一个小坑。

接入配置中心（比如 Nacos 或 Apollo）后，远程配置的优先级通常高于本地 `application.yml`，本地的同名键会被覆盖。这里最大的误区是以为改完配置所有 Bean 都会自动生效：`@ConfigurationProperties` 的 Bean 和 `@Value` 注入的字段默认不会刷新，需要加 `@RefreshScope`（或配置中心对应的刷新机制），而且连接池、线程池这类组件即便值变了也不会自己重建，业务代码要监听变更事件处理。日志级别、限流阈值这类适合动态刷新，数据源连接串最好是改完重启或走专门的动态数据源。

## 敏感信息与线上排错

第一，密码、Token、私钥不要提交到 Git，测试环境的也不行。用环境变量、启动参数文件（注意权限 `chmod 600`）或配置中心的加密配置。第二，Actuator 的 `/actuator/env` 能看到生效的配置来源，排查优先级很方便，但生产环境不要暴露，至少收紧为：

```yaml
management:
  endpoints:
    web:
      exposure:
        include: health,info
```

第三，启动时加 `--debug` 可以看到配置加载报告，或者在启动日志里确认当前激活的 profile 和配置文件位置，能省掉很多“为什么读的不是我的文件”的争论。第四，占位符没解析时会抛出 `Could not resolve placeholder`，往往是因为 profile 切错了或者外置目录里少了某个文件，先看启动日志里加载了哪些 location，再核对键名。

配置管理的目标不是把所有东西塞进一个 yml，而是让“什么环境用哪份配置、哪一层能覆盖哪一层”一眼可查。能保证这一点，比记住所有优先级条目更重要。
