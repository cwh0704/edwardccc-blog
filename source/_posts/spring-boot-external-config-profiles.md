---
title: "Spring Boot 2.x 配置外置与 Profile 实践"
date: 2019-09-20 21:13:00
description: "梳理 Spring Boot 2.x 的配置加载顺序与覆盖规则，讲清外置文件、多环境 Profile、配置中心刷新边界和敏感信息管理。"
categories:
  - 后端开发
tags:
  - Spring Boot
  - 配置
cover: /img/covers/spring-boot-external-config-profiles.svg
---

本地开发一切正常，打成 jar 放到测试环境后却连上了开发库。一种常见原因是 jar 内的 `application.yml` 里写了 `spring.profiles.active: dev`，而启动脚本用 `spring.config.location` 指定了外置目录：这个参数会替换默认搜索位置，classpath 下的默认配置不再加载，profile 没按预期生效，数据库地址也就用了错的。配置外置看起来只是把 yml 挪个位置，麻烦的是“谁覆盖谁”和“哪个环境加载哪份文件”。

<!-- more -->

## 外置文件放在哪，谁覆盖谁

Spring Boot 2.x 的属性源优先级从高到低大致是：命令行参数、`SPRING_APPLICATION_JSON`、Servlet 上下文参数、JNDI、Java 系统属性、操作系统环境变量、外置的 `application-{profile}` 文件、包内的 `application-{profile}` 文件、外置的 `application` 文件、包内的 `application` 文件、`@PropertySource`、默认属性。排错时最常打交道的是这条顺序：

1. 外置 `application-{profile}.yml`
2. 包内 `application-{profile}.yml`
3. 外置 `application.yml`
4. 包内 `application.yml`

profile 专属文件总是覆盖同名非专属文件，不管它在 jar 内还是 jar 外；同时激活多个 profile 时，后激活的配置覆盖先激活的。

默认搜索位置按优先级从高到低是 `file:./config/`、`file:./`、`classpath:/config/`、`classpath:/`。这是按位置分的优先级，和上面的属性源顺序叠在一起看：外置目录里的文件整体比 jar 内优先，但外置的 `application-{profile}.yml` 仍然会覆盖外置的 `application.yml`。

`spring.config.location` 会替换默认位置。如果它指向目录，目录要以 `/` 结尾，运行时会在目录下拼接 `application` 和 profile 文件名；如果直接指向具体文件，这个文件没有 profile 变体，但仍会被 profile 专属属性覆盖。只想追加一个目录、保留 jar 内的默认配置时，用 `spring.config.additional-location`，它追加的位置会排在默认位置之前参与覆盖。

```bash
# 在默认位置之外追加 /opt/app/config/，并激活 prod
java -jar app.jar \
  --spring.config.additional-location=file:/opt/app/config/ \
  --spring.profiles.active=prod
```

如果 `/opt/app/config/` 下同时放了 `application.yml` 和 `application-prod.yml`，启动时后者的键覆盖前者，两者又都覆盖 jar 内的同名配置。环境变量和命令行参数比所有配置文件都高，密码这类不想落盘的值可以走 `SPRING_DATASOURCE_PASSWORD`，不需要写进任何 yml。

## 按环境拆分配置文件

常见的分层是：jar 内只放不随环境变化的默认值和应用名；按环境拆 `application-dev.yml`、`application-test.yml`、`application-prod.yml`，放连接地址、线程池大小、开关；密码和密钥通过环境变量或配置中心注入。仓库里的示例配置用占位符给出非敏感默认值，敏感项不给默认值，缺失时启动即失败，比悄悄连到本地库更安全：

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

`spring.profiles.include` 用来无条件追加 profile，适合把公共配置抽成 `common`。在 2.1 里它甚至可以写在 profile 专属的文档中，例如 `---` 分隔的文档里先写 `spring.profiles: prod`，再用 `spring.profiles.include` 追加热点公共 profile，效果是只要激活了 prod 就会把列出的 profile 一并激活。这跟 `spring.profiles.active` 的“替换”语义不同，排查 profile 列表时留意启动日志里最终生效的 profile 集合。

Profile 不只用来切配置文件，也可以控制 Bean 是否注册：`@Profile("prod")` 的定时任务或 Mock Client 只在对应环境装配。运行期需要动态调整的业务开关不要靠 profile 切换，改一次要重启，应该走配置中心。

## 类型安全配置与动态刷新

