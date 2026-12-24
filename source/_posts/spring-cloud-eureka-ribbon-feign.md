---
title: "Spring Cloud 微服务入门：Eureka、Ribbon 与 Feign"
date: 2019-02-16 15:55:00
description: "用 Eureka、Ribbon 和 Feign 搭建基础微服务调用链，解释注册续约与感知延迟、自我保护、客户端负载均衡以及超时重试的配置边界，并列出实际使用中容易误判的地方。"
categories:
  - 架构与分布式
tags:
  - Spring Cloud
  - 微服务
cover: /img/covers/spring-cloud-eureka-ribbon-feign.svg
---

服务拆开之后，调用方先碰到的是地址问题。订单服务调库存服务，本地开发写 `127.0.0.1:8081`，测试环境改测试机 IP，上线再改一遍，扩容后还要手动加实例。注册中心要解决的是让调用方用服务名找到当前所有可用实例，把地址从配置里拿出来。

<!-- more -->

## Eureka：注册、续约与感知延迟

以 Spring Cloud Greenwich / Finchley 这套版本为例（分别对应 Spring Boot 2.1.x 和 2.0.x），注册中心引入 `spring-cloud-starter-netflix-eureka-server`，启动类加 `@EnableEurekaServer`；客户端引入 `spring-cloud-starter-netflix-eureka-client`，配置 `eureka.client.service-url.defaultZone` 即可自动注册和拉取注册表。

实例默认每 30 秒发一次心跳续约，服务端 90 秒（连续 3 次）没收到续约就认为租约过期；客户端每 30 秒拉取一次注册表。服务端还有两层响应缓存：读写缓存默认 180 秒过期，只读缓存每 30 秒从读写缓存同步一次。这些间隔叠起来，决定了“实例下线后调用方多久不再调用它”：正常关闭时会主动 cancel，但进程被 `kill -9` 时只能等租约过期，再加上服务端缓存和客户端拉取周期，最坏可能有几十秒到一两分钟。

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

把心跳和过期时间调小可以缩短感知延迟，代价是网络轻微抖动就可能误剔除实例，要结合内网稳定性权衡。而且 Eureka 的自我保护机制默认按每实例每 30 秒一次心跳来估算期望值：如果改了客户端心跳间隔，却忘了同步调整 `eureka.server.expected-client-renewal-interval-seconds`，自我保护的计算就会失真。

自我保护本身看的是最近一分钟收到的心跳数：低于“注册实例数 × 2 × 0.85”这个阈值时，服务端判断更可能是自己网络出了问题，而非大批实例同时挂了，于是停止剔除租约，控制台会显示红色警告，阈值每 15 分钟重新计算一次。即便没进入自我保护，单次清理任务最多也只剔除注册表约 15% 的实例，避免一次误清空。排障时要清楚它只负责保护，不保证列表里的实例都健康，调用方仍需重试和熔断。

和 ZooKeeper、Consul 相比，Eureka 明确选择 AP：节点间异步复制，允许短时间注册表不一致。服务发现要保证的是“还能找到可用实例”，并不要求每个节点看到完全一样的列表。2018 年 Netflix 宣布 Eureka 2.0 开源分支不再继续，1.x 仍在维护，Finchley / Greenwich 里它依然是默认选择。

## Ribbon：客户端负载均衡

Eureka 解决“有哪些实例”，Ribbon 解决“这次调哪个”。在 `RestTemplate` 上加 `@LoadBalanced`，URL 直接写服务名：

```java
@Bean
@LoadBalanced
public RestTemplate restTemplate() {
    return new RestTemplate();
}

// 调用时 URL 的 host 是服务名，不是真实地址
String resp = restTemplate.getForObject(
        "http://inventory-service/stock/{sku}", String.class, sku);
```

拦截器会把 `inventory-service` 解析成从注册表选出的 `ip:port`。默认规则是轮询 `RoundRobinRule`，常用备选有 `RandomRule`、`AvailabilityFilteringRule`（过滤连续失败或并发连接数超阈值的实例）、`WeightedResponseTimeRule`（按平均响应时间动态算权重，样本不足时先退回轮询）。切换规则可以通过 `@RibbonClient(name = "inventory-service", configuration = ...)` 指定配置类，配置类要放在组件扫描路径之外，避免变成全局配置；也可以用属性 `inventory-service.ribbon.NFLoadBalancerRuleClassName`。

几个容易踩的点：

- Ribbon 的客户端上下文是懒加载的，第一次调用某个服务名要创建上下文、拉取实例列表，首个请求会明显偏慢。可以打开 `ribbon.eager-load.enabled=true` 并列出 `ribbon.eager-load.clients` 预热。
- Spring Cloud 里 Ribbon 的默认连接超时和读取超时都是 1000 ms，重试默认 `MaxAutoRetries=0`、`MaxAutoRetriesNextServer=1`，也就是最多换一台实例再试一次。
- `OkToRetryOnAllOperations` 默认为 `false`：GET 请求会在读超时等错误上重试，非 GET 请求只在连接建立失败这类情况下重试。POST 并非绝对不会被重试，非幂等接口要么显式缩小重试范围，要么用业务幂等号兜底。
- Netflix 已经把 Ribbon 转入维护状态，社区后续的替代方向是 Spring Cloud LoadBalancer；在 Greenwich 版本里 Ribbon 是默认实现，排查问题时先看它实际加载的规则和配置。

