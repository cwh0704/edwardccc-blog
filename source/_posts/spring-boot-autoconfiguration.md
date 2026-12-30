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

引入 web starter 后，嵌入式服务器和消息转换器可以自动装配；定义自己的 Bean 后，默认实现又可能退让。自动配置需要把类路径、属性和已有 Bean 组合成条件判断。以 Spring Boot 1.5.10 为例，把发现、排序、注册和实例化拆开，就能解释大部分“引入依赖却没生效”的问题。

<!-- more -->

## 从组合注解到候选配置类

`@SpringBootApplication` 组合了配置类、组件扫描和自动配置开关。组件扫描寻找启动类所在包及子包的业务组件，自动配置则从类路径资源发现候选配置，两条路径并不相同。启动类放得过深会漏掉业务 Bean，但不代表 jar 中的自动配置候选也会消失。

`@EnableAutoConfiguration` 通过导入选择器获取候选类。1.5 的入口选择器继承自动配置选择逻辑，使用延迟导入，在用户配置处理之后参与注册。选择器通过 `SpringFactoriesLoader` 扫描所有 jar 的 `META-INF/spring.factories`，读取自动配置开关对应的类名集合。

候选类去重、移除排除项，并按配置顺序及元数据进行处理。候选列表很长不代表所有配置都生效，类路径和属性条件会继续筛选。排查时应区分“类名没有被发现”和“已经发现但条件未匹配”，两者需要的修复完全不同。

`@AutoConfigureBefore`、`@AutoConfigureAfter` 和顺序值约束配置定义的处理顺序，不能替代 Bean 实例化依赖。若一个 Bean 初始化前确实需要另一个 Bean，应通过构造参数或方法参数表达依赖，不要靠调整自动配置顺序来猜初始化时机。

## 条件匹配与默认实现的退让

| 条件 | 检查对象 | 常见错误 |
| --- | --- | --- |
| ConditionalOnClass | 类路径 | 方法签名提前引用缺失类型 |
| ConditionalOnMissingBean | 已处理的 Bean 定义 | 返回类型太宽或顺序不明确 |
| ConditionalOnProperty | Environment 中的配置值 | 前缀、值和缺失规则误解 |
| ConditionalOnWebApplication | 当前应用环境 | 非 web 工程误期待 web Bean |

缺失 Bean 条件只了解处理到当前阶段的定义，因此适合放在自动配置里，在用户定义之后退让。两个自动配置互相依赖时需要声明先后关系。它与同名 Bean 覆盖不同：退让意味着默认定义根本不注册，同名覆盖则可能隐藏错误，甚至改变注入到其他组件的实现。

属性条件默认要求属性存在且不等于字符串 `false`，设置 `havingValue` 后按指定值匹配；`matchIfMissing` 决定缺失时是否生效。功能默认关闭时，应显式要求 `enabled=true`，防止仅引入依赖就创建连接、启动线程或访问外部服务。

条件在容器启动和定义处理阶段计算，运行中修改配置并不会自动重新执行条件，也不会自动销毁已经创建的 Bean。可动态调节的业务开关应由运行逻辑读取，连接型组件的启停则要有独立生命周期管理，不能把条件注解当成热更新机制。

## 验证候选发现与用户覆盖

### 实验文件与运行路径

实验只验证短信客户端的装配，不发送短信。使用 JDK 8 和 Maven，依赖保存为 `pom.xml`，程序保存为 `src/main/java/demo/AutoProbe.java`。没有启用组件扫描，独立自动配置类必须经资源登记被发现。配置类没有嵌在启动配置内部，避免被成员配置解析或扫描路径提前发现，造成实验假成功。

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>1.5.10.RELEASE</version></parent>
  <groupId>demo</groupId><artifactId>auto-probe</artifactId><version>1.0</version>
  <properties><java.version>1.8</java.version></properties>
  <dependencies>
    <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter</artifactId></dependency>
  </dependencies>
  <build><plugins>
    <plugin><groupId>org.springframework.boot</groupId><artifactId>spring-boot-maven-plugin</artifactId></plugin>
  </plugins></build>
