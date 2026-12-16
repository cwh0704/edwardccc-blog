---
title: "Sentinel 限流降级：规则与滑动窗口"
date: 2020-02-06 23:31:00
description: "拆解 Sentinel 的滑动窗口统计结构、流控与熔断降级规则，结合热点参数限流和规则持久化到 Nacos 的配置，记录资源命名、异常统计和规则覆盖等容易踩的坑。"
categories:
  - 架构与分布式
tags:
  - Sentinel
  - 限流
cover: /img/covers/sentinel-rate-limiting-degrade.svg
---

上周一个查询接口在晚高峰被调用方的重试打满，线程池耗尽后连健康检查都开始超时。单个接口的 QPS 其实并不高，问题是入口没有任何隔离，下游某个慢依赖把重试全部放大到了本服务。团队当时正在选限流组件，Sentinel 的规则模型和控制台比手写信号量完整得多，就借着这次改造把它接进了网关和几个核心服务。这篇记录它的统计结构、规则配置和落地时容易踩的点。

<!-- more -->

## 一条请求在 Sentinel 里经过什么

调用 `SphU.entry("orderQuery")` 时，Sentinel 会为这次调用构造一条责任链，也就是 `ProcessorSlotChain`。默认链上的几个 Slot 各管一件事：`NodeSelectorSlot` 建调用树，`ClusterBuilderSlot` 汇总资源的全局统计，`StatisticSlot` 记录通过、拒绝、耗时和异常，后面的 `AuthoritySlot`、`SystemSlot`、`ParamFlowSlot`、`FlowSlot`、`DegradeSlot` 再依次做鉴权、系统保护、热点参数和流控熔断判断。请求正常返回或抛异常后 `entry.exit()`，`StatisticSlot` 再把这次的 RT 或异常补记进去。

理解这一点很关键：**限流和熔断都依赖前面的统计结果**，所以统计到底记了什么，决定了规则准不准。另一个直接后果是资源名。Spring MVC 接入后，默认资源名是 URL 模式，比如 `/api/order/{id}` 而不是带具体 ID 的路径；如果规则里手写成 `/api/order/123`，或者注解里的名字和 `SphU.entry` 用的名字不一致，规则永远不会命中，排查时还很难发现。

## 滑动窗口怎么统计 QPS

Sentinel 1.7 的秒级统计落在 `ArrayMetric` 上，底层是 `LeapArray`：默认采样 2 个桶，一个统计周期 1000ms，所以每个桶宽 500ms。每个桶有 `windowStart` 和计数器，`windowStart` 按 `time - time % windowLength` 对齐；时间跨过旧桶后，环形数组会复用那个槽位并清零重新计数。判断 QPS 时把当前周期内所有未过期的桶加起来。

为什么不用固定窗口？固定窗口在边界处会放过两倍流量：上一秒最后 100ms 和下一秒最前 100ms 各放行 100 次，跨边界的一瞬间就超过了 100 QPS 的约束。滑动窗口把窗口切成小格，能部分平滑这种突刺。不过 Sentinel 默认只切两格，精度是 500ms 粒度，这是用少量内存换统计速度的折中；如果业务对瞬时突发极其敏感，单靠 QPS 规则不够，还需要配合线程数限流或调用方侧的令牌桶。

## 流控、熔断与热点参数

流控规则里除了 QPS 和线程数两个维度，还有直接、关联、链路三种流控模式。控制效果常见的有三种：默认直接拒绝；Warm Up 冷启动预热，默认 `coldFactor=3`，阈值从 `count/3` 开始，在预热时长内逐步升到 `count`，适合刚扩容或刚启动时缓存未热的服务；匀速排队则按固定间隔放行，超时等待的请求直接拒绝。要留意匀速排队是让调用线程 `sleep` 等名额的，能保护下游，但会占用入口线程。

降级规则在 1.7 里有三种：平均 RT、异常比例、异常数量，触发后进入熔断状态，持续 `timeWindow` 秒；熔断结束时放行一个探测请求，成功就闭合，失败就重新计时。

```java
// 流控：orderQuery 每秒最多 200 次，超出直接拒绝
FlowRule flow = new FlowRule("orderQuery");
flow.setGrade(RuleConstant.FLOW_GRADE_QPS);
flow.setCount(200);
flow.setControlBehavior(RuleConstant.CONTROL_BEHAVIOR_DEFAULT);
FlowRuleManager.loadRules(Collections.singletonList(flow));

// 降级：1 秒内异常比例超过 50% 且请求数不少于 5，熔断 10 秒
DegradeRule degrade = new DegradeRule("orderQuery");
degrade.setGrade(RuleConstant.DEGRADE_GRADE_EXCEPTION_RATIO);
degrade.setCount(0.5);
degrade.setMinRequestAmount(5);
degrade.setStatIntervalMs(1000);
degrade.setTimeWindow(10);
DegradeRuleManager.loadRules(Collections.singletonList(degrade));
```

这里有个统计上的坑：`StatisticSlot` 只有在异常穿过资源边界时才记异常。如果在方法内部 `try/catch` 后返回一个失败对象，Sentinel 会认为这次调用成功，异常比例永远是 0。要么让异常抛出去，要么用 `Tracer.trace(throwable)` 显式上报。

热点参数限流用 `ParamFlowRule`，按参数下标单独设定阈值，还能给某些热点值单独配置更低或更高的阈值。它依赖调用入口把参数传给统计链路，`SphU.entry` 需要带上参数，例如 `SphU.entry("orderQuery", EntryType.IN, 1, userId)`；参数只支持基础类型和字符串，复杂对象没法直接做热点统计。内部用 LRU 结构保存参数值对应的统计桶，参数基数特别大时会频繁淘汰，热点统计会失真。

## 规则持久化与落地时的问题

默认规则只存在内存里，应用重启就丢，控制台改规则也只影响当前实例，多实例之间还会互相覆盖。生产上一般把规则放进配置中心，用 `ReadableDataSource` 在启动时加载，并监听变更动态推给内存：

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

第一个坑是开源控制台并不负责写回 Nacos。控制台里的修改走内存推送，如果不额外改造控制台的推送逻辑，Nacos 里的配置和实例里的规则很容易不一致，下次有人改 Nacos 又会把控制台的临时修改冲掉，团队最后约定只允许在 Nacos 上改规则。第二个坑是 Nacos 的 dataId 被多个应用共用时，资源名撞车会让规则互相串，最好按应用拆分 dataId。第三个坑是 `blockHandler` 和 `fallback` 的区别：前者只处理限流熔断抛出的 `BlockException`，方法签名要多一个 `BlockException` 参数且返回类型一致；后者处理业务异常。两者都配时，`BlockException` 会先走 `blockHandler`。另外，基于注解的切面靠代理生效，同类内部自调用不会经过代理，规则同样会失效。

总结下来，Sentinel 上手很快，真正决定效果的是资源名统一、异常上报完整、规则只有一处数据源这三件事。限流阈值本身反而应该先用压测和下游容量倒推，再用匀速排队或预热做缓冲，不能拍脑袋填一个数字就结束。
