---
title: "Spring Boot 自动配置：从 @EnableAutoConfiguration 说起"
date: 2018-02-14 21:09:00
description: "拆解 @SpringBootApplication 背后的自动配置流程，说明 spring.factories 加载、条件注解判断和 starter 的组成，并手写一个自定义自动配置，分析常见覆盖失败与排查方式。"
categories:
  - 后端开发
tags:
  - Spring Boot
  - Java
cover: /img/covers/spring-boot-autoconfiguration.svg
---

新建工程只引入一个 `spring-boot-starter-web`，启动后 Tomcat 监听 8080，Jackson 的消息转换器也已经就绪；加上 JDBC 相关依赖并写好连接信息，数据源同样自动出现。方便归方便，可一旦自己定义的 Bean 没生效，或者两个自动配置类互相依赖顺序，排查起来就有些费劲。以 Spring Boot 1.5.x 为例，从 `@SpringBootApplication` 入口开始看，可以弄清条件注解和 `spring.factories` 各自做了什么，最后手写一个能用的 starter。

<!-- more -->

## @SpringBootApplication 的组成

`@SpringBootApplication` 是三个注解的组合：`@SpringBootConfiguration` 本身就是 `@Configuration`，`@ComponentScan` 扫描启动类所在包及子包，`@EnableAutoConfiguration` 是自动配置的开关。这也是启动类要放在根包的原因，放得太深会导致业务组件扫描不到。

```java
@Target(ElementType.TYPE)
@Retention(RetentionPolicy.RUNTIME)
@Documented
@Inherited
@SpringBootConfiguration
@EnableAutoConfiguration
@ComponentScan(excludeFilters = {
    @Filter(type = FilterType.CUSTOM, classes = TypeExcludeFilter.class),
    @Filter(type = FilterType.CUSTOM, classes = AutoConfigurationExcludeFilter.class)
})
public @interface SpringBootApplication {
    // 还定义了 exclude、excludeName 等属性，用于排除自动配置
}
```

`@EnableAutoConfiguration` 通过 `@Import` 导入一个 `ImportSelector`。1.5 中注解上写的是 `EnableAutoConfigurationImportSelector`，它已经被标记为废弃，实际逻辑继承自 `AutoConfigurationImportSelector`；两者都实现 `DeferredImportSelector`，因此自动配置类会在所有普通用户配置类处理完之后才注册。选择器的核心逻辑是调用 `SpringFactoriesLoader.loadFactoryNames(EnableAutoConfiguration.class, classLoader)`，扫描类路径下所有 jar 的 `META-INF/spring.factories`，收集以 `org.springframework.boot.autoconfigure.EnableAutoConfiguration` 为 key 的类名，去重、移除 exclude 的类，再结合 `@AutoConfigureOrder`、`@AutoConfigureBefore`、`@AutoConfigureAfter` 和 `spring-autoconfigure-metadata.properties` 中的元数据排序，随后把这些类当作普通 `@Configuration` 注册进容器。自动配置没有黑魔法，无非是一批带条件的配置类被批量发现、排序后注册。

`spring.factories` 的内容很直接，等号后面是反斜杠续行的类名列表：

```properties
org.springframework.boot.autoconfigure.EnableAutoConfiguration=\
org.springframework.boot.autoconfigure.web.WebMvcAutoConfiguration,\
org.springframework.boot.autoconfigure.jdbc.DataSourceAutoConfiguration
```

## 条件注解与 Bean 的覆盖顺序

如果这些配置类无条件生效，每个应用都会被塞进所有数据源、消息队列和模板引擎。决定装配与否的是条件注解，它们基于 `@Conditional` 扩展而来，常见的有：

- `@ConditionalOnClass` / `@ConditionalOnMissingClass`：类路径是否存在指定类；
- `@ConditionalOnBean` / `@ConditionalOnMissingBean`：容器里是否已有某类型的 Bean；
- `@ConditionalOnProperty`：配置项是否存在、值是否匹配；
- `@ConditionalOnWebApplication` / `@ConditionalOnNotWebApplication`：是否 Web 环境；
- `@ConditionalOnResource`、`@ConditionalOnJava`、`@ConditionalOnExpression`：资源、Java 版本或 SpEL 表达式条件。

以数据源自动配置为例，它先检查类路径上是否有 `DataSource` 等类，再通过嵌套配置类按连接池类型分别判断，并且只在容器里没有用户自定义 `DataSource` 时才创建默认数据源。用户定义的 `@Configuration` 和 `@Bean` 会先于自动配置注册，所以 `@ConditionalOnMissingBean` 能让应用代码覆盖自动配置，这是整套退让机制的基础。这里有一处顺序依赖：`@ConditionalOnBean` 或 `@ConditionalOnMissingBean` 只能看到在它之前已经注册的 Bean，如果两个自动配置类之间没有声明先后关系，其中一个依赖另一个产生的 Bean 是否存在，结果就可能随加载顺序变化，需要配合 `@AutoConfigureAfter` / `@AutoConfigureBefore` 明确顺序。