</project>
```

```java
package demo;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnClass;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
@EnableAutoConfiguration
public class AutoProbe {
    public static class SmsClient {
        private final String source;
        private final String endpoint;
        public SmsClient(String source, String endpoint) {
            this.source = source;
            this.endpoint = endpoint;
        }
        public String getSource() { return source; }
        public String getEndpoint() { return endpoint; }
    }
    @ConfigurationProperties(prefix = "sms")
    public static class SmsProperties {
        private String endpoint = "http://127.0.0.1:18080";
        public String getEndpoint() { return endpoint; }
        public void setEndpoint(String endpoint) { this.endpoint = endpoint; }
    }
    @Bean
    @ConditionalOnProperty(name = "custom-client", havingValue = "true")
    public SmsClient customClient() {
        return new SmsClient("custom", "http://127.0.0.1:18081");
    }
    public static void main(String[] args) {
        SpringApplication app = new SpringApplication(AutoProbe.class);
        app.setWebEnvironment(false);
        try (ConfigurableApplicationContext ctx = app.run(args)) {
            int count = ctx.getBeansOfType(SmsClient.class).size();
            boolean custom = Boolean.parseBoolean(ctx.getEnvironment().getProperty("custom-client", "false"));
            boolean enabled = Boolean.parseBoolean(ctx.getEnvironment().getProperty("sms.enabled", "false"));
            if (count != ((custom || enabled) ? 1 : 0)) throw new AssertionError("bean count=" + count);
            if (count == 0) {
                System.out.println("client=absent");
            } else {
                SmsClient client = ctx.getBean(SmsClient.class);
                if (!client.getSource().equals(custom ? "custom" : "auto")) throw new AssertionError("source");
                System.out.println("client=" + client.getSource() + " count=" + count);
            }
        }
    }
}

@Configuration
@ConditionalOnClass(AutoProbe.SmsClient.class)
@EnableConfigurationProperties(AutoProbe.SmsProperties.class)
class SmsAutoConfiguration {
    @Bean
    @ConditionalOnMissingBean(AutoProbe.SmsClient.class)
    @ConditionalOnProperty(prefix = "sms", name = "enabled", havingValue = "true")
    public AutoProbe.SmsClient smsClient(AutoProbe.SmsProperties properties) {
        return new AutoProbe.SmsClient("auto", properties.getEndpoint());
    }
}
```

```bash
mkdir -p src/main/resources/META-INF
printf '%s\n' 'org.springframework.boot.autoconfigure.EnableAutoConfiguration=demo.SmsAutoConfiguration' \
  > src/main/resources/META-INF/spring.factories
