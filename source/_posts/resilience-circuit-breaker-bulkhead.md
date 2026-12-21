---
title: "高可用架构：熔断、降级、隔离与重试"
date: 2021-09-07 20:20:00
description: "从超时预算出发，梳理重试放大、熔断、隔离、限流与降级之间的依赖关系，结合 Resilience4j 配置与切面顺序示例，分析重试风暴、慢调用漏判和降级错误等组合陷阱。"
categories:
  - 架构与分布式
tags:
  - 高可用
  - 微服务
cover: /img/covers/resilience-circuit-breaker-bulkhead.svg
---

导出接口变慢时常见连锁反应：调用方线程池被占满，重试把下游 QPS 推高一截，结果连不依赖导出功能的主流程也开始超时。单独看每个机制都没问题，超时 10 秒、重试 3 次、熔断阈值 50%、降级兜底都有；组合起来的预算和顺序没人算过，保护手段反而成了故障放大器。高可用最终要落到一条路径上：依赖失败时仍能守住核心链路；给每个远程调用堆注解解决不了这个问题。

<!-- more -->

## 超时是其他机制的前提

没有超时，线程会被卡死的下游无限期占住，重试、熔断、隔离都失去意义。HTTP 客户端要区分连接超时和读取超时，RPC 要设置调用超时，数据库要有查询超时。超时还要有预算意识：网关入口给 1 秒，业务服务调用下游最多分 400 到 500 毫秒，再把重试等待算进去，总耗时不能超过上一层的截止时间。更好的方式是把 Deadline 随请求一路传下去，gRPC 的 Deadline 会自动传播，下游能感知自己还剩多少时间，不会出现调用方已经放弃、下游还在白干活的情况；HTTP 场景需要在网关或拦截器里显式传递剩余时间。

超时之后才谈重试。重试只适用于瞬时故障，并且要满足几个条件：接口幂等，或者请求携带幂等键；尝试次数很少，通常总次数不超过两三次；两次尝试之间有带随机抖动的退避。把退避写成固定间隔，下游恢复的瞬间所有客户端会同时重试，形成新的尖峰。更重要的是控制总量：如果每层失败后重试两次，单层最多三次尝试，三层调用链最坏会放大到 27 倍，所以生产上一般只在最靠近用户的一层做有限重试，或者给重试加预算，例如重试请求不超过正常请求的 10%，超出就直接失败。

```yaml
resilience4j:
  circuitbreaker:
    instances:
      inventory:
        slidingWindowType: COUNT_BASED
        slidingWindowSize: 20
        minimumNumberOfCalls: 20
        failureRateThreshold: 50
        slowCallDurationThreshold: 400ms
        slowCallRateThreshold: 60
        waitDurationInOpenState: 10s
        permittedNumberOfCallsInHalfOpenState: 3
  bulkhead:
    instances:
      inventory:
        maxConcurrentCalls: 30
        maxWaitDuration: 10ms
  retry:
    instances:
      inventory:
        maxAttempts: 2
        waitDuration: 100ms
        retryExceptions:
          - java.io.IOException
          - java.util.concurrent.TimeoutException
```

配合把 HTTP 客户端的读取超时设为 400 毫秒，`maxAttempts: 2` 表示最多尝试两次，也就是失败后再重试一次：最坏路径是两次调用加 100 毫秒等待，约 900 毫秒，仍落在上游 1 秒预算内。`retryExceptions` 只列了 I/O 和超时异常，没有把熔断器打开时抛出的 `CallNotPermittedException` 放进去，否则熔断已经拒绝请求了，重试层还会白白再试一次。`minimumNumberOfCalls` 默认 100，COUNT_BASED 模式下如果大于窗口大小会被压到窗口大小，但显式写成 20 更清楚。`waitDuration` 是固定等待，生产里通常通过 `intervalFunction` 换成指数退避加随机抖动，避免恢复瞬间的重试同步。

## 熔断、隔离与限流各管什么

熔断器是一个有状态开关：关闭时按滑动窗口统计失败率和慢调用率，超过阈值进入打开状态，请求直接快速失败；等待一段时间后进入半开状态，只放行少量探测请求，按这批请求的结果决定恢复关闭还是重新打开。两个配置最容易被忽略。窗口大小太小时偶发抖动就会误触发，太大则故障反应迟钝；`minimumNumberOfCalls` 决定达到多少次调用才开始计算比率，调用量稀疏的服务把它设成默认值 100，可能很久都不熔断。另一个是慢调用：下游如果稳定地在 3 秒后返回 200，失败率永远是 0，只按异常比例判断的熔断器不会打开；把 `slowCallDurationThreshold` 和 `slowCallRateThreshold` 一起配上，慢调用占比超标也会触发熔断。半开状态放行的探测请求数由 `permittedNumberOfCallsInHalfOpenState` 决定，示例里是 3，这批请求统计完再决定关闭还是重新打开。

