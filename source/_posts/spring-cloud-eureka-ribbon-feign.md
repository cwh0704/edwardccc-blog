---
title: "Spring Cloud 微服务入门：Eureka、Ribbon 与 Feign"
date: 2019-02-16 15:55:00
description: "用 Eureka、Ribbon 和 Feign 搭建最基础的微服务调用链，解释注册续约与感知延迟、自我保护机制、客户端负载均衡以及超时重试的配置边界，并总结实际使用中的常见坑点。"
categories:
  - 架构与分布式
tags:
  - Spring Cloud
  - 微服务
cover: /img/covers/spring-cloud-eureka-ribbon-feign.svg
---

把单体拆成两个服务之后，第一个问题不是拆分边界，而是调用地址。订单服务要调库存服务，本地开发时写 `http://127.0.0.1:8081`，测试环境改成测试机 IP，上线再改一遍，遇到扩容还得手动改配置重启。注册中心要解决的就是让调用方通过服务名找到当前所有可用实例，把地址变化从配置里拿出来。

<!-- more -->

## Eureka 的注册、续约与感知延迟

以 Spring Cloud Finchley / Greenwich 这套组合来说，引入 `spring-cloud-starter-netflix-eureka-server`，启动类加 `@EnableEurekaServer` 就是注册中心；客户端加 `@EnableDiscoveryClient`，配置 `eureka.client.service-url.defaultZone` 即可注册。服务实例默认每 30 秒发送一次心跳续约，服务端 90 秒没收到续约就把实例剔除；客户端默认每 30 秒拉一次注册表，本地还有 30 秒缓存。

```yaml
server:
  port: 8761
eureka:
  client:
    register-with-eureka: false
    fetch-registry: false
  server:
    enable-self-preservation: true
---
# 业务服务端配置
spring:
  application:
    name: inventory-service
eureka:
  instance:
    prefer-ip-address: true
    instance-id: ${spring.cloud.client.ip-address}:${server.port}
    lease-renewal-interval-in-seconds: 10
    lease-expiration-duration-in-seconds: 30
  client:
    service-url:
      defaultZone: http://127.0.0.1:8761/eureka/
```

这里的数字决定了“下线多久之后调用方不再调用它”：实例正常关闭会主动 cancel，但进程被 `kill -9` 时只能等租约过期，加上客户端拉取和本地缓存的间隔，最长可能有几十秒到两分钟左右的窗口。所以下游必须能容忍短时间调用到已下线实例，配合重试和熔断。很多团队会调小心跳和过期时间换更快的感知，代价是网络抖动时实例被误剔除，要结合内网稳定性权衡。

Eureka 有个自我保护机制：当最近一分钟实际收到的心跳数低于期望值的 85% 时，服务端认为可能是自己网络出了问题而不是大批实例挂了，于是不再剔除实例，页面上会看到红色警告。这对网络分区时的可用性是好事——宁可保留可能已死的实例，也不要把整个注册表清空——但排障时要知道它只是“保护”，不代表所有实例都健康。

和 ZooKeeper、Consul 比，Eureka 明确选择 AP：不追求强一致，节点之间异步复制，允许短时间注册表不一致。服务发现的核心诉求是“还能找到可用实例”，而不是“每个节点看到的列表完全一样”，这个取舍在当时的 Spring Cloud 生态里是主流选择。Eureka 2.0 的开源开发在 2018 年已经停止，社区出现不少迁移讨论，但 1.x 仍在维护，Finchley / Greenwich 里继续作为默认选择。

## Ribbon：客户端负载均衡

Eureka 解决“有哪些实例”，Ribbon 解决“这次调哪个”。在 `RestTemplate` 上加 `@LoadBalanced`，URL 写服务名：

```java
@Bean
@LoadBalanced
public RestTemplate restTemplate() {
    return new RestTemplate();
}

String resp = restTemplate.getForObject(
        "http://inventory-service/stock/{sku}", String.class, sku);
```

拦截器会把 `inventory-service` 替换成从注册表选出的 `ip:port`。默认规则是轮询 `RoundRobinRule`，常见可选还有 `RandomRule`、`AvailabilityFilteringRule`（过滤多次失败或并发高的实例）、`WeightedResponseTimeRule`（按响应时间动态权重），可以通过 `@RibbonClient` 的配置类或配置文件覆盖。

两个容易忽略的点：Ribbon 的客户端是懒加载的，第一次调用某个服务名时会创建上下文、拉取实例，可能表现为首个请求特别慢，可以打开 `ribbon.eager-load.enabled` 预热；另外 Ribbon 自己有连接和读取超时以及重试参数，必须和 Feign、HTTP 客户端的超时一起看，否则实际生效的是更短的那个。

## Feign：声明式 HTTP 调用

Feign 把 HTTP 调用变成接口：

```java
@FeignClient(name = "inventory-service",
             fallbackFactory = InventoryFallbackFactory.class)
public interface InventoryClient {

    @GetMapping("/stock/{sku}")
    StockDTO getStock(@PathVariable("sku") String sku);

    @PostMapping("/stock/lock")
    Result lock(@RequestBody LockRequest request);
}
```

启动类加 `@EnableFeignClients`，Feign 为接口生成代理，底层依然通过 Ribbon 做服务发现和负载均衡。路径参数和请求体的注解必须写清楚，`@PathVariable` 不加 value 在编译参数名保留不完整时会报错；GET 请求带复杂对象时 Feign 默认的编码方式可能让服务端收不到参数，通常改成显式 `@RequestParam` 或把查询条件拆成简单类型。

排查调用问题可以调高日志：Feign 的 `Logger.Level` 设成 `FULL`（默认只输出基本信息），能看到请求 URL、header 和响应状态，但注意日志量，只建议在排障时临时开启。

## 踩坑与选型边界

- **重试放大**：Ribbon 重试只对幂等的 GET 安全。POST 下单如果超时重试，可能生成两笔订单。要么关闭非幂等接口的重试，要么用业务幂等号兜底。
- **缓存延迟导致调不到新实例**：新扩容的实例要等调用方拉取并刷新缓存后才会收到流量，压测和大促扩容要提前预热，或者结合健康检查把流量导过去。
- **超时要统一规划**：常见错误是 Hystrix 线程超时设得最短，先熔断了，但业务以为是下游接口慢。多层调用的超时应当是外侧略大于内侧，并留出重试预算。
- **注册中心不是配置中心**：不能把业务动态配置塞进 Eureka 元数据，它的重启和缓存机制都不适合。
- **没有服务端负载均衡**：Ribbon 是客户端负载均衡，每个调用方都有一份注册表，服务数量大时内存和连接数会上升，但小规模系统比引入集中式代理更简单。

这套组合在 2019 年初还是最容易上手的微服务入门栈：注册中心、负载均衡、声明式调用各司其职，但每加一层都有超时、重试、缓存、降级的边界要配。先把这些边界在测试环境里验证清楚，再谈服务治理。