`@Value("${app.payment.timeout}")` 写起来直接，但字段多了会散落在各处，也不方便统一校验。一组配置更适合用 `@ConfigurationProperties` 绑定到对象，支持松散绑定和 JSR-303 校验（Boot 2.1 的 web starter 自带 Hibernate Validator，非 web 工程需要自己引校验实现）：

```java
@Component
@Validated
@ConfigurationProperties(prefix = "app.payment")
public class PaymentProperties {
    @NotNull
    private Duration timeout = Duration.ofSeconds(3);
    @Min(0) @Max(5)
    private int retryTimes = 2;

    public Duration getTimeout() { return timeout; }
    public void setTimeout(Duration timeout) { this.timeout = timeout; }
    public int getRetryTimes() { return retryTimes; }
    public void setRetryTimes(int retryTimes) { this.retryTimes = retryTimes; }
}
```

有了这个类，yml 里写 `timeout: 3s`、`retry-times: 2` 能绑定到 `timeout` 和 `retryTimes`。用环境变量覆盖时容易写错：按 Spring Boot 的规则，点换成下划线、去掉连字符、转大写，所以 `retry-times` 对应的环境变量是 `APP_PAYMENT_RETRYTIMES`；如果写成 `APP_PAYMENT_RETRY_TIMES`，下划线会被当成路径分隔符解析成 `retry.times`，绑定不上，启动时也不会报错，值就是默认值。`@Value` 只做精确的占位符匹配，不做这种松散转换，这也是配置项多起来后更推荐 `@ConfigurationProperties` 的原因之一。

接入配置中心（比如 Nacos 或 Apollo）后，远程配置会作为高优先级属性源进入 Environment，默认覆盖本地 `application.yml` 的同名键。动态刷新要分清楚三层：普通单例 Bean 里 `@Value` 注入的字段不会自动更新，必须把这个 Bean 放进 `@RefreshScope`；`@ConfigurationProperties` 的 Bean 在 Spring Cloud 下会随 `EnvironmentChangeEvent` 自动重新绑定，简单的属性对象不需要额外加 `@RefreshScope`；更麻烦的是已经初始化好的组件，比如 Hikari 连接池、线程池、Netty 客户端，属性值变了它们也不会自己重建，需要监听变更事件或通过 `@RefreshScope` 延迟重建，但连接池重建会丢掉旧连接，生产上要谨慎。

日志级别、限流阈值、业务开关适合动态刷新；数据源连接串、队列名称这类影响运行中连接和线程的参数，通常选择改完重启或走专门的动态路由方案。

## 敏感信息与线上排错

密码、Token、私钥不要提交到 Git，测试环境的也不行。常见做法是环境变量、权限为 `chmod 600` 的启动配置文件，或配置中心的加密配置。命令行参数虽然优先级高，但会出现在进程列表里，不适合传密码；用环境变量或受限权限的文件更稳妥。

Actuator 的 `/actuator/env` 能列出每个属性来自哪个 PropertySource、最终取值是什么，排查优先级很方便；敏感键会做脱敏处理，但生产环境仍不要暴露，至少把暴露端点收紧为：

```yaml
management:
  endpoints:
    web:
      exposure:
        include: health,info
```

启动时加 `--debug` 会打印自动配置条件评估报告，并把核心日志开到 debug；如果只想确认加载了哪些配置文件，可以单独把 `org.springframework.boot.context.config` 设为 DEBUG，启动日志会把每个候选位置和加载结果列出来。占位符没解析时会抛 `Could not resolve placeholder`，先看启动日志里生效的 profile 和加载位置，再核对键名与拼写。

排查配置问题时，先确认启动日志里实际加载的位置和 profile，再看 `/actuator/env` 里每个键的来源，多数覆盖问题在这一步就能定位。团队里常见的问题很少出在记不住顺序，多半是把环境相关的值全堆在一个 yml 里，出了事无从对照。

## 参考文档

- [Spring Boot 2.1.x Reference — Externalized Configuration](https://docs.spring.io/spring-boot/docs/2.1.x/reference/html/boot-features-external-config.html)
- [Spring Boot 2.1.x Reference — Profiles](https://docs.spring.io/spring-boot/docs/2.1.x/reference/html/boot-features-profiles.html)
- [Spring Boot 2.1.x How-to — Properties and Configuration](https://docs.spring.io/spring-boot/docs/2.1.x/reference/html/howto-properties-and-configuration.html)
- [Piotr's TechBlog — A Magic Around Spring Boot Externalized Configuration](https://piotrminkowski.com/2019/03/11/a-magic-around-spring-boot-externalized-configuration/)
