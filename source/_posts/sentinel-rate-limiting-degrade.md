---
title: "Sentinel 限流降级：规则与滑动窗口"
date: 2020-02-06 23:31:00
description: "拆解 Sentinel 的滑动窗口统计、流控与熔断规则，结合热点参数限流和规则持久化到 Nacos，说明资源命名、异常统计与控制台写回等容易出错的地方。"
categories:
  - 架构与分布式
tags:
  - Sentinel
  - 限流
cover: /img/covers/sentinel-rate-limiting-degrade.svg
---

调用方重试可能使查询接口耗尽线程池，连健康检查也开始超时。单个接口的绝对 QPS 未必很高，慢依赖与重试叠加仍会占用本服务资源。单机信号量可以限制并发，熔断、规则管理和统计需要另行实现；Sentinel 提供 Slot 责任链、规则模型和控制台，接入时需要核对统计结构与规则范围。

<!-- more -->

## 处理器链与资源名

调用 `SphU.entry("orderQuery")` 时，Sentinel 会为这次调用构造一条责任链 `ProcessorSlotChain`。默认链上的 Slot 各管一件事：`NodeSelectorSlot` 建调用树，`ClusterBuilderSlot` 汇总资源的全局统计，`LogSlot` 记录日志，`StatisticSlot` 记录通过、拒绝、耗时和异常，
后面的 `AuthoritySlot`、`SystemSlot`、`ParamFlowSlot`、`FlowSlot`、`DegradeSlot` 再依次做来源鉴权、系统保护、热点参数、流控和熔断判断。

请求正常返回或抛异常后 `entry.exit()`，`StatisticSlot` 会把这次调用补记完整。

限流和熔断都依赖前面的统计结果，统计记了什么，决定了规则准不准。另一个直接后果是资源名。通过 Spring Cloud Alibaba 自动接入时默认走 Servlet Filter，资源名是请求的真实 URI，比如 `/api/order/123`，REST 风格接口如果不做归一化，每个 ID 都会成为一个新资源；Sentinel 的资源数有上限（目前约 6000），超出后新增资源的规则不生效，规则也会因为名字对不上而永远不命中。

解决办法是实现 `UrlCleaner` 把 `/api/order/123` 清洗成 `/api/order/{id}` 或 `/api/order/*`。Sentinel 1.7.1 起额外提供了 `sentinel-spring-webmvc-adapter`，用 `SentinelWebInterceptor` 直接从 Spring MVC 的 URL pattern 取资源名；

如果用的是捆绑 Sentinel 1.7.0 的 Spring Cloud Alibaba 2.1.1，需要显式引入这个适配模块。注解方式 `@SentinelResource` 的资源名要和规则保持一致，手写 `SphU.entry` 的名字同理。

来源限流也依赖上下文。`limitApp` 规则按调用来源生效，但来源不是自动就有的，需要 Web 适配里的 `RequestOriginParser` 或手动 `ContextUtil.enter(contextName, origin)` 指定；不指定来源时 `limitApp=default` 只对默认来源生效，排查“规则配了为什么没拦”时先确认这一点。

## 滑动窗口怎么统计 QPS

Sentinel 1.7 的秒级统计落在 `ArrayMetric` 上，底层是 `LeapArray`：默认采样 2 个桶，统计周期 1000ms，所以每个桶宽 500ms。每个桶有 `windowStart` 和计数器，`windowStart` 按 `time - time % windowLength` 对齐；时间跨过旧桶后，环形数组会复用那个槽位并清零重新计数。判断 QPS 时把当前周期内所有未过期的桶加起来。

固定窗口的缺陷在边界处最明显：上一秒最后 100ms 和下一秒最前 100ms 各放行 100 次，跨边界的一瞬间实际就放过了接近 200 QPS，而两个计数各自都没超过阈值。滑动窗口把窗口切成小格，能平滑一部分边界突刺。不过 Sentinel 默认只切两格，精度是 500ms 粒度，这是用少量内存换统计速度的折中；如果业务对瞬时突发极其敏感，单靠 QPS 规则不够，还要配合线程数限流或调用方的令牌桶。想调整精度可以改采样桶数，代价是每个资源的内存占用增加。

## 流控、熔断与热点参数

流控规则里除了 QPS 和线程数两个维度，还有直接、关联、链路三种流控模式。控制效果常见的有三种：默认快速失败；Warm Up 冷启动预热，默认 `coldFactor=3`，阈值从 `count/3` 开始，在预热时长（默认 10 秒）内逐步升到 `count`，适合刚启动时缓存未热的服务；匀速排队按固定间隔放行，超时等待（默认 `maxQueueingTimeMs=500`）的请求直接拒绝。

匀速排队是让调用线程 `sleep` 等名额，能保护下游，但会占用入口线程，排队时间设长了反而拖垮线程池。

降级规则在 1.7 里有三种：平均 RT、异常比例、异常数量。前两者默认按 1 秒窗口统计，异常数量按 1 分钟窗口统计；触发后直接进入熔断降级状态，持续 `timeWindow` 秒后自动恢复放行，不会经过半开探测阶段（使用异常数量策略时，`timeWindow` 应设得大于 60 秒，否则窗口尚未滑过可能立刻再次触发）。