mvn -q package
run() {
  java -jar target/auto-probe-1.0.jar --spring.main.banner-mode=off \
    --logging.level.root=OFF "$@"
}
run --sms.enabled=false
run --sms.enabled=true
run --sms.enabled=true --custom-client=true
```

本地固定版本依赖容器中，已直接编译同一程序并组装资源 jar，完成关闭与开启两条路径，实际输出分别为 `client=absent` 和 `client=auto count=1`。Maven 打包因仓库访问未完成，本次结果限于程序编译与这两条装配路径。

```text
client=absent
client=auto count=1
```

用户覆盖路径的本地测试环境预期输出为 `client=custom count=1`，修正后的第三次运行未完成。该用例用于检查独立配置类与默认退让规则，短信接口调用和网络客户端可用性不在验证范围内。

删除资源登记再重新打包，开启属性后也应缺少默认客户端。这是检查自动配置入口是否真正被使用的反向实验。修改资源后必须重新构建，直接运行旧 jar 不会体现变化；清理时只删除实验目录，避免把应用的其他工厂登记一起清掉。

## 自动配置模块与 starter 的职责

自动配置模块放条件、属性类和创建客户端的逻辑，starter 只聚合依赖。客户端依赖可以在自动配置模块声明为可选，再由 starter 负责带入；直接使用自动配置模块的应用缺少客户端时，应安全跳过配置，不能在类加载阶段报错。

类级别的类路径条件可以通过元数据判断目标类是否存在。若某个 Bean 方法的返回类型已经引用缺失类，JVM 可能先解析方法签名，条件还没运行就失败。把相关方法放进独立的嵌套配置，并在该配置上判断类是否存在，可以隔离可选依赖。

`@Bean` 返回类型应尽量准确。只声明成 Object，会让基于类型的条件难以及时识别它，也会降低注入诊断的清晰度。自动配置应以类型退让，属性控制启用，依赖表达初始化关系，三种边界不要混用。

配置处理器生成的元数据服务于编辑器提示，不负责校验运行配置，也不保证客户端连接成功。属性类应有完整访问器，对必需地址和凭据添加明确校验。创建外部连接的 Bean 还需要超时、关闭方法和失败说明，不能让应用卡在无限重试的初始化过程中。

## 条件报告与可回滚的排查

启动加 `--debug` 可以查看匹配和不匹配原因。先检查配置类是否出现在报告，再看缺类、缺 Bean、属性不匹配还是排除项；报告缺少候选时，检查资源路径、key、二进制类名和最终 jar 内容。依赖树只证明 jar 被引入，不证明资源内容正确。

自定义配置类放在业务扫描范围内，可能通过普通配置路径生效，掩盖资源登记错误。自动配置发布前需要一个不扫描其包的消费者测试，也要分别测试依赖不存在、开关关闭和用户覆盖。完整 starter 的测试还应包括错误属性导致启动失败的路径。

两个同类型 Bean 同时出现时，先确认默认实现有没有退让条件。随手加 `@Primary` 只改变注入选择，不会消除另一份连接和后台线程。排查同名覆盖也要检查所有依赖方，不能只看启动日志是否成功。

临时排除自动配置可以通过启动注解的排除项或 `spring.autoconfigure.exclude`，但排除后所需的 Bean 必须由应用接管。回滚新 starter 时，恢复旧依赖和配置一起验证，尤其检查新增加的默认开关。避免新 jar 已经移除而外置配置仍指向不存在的类名，造成下一次启动失败。

本例的开关只作用于客户端工厂，属性对象仍然注册。关闭功能不等于跳过全部属性绑定，错误类型仍可能阻止启动。若整个模块需要完全关闭，可以把启用条件放到独立配置边界上，并分别测试关闭时是否还创建线程、连接和属性对象。

多个 jar 各自保存同名工厂资源，加载器会分别读取；把依赖合并成一个 jar 时，不能简单覆盖同名文件。发布包中只有业务类、没有正确资源，也可能通过扫描测试却无法自动装配。应检查最终产物，而非只检查源码目录里的登记文件。

类存在只证明某个名字可加载，不证明客户端版本兼容。升级依赖后仍可能在工厂执行时遇到方法缺失或链接错误。自动配置模块需要限定支持范围，并以代表性客户端版本运行装配测试，不能把类路径条件当成版本兼容验证。

## 参考文档

- [Spring Boot 1.5.10 Reference Guide — Auto-configuration](https://docs.spring.io/spring-boot/docs/1.5.10.RELEASE/reference/html/using-boot-auto-configuration.html)
- [Spring Boot 1.5.10 Reference Guide — Creating your own auto-configuration](https://docs.spring.io/spring-boot/docs/1.5.10.RELEASE/reference/html/boot-features-developing-auto-configuration.html)
- [Spring Framework 4.3 Reference — Conditionally include @Configuration classes or @Bean methods](https://docs.spring.io/spring-framework/docs/4.3.x/spring-framework-reference/html/beans.html#beans-java-conditional)
- [Designing your own Spring Boot starter – part 1 — Nicolas Fränkel](https://blog.frankel.ch/designing-your-own-spring-boot-starter/1/)
- [Get along with your Spring Boot Starter — Grzegorz Poznachowski](https://blog.poznachowski.pl/posts/get-along-with-your-spring-boot-starter/)
