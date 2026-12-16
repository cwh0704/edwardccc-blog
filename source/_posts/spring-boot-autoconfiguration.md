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

新建工程只引入一个 `spring-boot-starter-web` 依赖，启动后 Tomcat 监听了 8080，Jackson 的消息转换器也自动准备好了；加上 JDBC 相关依赖并写好连接信息后，数据源同样自己出现。方便归方便，可一旦自己定义的 Bean 没生效、或者两个自动配置类互相依赖顺序，就很容易一头雾水。这里以 Spring Boot 1.5.x 为例，把自动配置从入口到条件判断梳理清楚，再手写一个能用的 starter。

<!-- more -->

## @SpringBootApplication 里发生了什么

`@SpringBootApplication` 是三个注解的组合：`@SpringBootConfiguration` 本质上是 `@Configuration`，`@ComponentScan` 扫描启动类所在包及子包，`@EnableAutoConfiguration` 才是自动配置的开关。这也是启动类要放在根包的原因，放得太深会导致业务组件扫描不到。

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

`@EnableAutoConfiguration` 通过 `@Import` 导入一个 `ImportSelector`（1.5 中对应的选择器类是 `EnableAutoConfigurationImportSelector`，不同小版本类名略有调整）。它的核心逻辑是调用 `SpringFactoriesLoader.loadFactoryNames(EnableAutoConfiguration.class, classLoader)`，扫描类路径下所有 jar 里的 `META-INF/spring.factories`，把所有以 `org.springframework.boot.autoconfigure.EnableAutoConfiguration` 为 key 的类名收集起来，去重、去掉被 exclude 的类，再按照 `@AutoConfigureOrder`、`@AutoConfigureBefore`、`@AutoConfigureAfter` 等元数据排序，最后把每一个自动配置类当作普通 `@Configuration` 注册进容器。也就是说，自动配置不是黑魔法，只是一批带条件的配置类被批量发现和加载。

`spring.factories` 的内容类似这样，等号后面是反斜杠续行的类名列表：

```properties
org.springframework.boot.autoconfigure.EnableAutoConfiguration=\
org.springframework.boot.autoconfigure.web.WebMvcAutoConfiguration,\
org.springframework.boot.autoconfigure.jdbc.DataSourceAutoConfiguration
```

## 条件注解：自动配置的开关

如果这些配置类无条件生效，每个应用都会被塞进所有数据源、消息队列和模板引擎。真正决定装配与否的是条件注解，它们基于 `@Conditional` 扩展而来，常见的有：

- `@ConditionalOnClass` / `@ConditionalOnMissingClass`：类路径是否存在某个类；
- `@ConditionalOnBean` / `@ConditionalOnMissingBean`：容器里是否已有某类型的 Bean；
- `@ConditionalOnProperty`：某个配置项是否存在、值是什么、缺省时是否匹配；
- `@ConditionalOnWebApplication` / `@ConditionalOnNotWebApplication`：是否 Web 环境。

以数据源自动配置为例，它会判断类路径有数据源相关类、容器里还没有用户自己声明的 `DataSource` 才生效。用户定义的 `@Configuration` 和 `@Bean` 通常先于自动配置类处理，所以 `@ConditionalOnMissingBean` 让应用代码优先。但这里有个顺序陷阱：`@ConditionalOnBean` 只能看到在它之前已经注册的 Bean，如果两个自动配置类之间没有声明先后关系，其中一个依赖另一个的 Bean 是否存在，结果就可能随加载顺序变化，需要配合 `@AutoConfigureAfter`。

## 手写一个自动配置与 starter

假设要封装一个短信客户端，希望引入 jar 后在配置文件里写上 `sms.endpoint` 和 `sms.access-key` 就能直接注入 `SmsClient`，没有配置 `sms.enabled=true` 时不要生效。先定义属性类和自动配置类：

```java
@ConfigurationProperties(prefix = "sms")
public class SmsProperties {
    private boolean enabled = false;
    private String endpoint;
    private String accessKey;
    // 省略 getter / setter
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

工程通常拆成两个模块：`sms-spring-boot-autoconfigure` 放配置类和客户端依赖，`sms-spring-boot-starter` 是一个只做依赖聚合的空模块，引用自动配置模块和第三方客户端。依赖第三方库时，自动配置模块里把它标为 `optional` 或 `provided`，这样用户不引入底层库时 `@ConditionalOnClass` 能让配置安全跳过；如果连注解里的类名都可能在类路径缺失，用 `@ConditionalOnClass(name = "com.example.sms.SmsClient")` 字符串形式更稳妥。再加一个 `spring-boot-configuration-processor` 依赖，编译时会生成配置元数据，IDE 里写配置项时能自动提示。

## 排查：为什么我的 Bean 没生效

自动配置不生效时，先打开调试开关：启动参数加 `--debug`，或者在 `application.properties` 里设置 `debug=true`。启动日志会打印 condition evaluation report，分 Positive matches、Negative matches、Exclusions、Unconditional classes 几部分，能直接看到某个自动配置类为什么没匹配——是缺类、属性不匹配，还是容器里已经存在同类型 Bean。临时排除某个自动配置可以用 `@SpringBootApplication(exclude = DataSourceAutoConfiguration.class)` 或配置 `spring.autoconfigure.exclude`。

其它常见问题包括：`spring.factories` 的 key 拼错或者文件位置不在 `META-INF` 下，导致类根本没被发现；自动配置类所在包恰好被启动类的组件扫描覆盖，于是同一个配置既被扫描又被自动加载；覆盖第三方 Bean 时只加了自己的实现，却没确认原本的条件是不是 `@ConditionalOnMissingBean`，若对方没有这个条件就可能出现两个同类型 Bean 注入冲突；配置项前缀写错或类型不匹配时，属性绑定不会报错而是保持默认值，结果条件判断悄悄走了反面。理解“发现配置类、条件匹配、属性绑定”这三步，比死记哪个 starter 包含什么有用得多。