```java
// 流控：orderQuery 每秒最多 200 次，超出直接拒绝
FlowRule flow = new FlowRule("orderQuery");
flow.setGrade(RuleConstant.FLOW_GRADE_QPS);
flow.setCount(200);
flow.setStrategy(RuleConstant.STRATEGY_DIRECT);
flow.setControlBehavior(RuleConstant.CONTROL_BEHAVIOR_DEFAULT);
FlowRuleManager.loadRules(Collections.singletonList(flow));

// 降级：默认 1 秒窗口内异常比例超过 50% 且请求数不少于 5，熔断 10 秒
DegradeRule degrade = new DegradeRule("orderQuery");
degrade.setGrade(RuleConstant.DEGRADE_GRADE_EXCEPTION_RATIO);
degrade.setCount(0.5);
degrade.setMinRequestAmount(5);
degrade.setTimeWindow(10);
DegradeRuleManager.loadRules(Collections.singletonList(degrade));
```

这里有个容易漏掉的地方：`StatisticSlot` 只有在异常穿过资源边界时才记异常。如果在方法内部 `try/catch` 后返回一个失败对象，Sentinel 会认为这次调用成功，异常比例永远是 0。要么让异常抛出去，要么用 `Tracer.trace(throwable)` 显式上报。异常比例和平均 RT 策略都受 `minRequestAmount`（默认 5）保护，按默认 1 秒统计窗口计算，样本量足够才会判定熔断，避免偶发异常直接打断正常流量。

热点参数限流用 `ParamFlowRule`，按参数下标单独设定阈值，还能通过 `paramFlowItemList` 给某些热点值配置更低或更高的阈值。调用入口需要把参数传进统计链路，例如 `SphU.entry("orderQuery", EntryType.IN, 1, userId)`；`exit` 时也要带同样的参数 `entry.exit(1, userId)`，否则统计会对不上。

1.6 起内部改用令牌桶加 LRU 缓存保存每个参数值的令牌计数，容量有限（每个参数索引默认按 4000 乘以统计窗口秒数，整体有上限），基数特别大时旧值会被淘汰，统计会失真。参数例外项和集群流控只支持基本类型和字符串，传对象时按对象的相等性做键，最好在入口就传 `userId`、`skuId` 这类标量。

## 规则持久化到 Nacos

默认规则只存在内存里，应用重启就丢，控制台改规则也只影响当前实例内存，多实例之间还可能互相覆盖。生产上一般把规则放进配置中心，用 `ReadableDataSource` 在启动时加载，并监听变更动态推给内存（需要引入 `sentinel-datasource-nacos`）：

```java
// 启动时从 Nacos 拉取规则，变更时自动推送到 FlowRuleManager
ReadableDataSource<String, List<FlowRule>> flowDs = new NacosDataSource<>(
    nacosServerAddr, "sentinel-group", "order-query-flow-rules",
    source -> JSON.parseObject(source, new TypeReference<List<FlowRule>>() {}));
FlowRuleManager.register2Property(flowDs.getProperty());
```

对应的 Nacos 配置是一段 JSON 数组：

```json
[
  { "resource": "orderQuery", "limitApp": "default", "grade": 1,
    "count": 200, "strategy": 0, "controlBehavior": 0, "clusterMode": false }
]
```

控制台的修改通过 transport 接口直接写入客户端内存，开源控制台默认不写回 Nacos。缺少额外推送逻辑时，实例规则与配置中心可能不一致，后续 Nacos 变更还会覆盖控制台的临时修改。规则变更可以统一在 Nacos 进行，或改造控制台，使配置中心成为唯一数据源。多个应用共用 dataId 时，重名资源可能互相影响，应按应用拆分 dataId 或分组。

另外 Spring Cloud Alibaba 默认不会在启动时主动初始化 Sentinel，控制台可能要等第一个请求进来才看得到机器，加上 `spring.cloud.sentinel.eager=true` 并配置好 `transport.dashboard` 可以在启动时就注册。

注解里的 `blockHandler` 和 `fallback` 也容易混：前者只处理限流熔断抛出的 `BlockException`，方法签名要多一个 `BlockException` 参数且返回类型一致；后者处理业务异常。两者都配时，`BlockException` 会先走 `blockHandler`。基于注解的切面靠代理生效，同类内部自调用不经过代理，规则同样会失效。

资源名归一化、异常上报和单一规则数据源，需要在接入时分别验证。阈值由压测结果与下游容量确定，匀速排队或预热用于控制放行节奏；增加规则数量不能替代容量评估。

## 参考文档

- [Sentinel 文档 — 流量控制](https://sentinelguard.io/zh-cn/docs/flow-control.html)
- [Sentinel 文档 — 熔断降级](https://sentinelguard.io/zh-cn/docs/circuit-breaking.html)
- [Sentinel 文档 — 热点参数限流](https://sentinelguard.io/zh-cn/docs/parameter-flow-control.html)
- [Sentinel 文档 — 动态规则扩展](https://sentinelguard.io/zh-cn/docs/dynamic-rule-configuration.html)
- [sentinel 滑动窗口统计机制 — luoxn28](https://luoxn28.github.io/2019/06/29/sentinel-hua-dong-chuang-kou-tong-ji-ji-zhi/)
