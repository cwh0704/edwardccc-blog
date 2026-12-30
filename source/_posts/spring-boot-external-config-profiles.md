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

同一个 jar 在本地连接正确，到了测试环境却使用另一份地址。问题可能来自外置文件、激活的 profile、环境变量，或启动命令直接覆盖。以 Spring Boot 2.1 为例，配置外置需要同时检查属性源优先级和文件搜索路径，不能只根据文件在不在 jar 外判断最终取值。

<!-- more -->

## 属性源优先级与文件优先级

配置进入 Environment 后，同名键由高优先级来源覆盖。命令行参数、系统属性和环境变量通常高于配置文件，外置文件再齐全，也可能被启动脚本中的一个旧参数压住。测试专用属性源还有更高优先级，本地测试结果不能直接推导部署结果。

| 本文涉及的来源 | 相对优先级 | 常见用途 |
| --- | --- | --- |
| 命令行参数 | 高于系统属性和环境变量 | 显式激活环境、临时非敏感覆盖 |
| Java 系统属性 | 高于操作系统环境变量 | JVM 启动配置 |
| 操作系统环境变量 | 高于 application 文件 | 环境注入 |
| 外置 profile 文件 | 高于包内 profile 文件 | 环境专属参数 |
| 包内 profile 文件 | 高于外置非 profile 文件 | 专属配置覆盖普通默认值 |
| 外置与包内普通文件 | 外置优先 | 稳定默认值与部署覆盖 |

表格只列本例使用的来源，未列入 JSON、JNDI 和 Servlet 属性。把多组来源简单合并成“外置优先”会漏掉一个重要边界：包内的 profile 专属文件，仍然可以覆盖外置的普通文件。多个 profile 同时激活时，后面的 profile 对重复键有覆盖作用。

配置按键组合，不按整个文件替换。高优先级来源只定义一个键，其他键仍可来自低优先级文件。同一组数据库配置若分散在几处，地址、用户名和密码可能拼成意外组合；敏感连接配置应作为一个受校验的整体管理。

## 搜索位置、替换与追加

默认搜索位置依次考虑当前目录的 `config`、当前目录、类路径的 `config` 和类路径根。这里的当前目录是进程启动目录，与 jar 所在目录可能不同。服务管理器、容器和手工终端的工作目录不一致时，相同命令也可能加载不同文件。

`spring.config.location` 替换默认搜索位置，`spring.config.additional-location` 在默认位置之外追加。前者适合完全接管配置，后者适合保留包内默认值。位置参数需要在文件加载前就能读取，放在准备被它定位的配置文件里，不能可靠地决定该文件自身的发现。

目录路径要保留末尾斜杠，加载器才按应用配置名拼接普通文件与 profile 文件。直接指定文件时，不按目录规则生成 profile 变体。多个位置的覆盖顺序也需要固定，部署脚本应明确表达顺序，避免通过文件存在与否猜测结果。

包内不宜默认激活开发环境。由部署入口显式传入激活列表，jar 中只保留稳定默认值；生产所需地址和凭据缺失时应启动失败，避免静默连到本地服务。追加位置保留默认配置，也意味着低优先级的危险默认值仍可能被使用，需要单独检查。

## 四次启动验证覆盖规则

### 完整的配置读取程序

实验使用 JDK 8、Maven 和 Spring Boot 2.1.8。保存依赖为 `pom.xml`，程序为 `src/main/java/demo/ConfigProbe.java`。程序没有连接数据库，只打印无敏感信息的标记与绑定结果。

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>2.1.8.RELEASE</version></parent>
  <groupId>demo</groupId><artifactId>config-probe</artifactId><version>1.0</version>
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

import java.time.Duration;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.core.env.Environment;

@SpringBootApplication
@EnableConfigurationProperties(ConfigProbe.Payment.class)
public class ConfigProbe {
    @ConfigurationProperties(prefix = "app.payment")
    public static class Payment {
        private Duration timeout = Duration.ofSeconds(3);
        private int retryTimes = 2;
        public Duration getTimeout() { return timeout; }
        public void setTimeout(Duration timeout) { this.timeout = timeout; }
        public int getRetryTimes() { return retryTimes; }
        public void setRetryTimes(int retryTimes) { this.retryTimes = retryTimes; }
    }
    public static void main(String[] args) {
        try (ConfigurableApplicationContext ctx = SpringApplication.run(ConfigProbe.class, args)) {
            Environment env = ctx.getEnvironment();
            Payment payment = ctx.getBean(Payment.class);
            System.out.println("endpoint=" + env.getProperty("demo.endpoint")
                    + " marker=" + env.getProperty("demo.marker", "missing")
                    + " retries=" + payment.getRetryTimes()
                    + " timeout=" + payment.getTimeout());
        }
    }
}
```

```bash
mkdir -p src/main/resources external
printf '%s\n' 'demo.endpoint=jar-default' 'demo.marker=jar-base' \
  'app.payment.timeout=3s' 'app.payment.retry-times=2' \
  > src/main/resources/application.properties
printf '%s\n' 'demo.endpoint=jar-prod' \
  > src/main/resources/application-prod.properties