## Feign：声明式 HTTP 调用

Feign 把 HTTP 调用写成一个接口：

```java
@FeignClient(name = "inventory-service",
             fallbackFactory = InventoryFallbackFactory.class)
public interface InventoryClient {

    @GetMapping("/stock/{sku}")
    StockDTO getStock(@PathVariable("sku") String sku);

    @PostMapping("/stock/lock")
    Result lock(@RequestBody LockRequest request);
}

@Component
public class InventoryFallbackFactory implements FallbackFactory<InventoryClient> {
    @Override
    public InventoryClient create(Throwable cause) {
        return new InventoryClient() {
            // 返回降级结果或抛出可识别的业务异常
            @Override public StockDTO getStock(String sku) { return StockDTO.unknown(sku); }
            @Override public Result lock(LockRequest req) { return Result.fail("inventory unavailable"); }
        };
    }
}
```

启动类加 `@EnableFeignClients`，Feign 为接口生成代理，底层仍通过 Ribbon 做服务发现和负载均衡，走的是 Spring MVC 的注解契约，所以 `@PathVariable`、`@RequestParam`、`@RequestBody` 的含义和 Controller 一致。`@PathVariable` 建议显式写 value，不要依赖编译时保留参数名。使用 `fallback` 或 `fallbackFactory` 需要启用 Hystrix：`feign.hystrix.enabled=true`，这个开关从 Dalston 起默认是关闭的，忘记打开时降级类根本不会被调用。

排查请求问题时可以打开 Feign 日志，但有三个条件：Feign 默认的 `Logger.Level` 是 `NONE`，要配置成 `BASIC`、`HEADERS` 或 `FULL`；对应接口的 logger 级别必须设为 `DEBUG`，例如 `logging.level.com.example.client.InventoryClient=DEBUG`；属性方式可以写 `feign.client.config.default.loggerLevel: full`。`FULL` 会打印请求体和响应体，流量大时日志量很可观，只在排障时临时开启。

## 超时与重试怎么配

超时最容易出问题的地方在于 Feign 和 Ribbon 两套配置容易互相覆盖。Feign 自身的默认 `Request.Options` 是连接 10 秒、读取 60 秒，但在 `LoadBalancerFeignClient` 里默认实例不会主动覆盖 Ribbon 的 1 秒超时；只有显式配置了 `feign.client.config.<name>.connectTimeout` / `readTimeout`，或者向容器注册了自定义的 `Request.Options` Bean 时，Feign 才会把这组超时作为 `configOverride` 传给 Ribbon，导致 Ribbon 侧的超时配置失效。比较稳妥的做法是统一通过 `feign.client.config.<name>.connectTimeout` 和 `readTimeout` 维护，避免两套配置各写各的。Feign 自身的重试器默认不重试，重试主要来自 Ribbon。

如果启用了 Hystrix，其命令超时默认 1000 ms，应当覆盖 Ribbon 的最大尝试时间（连接超时 + 读取超时 + 重试预算），否则内层还在重试，外层已经熔断。没有 Hystrix 时，也要保证网关超时大于服务调用超时。多层超时从外到内递减，顺序别反。

注册表缓存也会带来延迟：新扩容的实例要等调用方刷新本地实例列表后才收到流量，压测或扩容前最好提前预热，并确认健康检查通过。Eureka 元数据不适合塞业务动态配置，它的缓存和刷新机制都不适合这个用途。每个调用方都持有一份注册表，服务规模很大时内存和连接数会上升；小规模系统这样比引入集中式代理简单。

注册中心、负载均衡和声明式调用各管一层，每加一层就多一组超时、重试、缓存和降级的取舍。上线前在测试环境把这些边界逐个验证清楚，比在线上升级版本后慢慢试错省事得多。

## 参考文档

- [Spring Cloud Netflix — Service Discovery: Eureka Server](https://cloud.spring.io/spring-cloud-netflix/multi/multi_spring-cloud-eureka-server.html)
- [Spring Cloud Netflix — Client Side Load Balancer: Ribbon](https://cloud.spring.io/spring-cloud-netflix/multi/multi_spring-cloud-ribbon.html)
- [Spring Cloud OpenFeign 2.1.x Reference](https://cloud.spring.io/spring-cloud-openfeign/2.1.x/single/spring-cloud-openfeign.html)
- [Part 1: Creating microservice using Spring Cloud, Eureka and Zuul](https://piotrminkowski.com/2017/02/05/part-1-creating-microservice-using-spring-cloud-eureka-and-zuul/)
- [Using Netflix OSS + Spring Cloud Netflix: Part 1](https://dzone.com/articles/example-of-using-netflix-oss-spring-cloud-netflix)