## 手写一个自动配置与 starter

假设要封装一个短信客户端，希望引入 jar 后在配置文件里写上 `sms.endpoint` 和 `sms.access-key`，再打开 `sms.enabled=true` 就能直接注入 `SmsClient`。先定义属性类和自动配置类：

```java
@ConfigurationProperties(prefix = "sms")
public class SmsProperties {
    private boolean enabled = false;
    private String endpoint;
    private String accessKey;

    public boolean isEnabled() { return enabled; }
    public void setEnabled(boolean enabled) { this.enabled = enabled; }
    public String getEndpoint() { return endpoint; }
    public void setEndpoint(String endpoint) { this.endpoint = endpoint; }
    public String getAccessKey() { return accessKey; }
    public void setAccessKey(String accessKey) { this.accessKey = accessKey; }
}

@Configuration
@ConditionalOnClass(SmsClient.class)
@EnableConfigurationProperties(SmsProperties.class)
public class SmsAutoConfiguration {

    @Bean
    @ConditionalOnMissingBean
    @ConditionalOnProperty(prefix = "sms", name = "enabled", havingValue = "true")
    public SmsClient smsClient(SmsProperties properties) {
        return new SmsClient(properties.getEndpoint(), properties.getAccessKey());
    }
}
```

然后在 `src/main/resources/META-INF/spring.factories` 中登记：

```properties
org.springframework.boot.autoconfigure.EnableAutoConfiguration=\
com.example.sms.autoconfigure.SmsAutoConfiguration
```

工程通常拆成两个模块：`sms-spring-boot-autoconfigure` 放配置类和客户端依赖，`sms-spring-boot-starter` 是一个只做依赖聚合的空模块，引用自动配置模块和第三方客户端。第三方客户端在自动配置模块里标成 `optional`，用户没有引入底层库时 `@ConditionalOnClass` 能让配置安全跳过。注意把 `@ConditionalOnClass` 放在类级别时，Spring Boot 通过 ASM 读取注解元数据，不要求目标类已经加载；如果条件写在 `@Bean` 方法上而方法签名引用了缺失的类，JVM 解析方法时仍可能抛 `NoClassDefFoundError`，更稳妥的做法是把相关方法拆到独立的嵌套配置类，把 `@ConditionalOnClass` 留在外层类级别。再加一个 `spring-boot-configuration-processor` 依赖，编译时会生成配置元数据，IDE 里写配置项能自动提示。

## 自动配置未生效的排查

自动配置不生效时，先打开调试开关：启动参数加 `--debug`，或者在 `application.properties` 里设置 `debug=true`。启动日志会打印 condition evaluation report，分为 Positive matches、Negative matches、Exclusions、Unconditional classes 几部分，能直接看到某个自动配置类为什么没匹配：缺类、属性不匹配，还是容器里已经存在同类型 Bean。临时排除某个自动配置可以用 `@SpringBootApplication(exclude = DataSourceAutoConfiguration.class)` 或配置 `spring.autoconfigure.exclude`。

其他常见问题包括：`spring.factories` 的 key 拼错或者文件不在 `META-INF` 下，导致类根本没被发现；自己写的自动配置类没有登记到 `spring.factories`，却恰好位于启动类扫描的包下，会被当成普通 `@Configuration` 直接生效，看起来像自动配置在起作用（登记过的自动配置类会被 `AutoConfigurationExcludeFilter` 从组件扫描中过滤掉，不会重复注册）；覆盖第三方 Bean 时只加了自己的实现，没有确认对方是否带 `@ConditionalOnMissingBean`，可能出现两个同类型 Bean 注入冲突；配置项前缀写错或类型不匹配时，属性绑定不一定报错，可能悄悄保持默认值，让条件判断走向反面。按“发现配置类、条件匹配、属性绑定”三步排查，比死记哪个 starter 包含什么更有效。

## 参考文档

- [Spring Boot 1.5.10 Reference Guide — Auto-configuration](https://docs.spring.io/spring-boot/docs/1.5.10.RELEASE/reference/html/using-boot-auto-configuration.html)
- [Spring Boot 1.5.10 Reference Guide — Creating your own auto-configuration](https://docs.spring.io/spring-boot/docs/1.5.10.RELEASE/reference/html/boot-features-developing-auto-configuration.html)
- [Spring Framework 4.3 Reference — Conditionally include @Configuration classes or @Bean methods](https://docs.spring.io/spring-framework/docs/4.3.x/spring-framework-reference/html/beans.html#beans-java-conditional)
- [Designing your own Spring Boot starter – part 1 — Nicolas Fränkel](https://blog.frankel.ch/designing-your-own-spring-boot-starter/1/)
- [Get along with your Spring Boot Starter — Grzegorz Poznachowski](https://blog.poznachowski.pl/posts/get-along-with-your-spring-boot-starter/)