printf '%s\n' 'demo.endpoint=file-default' > external/application.properties
rm -f external/application-prod.properties
mvn -q package
run() {
  java -jar target/config-probe-1.0.jar --spring.main.banner-mode=off \
    --logging.level.root=OFF --spring.profiles.active=prod "$@"
}
run --spring.config.additional-location=file:./external/
printf '%s\n' 'demo.endpoint=file-prod' > external/application-prod.properties
run --spring.config.additional-location=file:./external/
DEMO_ENDPOINT=env APP_PAYMENT_RETRYTIMES=4 run \
  --spring.config.additional-location=file:./external/ --demo.endpoint=cli
run --spring.config.location=file:./external/
```

本地测试环境预期输出，四次启动尚未运行：

```text
endpoint=jar-prod marker=jar-base retries=2 timeout=PT3S
endpoint=file-prod marker=jar-base retries=2 timeout=PT3S
endpoint=cli marker=jar-base retries=4 timeout=PT3S
endpoint=file-prod marker=missing retries=2 timeout=PT3S
```

四组预期结果分别检查包内专属文件覆盖外置普通文件、外置专属文件覆盖包内专属文件、命令行覆盖环境变量，以及替换路径不再读取包内默认值。受构建与运行环境限制，本次未完成这组启动验证；不能把预期值当成实测，也不能用它推导外部配置中心的排序。

替换路径后出现缺失标记：外置专属地址仍正确，包内公共配置却已经不在搜索范围。只检查连接地址会漏掉这种变化。排查应同时检查应用名、公共开关和绑定默认值，并记录每个关键键的来源，而非只截图最终值。

## Profile 与类型绑定的边界

Profile 既选择专属文件，也可以控制 Bean 是否注册。`@Profile` 的选择发生在启动时，修改文件里的激活列表不会替换正在运行的 Bean。环境切换应按一次部署处理，连接和定时任务的生命周期不能靠改一个字符串自动完成。

`spring.profiles.include` 可以追加公共 profile。公共配置和环境专属配置交叉覆盖时，应在启动日志确认最终激活集合。把一个环境拆成太多可组合 profile，会增加配置组合数量，故障时难以还原；公共层只保留真正稳定、无环境副作用的值。

一组属性使用 `@ConfigurationProperties` 更容易集中校验和测试。松散绑定支持连字符属性名，时间值可以绑定 Duration；类型错误应阻止启动，范围错误还需要验证约束。对象字段带默认值时，拼错属性名可能保留默认值，不能把成功启动当成配置有效。

环境变量命名要按点替换为下划线、去掉连字符并转大写的规则处理。`app.payment.retry-times` 对应 `APP_PAYMENT_RETRYTIMES`。本例将它覆盖为四，直接检查对象字段，避免仅凭 Environment 中看到了某个键就认定绑定成功。

列表在高优先级配置里通常整体替换，不能假定会与默认列表追加合并；映射类属性则可能按键组合。跨环境配置访问控制列表、路由列表时，需要检查完整绑定结果。`@Value` 适合少量值，但没有整组对象绑定和集中校验能力，复杂配置不宜散落在业务字段中。

## 动态刷新、敏感信息与回滚

配置中心把远程内容加入 Environment 后，优先级由具体接入方式和覆盖选项决定，不能套用本地文件表。属性源变化、配置对象重新绑定、已有客户端重新初始化是三个不同步骤，任何一个成功都不代表另外两个已经完成。

普通单例注入的值不会自动更新。Spring Cloud 的刷新机制可以重新绑定部分属性对象或重建刷新作用域 Bean，但已经创建的线程池、连接池和网络客户端需要专门处理。刷新可能让旧任务继续使用旧资源，新请求使用新资源，切换必须允许排空与失败恢复。

业务开关和日志级别适合动态变更，数据源地址和队列名称通常更适合通过部署切换。先校验新配置，创建新资源并检查健康，再引导新请求进入；失败时保留旧资源，不能先销毁旧连接再尝试初始化新连接。

命令行参数可能出现在进程列表，环境变量也可能被具有足够权限的进程或诊断工具读取。密码和密钥不提交仓库，不打印到启动日志，外置文件使用受限权限。Actuator 的环境端点即使有脱敏，也可能暴露拓扑和属性来源，应限制访问和暴露范围。

回滚需要恢复 jar、配置版本、启动参数和环境变量四部分。仅回退文件，遗留的高优先级环境变量仍会覆盖它。部署前记录配置摘要与关键非敏感键的来源，重启后重复同一组断言，再确认旧实例已经退出，避免新旧环境同时执行定时任务。

## 参考文档

- [Spring Boot 2.1.x Reference — Externalized Configuration](https://docs.spring.io/spring-boot/docs/2.1.x/reference/html/boot-features-external-config.html)
- [Spring Boot 2.1.x Reference — Profiles](https://docs.spring.io/spring-boot/docs/2.1.x/reference/html/boot-features-profiles.html)
- [Spring Boot 2.1.x How-to — Properties and Configuration](https://docs.spring.io/spring-boot/docs/2.1.x/reference/html/howto-properties-and-configuration.html)
- [Piotr's TechBlog — A Magic Around Spring Boot Externalized Configuration](https://piotrminkowski.com/2019/03/11/a-magic-around-spring-boot-externalized-configuration/)
