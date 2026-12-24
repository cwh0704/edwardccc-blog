---
title: "Spring Cloud Alibaba 初探：Nacos 注册与配置中心"
date: 2020-01-13 12:29:00
description: "介绍 Nacos 作为注册中心与配置中心的工作方式，结合 Spring Cloud Alibaba 2.1.x 演示接入、命名空间与分组隔离、动态刷新及集群部署注意事项。"
categories:
  - 架构与分布式
tags:
  - Nacos
  - Spring Cloud Alibaba
cover: /img/covers/spring-cloud-alibaba-nacos.svg
---

Spring Cloud 里用 Eureka 做注册中心、Git 仓库加 Config Server 做配置中心，再配 Spring Cloud Bus 推送刷新，需要维护好几个组件。服务规模不大时，把服务发现和配置管理合到一个进程里，能少运维几套系统、也少一层刷新链路。Nacos 就是这样的组合，这里用 Nacos 1.1.4 和 Spring Cloud Alibaba 2.1.1 走一遍注册与配置接入；这组版本对应 Spring Cloud Greenwich 和 Spring Boot 2.1。

<!-- more -->

## 服务发现与配置管理

Nacos 的名字来自 Naming and Configuration Service。服务发现部分，服务提供者启动后向 Nacos 注册实例，消费者拉取服务列表并在本地缓存，实例通过心跳维持健康状态。临时实例默认走 Distro 协议，是 AP 模型，心跳超时后被标记不健康并从列表剔除；注册成持久实例则走 Raft 做 CP，适合数据库、中间件这类不需要主动注销的服务。这种 AP/CP 可切换的设计，和 Eureka 的纯 AP、ZooKeeper 的纯 CP 相比是一个实用的区别。

配置管理部分，配置用三元组定位：namespace（命名空间）、group（分组）、dataId（配置集）。客户端通过长轮询感知变更：客户端带着本地配置的 MD5 发起监听请求，服务端如果发现 MD5 一致就把请求挂起，默认约 29.5 秒后返回空，客户端收到空响应再发起下一轮；期间有变更则立刻返回，客户端再去拉取最新配置。这样既不用高频轮询，又能接近实时推送。

客户端本地还会保存一份快照，目录默认在用户主目录的 `nacos/config` 下，按服务端地址和环境分子目录。Nacos 服务端不可用时，应用可以用上次的快照启动，排查启动问题时不要忽略这个本地缓存；如果确实需要离线覆盖某个配置，还有一个按 dataId 放置的 failover 目录，客户端会优先读取，适合服务端完全不可达时的应急修改。

## 接入 Spring Cloud Alibaba

以订单服务为例，在 Maven 里引入服务发现和配置两个 starter，版本由 Spring Cloud Alibaba 2.1.x 统一管理：

```xml
<dependency>
    <groupId>com.alibaba.cloud</groupId>
    <artifactId>spring-cloud-starter-alibaba-nacos-discovery</artifactId>
</dependency>
<dependency>
    <groupId>com.alibaba.cloud</groupId>
    <artifactId>spring-cloud-starter-alibaba-nacos-config</artifactId>
</dependency>
```

配置中心需要写在 `bootstrap.yml` 里，因为 Nacos 配置要在 `application.yml` 之前加载并加入 Environment；Greenwich 线里 bootstrap 上下文默认启用，只要引入 Spring Cloud 相关依赖即可。一个本地示例：

```yaml
spring:
  application:
    name: order-service
  cloud:
    nacos:
      discovery:
        server-addr: 10.0.0.10:8848
        namespace: 3f1c2a9e-6b7d-4a1e-9c2f-0d1e2f3a4b5c
        group: ORDER_GROUP
      config:
        server-addr: 10.0.0.10:8848
        namespace: 3f1c2a9e-6b7d-4a1e-9c2f-0d1e2f3a4b5c
        group: ORDER_GROUP
        file-extension: yaml
        refresh-enabled: true
```

客户端的 DataID 规则是 `${spring.application.name}.${file-extension}` 和带 profile 的 `${spring.application.name}-${profile}.${file-extension}`，比如 `order-service.yaml`、`order-service-prod.yaml`。公共配置在 2.1.x 里可以用 `spring.cloud.nacos.config.shared-dataids` 配多个逗号分隔的 DataID，再用 `refreshable-dataids` 指定其中哪些支持动态刷新；也可以用 `ext-config[0].data-id`、`ext-config[0].group`、`ext-config[0].refresh` 精确控制每个扩展配置。常规约定是基础公共配置放共享配置，应用私有配置放 `order-service[-profile].yaml`。远程配置会作为高优先级属性源覆盖本地 `application.yml`，但命令行参数和环境变量通常仍有更高优先级，排查时看 `/actuator/env` 里每个键的来源最直接。

服务消费和提供端在启动类或配置类上加 `@EnableDiscoveryClient`（Greenwich 里只要引入了 starter，不写也可以自动注册，写出来更直观）。Greenwich 下客户端负载均衡默认还是 Ribbon，给 `RestTemplate` 加 `@LoadBalanced` 就能按服务名调用。读取动态配置的 Controller 可以这样写：