舱壁隔离解决的是资源被单一依赖拖垮的问题。线程池隔离给每个下游分配独立线程池和有界队列，某个依赖变慢最多占满自己的池子，不会耗尽 Tomcat 的工作线程；代价是额外的线程数量和上下文切换开销。信号量隔离只限制并发数、不切换线程，更轻量，但要求调用本身有可靠超时，否则持有信号量的线程可能一直阻塞。在 2021 年主流的线程池模型下，核心链路和非核心依赖如果共用容器线程池，至少应该把非核心依赖做信号量或线程池隔离，或者直接拆成独立服务部署。

限流保护系统自身或下游的容量上限，常用令牌桶和漏桶：令牌桶允许一定突发，适合有波峰的业务；漏桶按固定速率流出，适合约束下游流量。限流要区分流量等级，入口全局限流之外，资源紧张时优先砍掉非核心流量，不要对所有请求一视同仁地丢弃。降级是前几种机制触发后的业务出口：读请求可以返回本地缓存、默认值、空列表或关闭某个功能开关；写请求一般快速失败，配合异步补偿或消息重试。降级逻辑必须短、本地、无远程依赖，而且不能破坏业务正确性，比如权限查询降级返回空列表，被上层当成“没有限制”就会变成越权漏洞；库存查询返回 0 会被当成售罄，需要明确用“未知”状态表达。

## 在代码里组合它们

Spring 项目里用 Resilience4j 时，注解的书写顺序和切面的包裹顺序无关，包裹关系由各切面的优先级控制。默认嵌套顺序是 `Retry(CircuitBreaker(RateLimiter(TimeLimiter(Bulkhead(Function)))))`，Retry 在最外层；希望熔断器在最外层、重试在内层、舱壁最靠近调用时，需要显式调整 order，Spring 中数值越小优先级越高、越靠外：

```yaml
resilience4j:
  circuitbreaker:
    circuitBreakerAspectOrder: 1
  retry:
    retryAspectOrder: 2
```

```java
@CircuitBreaker(name = "inventory", fallbackMethod = "fallbackInventory")
@Retry(name = "inventory")
@Bulkhead(name = "inventory")
public InventoryDTO queryInventory(Long skuId) {
    // 底层 HTTP 客户端配置连接超时与 400ms 读取超时
    return inventoryClient.getStock(skuId);
}

public InventoryDTO fallbackInventory(Long skuId, Throwable ex) {
    // 只读本地过期缓存，不发起远程调用，并记录降级指标
    metrics.counter("inventory.fallback").increment();
    return localCache.get(skuId).orElse(InventoryDTO.unknown(skuId));
}
```

这样重试在内层尝试，最终仍失败时异常冒泡到熔断器，由熔断器记录一次逻辑失败并调用降级；熔断打开期间外层快速失败直接进降级，不再触发内层重试。顺序反过来的问题很隐蔽：如果 Retry 在外层、带 fallback 的 CircuitBreaker 在内层，内层 fallback 把异常吞掉并返回一个正常值，外层重试根本感知不到失败，会以为请求成功。另外，熔断器和舱壁默认按进程实例各自统计，十个调用方副本就有十份状态。好处是故障隔离细粒度，坏处是某台机器网络抖动会先把自己这边的熔断打开，而全局监控看起来还正常。排查时要对着具体实例看熔断状态、慢调用计数和舱壁拒绝数，不要只盯着入口大盘。

## 会把故障放大的几种组合

这几种组合在线上都不少见。超时没配就配重试，下游卡 10 秒，每次重试也要等 10 秒，数据库连接和线程被拉得更长，重试只是把请求数乘了几倍。所有层都做重试且没有退避抖动，故障恢复时形成重试风暴。对写接口不加判断地重试，可能导致重复扣款或重复下单，幂等键必须由业务层保证，不能寄希望于网络不会重试。降级方法里又去调用另一个依赖，或者把主流程异常吞掉返回 `null`，结果故障从超时变成空指针和脏数据。舱壁队列设得很大甚至无界，排队时间远远超过调用超时，请求在队列里等到超时再被拒绝，指标上看起来“没报错”，实际上都在排队。

比较稳妥的推进顺序是：先给所有外部依赖列清单，区分强依赖和弱依赖，逐条配超时和 Deadline；接着为核心依赖做隔离并确认连接池分隔；然后上熔断，重点看慢调用指标；重试和降级放在后面，每一次降级都要有业务确认和告警。压测时专门把某个下游注入延迟和 50% 错误，确认核心链路耗时还在预算内、降级指标有增长、没有出现大面积线程耗尽，这比只对着配置参数检查可靠得多。

## 参考文档

- [Martin Fowler — CircuitBreaker](https://martinfowler.com/bliki/CircuitBreaker.html)
- [Azure Architecture Center — Circuit Breaker Pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/circuit-breaker)
- [Resilience4j Documentation — CircuitBreaker](https://resilience4j.readme.io/docs/circuitbreaker)
- [Resilience4j Documentation — Bulkhead](https://resilience4j.readme.io/docs/bulkhead)
- [AWS Builders' Library — Timeouts, retries, and backoff with jitter](https://builder.aws.com/content/3EumjoZascWd1oZiEgL8ORlv3qE/timeouts-retries-and-backoff-with-jitter)
