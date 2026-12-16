---
title: "Spring Cloud Alibaba 初探：Nacos 注册与配置中心"
date: 2020-01-13 12:29:00
description: "介绍 Nacos 作为注册中心与配置中心的基本原理，结合 Spring Cloud Alibaba 2.1.x 演示接入方式、命名空间与分组隔离、配置动态刷新以及集群部署注意事项。"
categories:
  - 架构与分布式
tags:
  - Nacos
  - Spring Cloud Alibaba
cover: /img/covers/spring-cloud-alibaba-nacos.svg
---

之前的微服务用 Eureka 做注册中心、Git 仓库加 Config Server 做配置中心，再加 Spring Cloud Bus 推刷新，三四个组件各管一摊。新项目只有两三个服务，实在不想再维护这么长的链路，于是 2020 年初尝试用 Nacos 1.1.x 把服务发现和配置管理合到一个进程里，客户端侧接入 Spring Cloud Alibaba 2.1.x，对应 Spring Cloud Greenwich 和 Spring Boot 2.1。

<!-- more -->

## Nacos 的两个角色

Nacos 的名字来自 Naming and Configuration Service。服务发现部分，服务提供者启动后向 Nacos 注册实例，消费者拉取服务列表并在本地缓存，实例通过心跳维持健康状态。临时实例默认走 Distro 协议，是 AP 模型，心跳超时后被标记不健康并从列表剔除；如果注册成持久实例，则走 Raft 做 CP，适合数据库、中间件这类不需要主动注销的场景。这个 AP/CP 可切换的设计是 Nacos 和 Eureka（纯 AP）、ZooKeeper（纯 CP）相比比较有意思的地方。

配置管理部分，配置用三元组定位：namespace（命名空间）、group（分组）、dataId（配置集）。客户端通过长轮询感知变更，请求会挂起一段时间，有变更立即返回，没有变更则返回空并重新发起下一轮，这样既不用高频轮询，又能接近实时推送。客户端本地还会保存一份快照，Nacos 服务端不可用时应用仍然可以用上次的配置启动，排查启动问题时别忽略这个本地缓存。

## 接入 Spring Cloud Alibaba

以订单服务为例，引入服务发现和配置两个 starter，版本由 Spring Cloud Alibaba 2.1.x 统一管理：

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

配置中心要放在 `bootstrap.yml` 里，因为需要早于 `application.yml` 加载，把 Nacos 配置作为高优先级属性源加入 Environment。下面是一个本地示例：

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

客户端会根据 `spring.application.name`、profile 和扩展名拼出 DataID，比如 `order-service.yaml`、`order-service-prod.yaml`，同时加载公共配置时可以用 `shared-configs` 或 `extension-configs` 指定额外的 DataID。常规约定是基础公共配置放共享配置，应用私有配置放 `order-service[-profile].yaml`。要注意远程配置的优先级高于本地 `application.yml`，本地写一份默认值只是兜底，线上改配置以 Nacos 控制台为准。

服务消费和提供都在启动类或配置类上加 `@EnableDiscoveryClient`（新版 starter 里其实可以省略，但显式写出来更清楚）。Greenwich 版本下客户端负载均衡默认还是 Ribbon，直接注入 `RestTemplate` 并加 `@LoadBalanced` 即可按服务名调用：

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

`@RefreshScope` 是关键。Nacos 配置变更后客户端会刷新 Environment 并发布事件，但普通单例 Bean 里通过 `@Value` 注入的值不会自动更新，只有加了 `@RefreshScope` 的 Bean 才会在下次访问时重新创建。`@ConfigurationProperties` 的 Bean 也需要刷新作用域，而且像数据源、线程池这种已初始化的组件不会因为属性变了就重建，动态刷新更适合开关、阈值、文案这类配置。

## 命名空间、分组与灰度

多环境隔离推荐用 namespace：开发、测试、预发、生产各建一个，namespace 的 ID 是一串 UUID，配置里必须填 ID 而不是显示名称，这是很多人接不上的第一个坑。group 可以按团队或者业务线划分，同一个“本应用默认配置”在不同 group 里互不影响，默认的 `DEFAULT_GROUP` 如果没改，两边就会对不上。DataID 则承载应用和 profile 维度。

Nacos 1.x 控制台支持配置的历史版本、回滚和 beta 灰度发布。灰度发布可以指定若干台机器 IP，只有这些客户端会拿到新配置，其他实例继续用旧值，验证没问题再全量发布。这比“改完配置全部实例同时生效，然后祈祷没有回归”稳得多，尤其是限流阈值和功能开关这类配置。使用灰度时注意客户端 IP 要能被 Nacos 正确识别，容器或 NAT 环境里注册的 IP 可能和预期不一致。

## 集群部署与常见坑

本地学习用 standalone 模式内嵌 Derby 数据库就够了，生产需要至少三节点集群并把数据落到外部 MySQL。集群模式下各节点通过 `cluster.conf` 互相发现，前置一个 Nginx 或者 VIP 做统一入口，客户端 `server-addr` 指向入口地址即可。部署时要确认 8848 服务端口和节点间通信端口没有被防火墙挡住，节点时间要同步，否则心跳和 Raft 选举都容易出问题。另外 1.x 默认没有内置鉴权，不要把 8848 直接暴露到公网，放在内网或加访问控制。

兼容性也值得留意：Spring Cloud Alibaba 2.1.x 对应 Spring Cloud Greenwich，不能随便把 Spring Cloud 升到更新的版本线，否则自动配置和服务注册可能直接不生效。启动时如果看到配置没生效，先确认 `bootstrap.yml` 是否被加载、namespace ID 和 group 是否与服务端一致、DataID 的拼写是否和 `spring.application.name` 完全匹配。

用了一个多月，最大的感受是组件少了、配置刷新链路短了，排查问题时只要盯一个控制台和一份客户端日志就行。对中小规模项目来说，Nacos 作为注册中心加配置中心的组合确实比分别维护两套系统省心，但上线前把命名空间约定、集群高可用和动态刷新的边界想清楚，比会写几行 starter 配置重要得多。