```java
@RestController
@RefreshScope
public class ConfigController {
    @Value("${feature.discount.enabled:false}")
    private boolean discountEnabled;

    @Value("${feature.discount.rate:100}")
    private int discountRate;

    @GetMapping("/config/discount")
    public String discount() {
        return discountEnabled ? "enabled, rate=" + discountRate : "disabled";
    }
}
```

`@RefreshScope` 是关键。Nacos 配置变更后客户端会刷新 Environment 并发布变更事件；普通单例 Bean 里通过 `@Value` 注入的值不会自动更新，只有加了 `@RefreshScope` 的 Bean 才会在下一次被访问时重新创建。`@ConfigurationProperties` 的 Bean 在 Spring Cloud 下会随 Environment 变更被自动重新绑定，不需要额外加 `@RefreshScope`，但已经用旧值建好的组件不会自己重建：数据源连接池、线程池、HTTP 客户端的连接和线程都已经初始化，哪怕属性对象里的值变了，运行时行为也不会跟着变。这类组件需要 `@RefreshScope` 延迟重建或专门的动态实现，重建会丢旧连接，生产上要谨慎，动态刷新更适合开关、阈值、文案这类配置。

还有一个小细节：`@RefreshScope` 的 Bean 是带代理的懒加载 Bean，第一次请求时才创建；在 Controller 上使用要注意它对请求映射和代理方式的影响，更推荐把可刷新的配置集中到配置类里，避免在每个 Controller 上散落 `@Value`。

## 命名空间、分组与灰度

多环境隔离推荐用 namespace：开发、测试、预发、生产各建一个。namespace 的 ID 是一串 UUID，配置里必须填 ID 而不是控制台显示的名称，这是接入时最常见的问题；如果混用了默认的 `public` 或 `DEFAULT_GROUP`，服务和配置两边对不上就会表现为“配置没加载”。group 可以按团队或者业务线划分，同一个应用默认配置在不同 group 里互不影响；DataID 则承载应用和 profile 维度。三个维度最好先定一套命名约定写进文档，不然环境一多很容易乱。

Nacos 控制台支持配置的历史版本、回滚和 beta 灰度发布。灰度发布可以指定若干台机器 IP，只有这些客户端会拿到新配置，其他实例继续用旧值，验证没问题再全量发布。这对限流阈值和功能开关这类配置很有用，比“改完瞬间全量生效”稳得多。使用灰度时注意客户端 IP 要能被 Nacos 正确识别，容器或 NAT 环境里注册的 IP 可能和预期不一致，灰度名单要按注册到 Nacos 的地址填。

## 集群部署与版本匹配

本地学习用 standalone 模式内嵌 Derby 数据库就够了，生产需要至少三节点集群并把数据落到外部 MySQL。集群模式下各节点通过 `cluster.conf` 互相发现，每行写一个 `ip:8848`；在 Nacos 1.1.4 中，节点间的 Raft 通信与客户端接入复用同一个 8848 端口，前置 Nginx 或 VIP 做统一入口时要确保各节点之间能直接互通 8848，且 `cluster.conf` 里填写节点真实内网 IP 而不是 VIP。客户端 `server-addr` 可以直接写多个地址，也可以指向统一入口。节点时间要同步（NTP），否则心跳、Raft 选举和配置变更通知都容易出问题。

这个版本的 Nacos 1.1.x 还没有内置鉴权能力，不要把 8848 直接暴露到公网，放在内网并通过防火墙或反向代理限制来源；如果确实需要认证，可以在入口层加一层认证代理。另外注意连接和心跳超时参数、JVM 内存这些默认值是按中小集群设的，实例数上来后要按实际情况调整。

兼容性也值得留意：Spring Cloud Alibaba 2.1.x 对应 Spring Cloud Greenwich，绑定 Spring Boot 2.1.x，不能随便把 Spring Cloud 升到其他版本线，否则自动配置和服务注册可能直接不生效。启动时配置没生效，按顺序排查：`bootstrap.yml` 是否被加载、namespace ID 和 group 是否与服务端一致、DataID 拼写是否和 `spring.application.name` 及 `file-extension` 完全匹配、当前生效的 profile 是什么。

接入 Nacos 之后，注册和配置集中到一个控制台，刷新链路也短了。容易出问题的环节通常和 starter 配置无关，更多出在命名空间 ID、分组约定、集群节点互通和动态刷新的边界上。上线前在测试环境把这四项逐一验证，比在控制台里点出几条配置更有用。

## 参考文档

- [Nacos 文档 — Nacos 概念](https://nacos.io/zh-cn/docs/concepts.html)
- [Nacos 文档 — 集群部署说明](https://nacos.io/zh-cn/docs/cluster-mode-quick-start.html)
- [Spring Cloud Alibaba Reference Documentation — Greenwich](https://spring-cloud-alibaba-group.github.io/github-pages/greenwich/spring-cloud-alibaba.html)
- [Nacos 1.1.0 发布：支持灰度配置和地址服务器模块](https://sca.aliyun.com/blog/release-nacos110/)
- [Spring Cloud Alibaba Wiki — Nacos config](https://github.com/alibaba/spring-cloud-alibaba/wiki/Nacos-config)
