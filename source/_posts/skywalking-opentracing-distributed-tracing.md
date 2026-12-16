---
title: "链路追踪：SkyWalking 与 OpenTracing"
date: 2020-09-07 21:33:00
description: "梳理 Trace 与 Span、跨进程上下文传播和采样机制，结合 SkyWalking 8.x Agent 接入与 OpenTracing 埋点示例，分析跨线程、跨消息队列的链路断点以及存储选型等实践坑点。"
categories:
  - 云原生
tags:
  - 链路追踪
  - SkyWalking
cover: /img/covers/skywalking-opentracing-distributed-tracing.svg
---

在本地复现一个慢接口时，日志里只有三段互不关联的耗时：进入 Controller、调用下游返回、查询 Redis 返回，加起来不到 100ms，用户却等了 1.5 秒。把服务接上 SkyWalking Agent 再压一次，调用链清楚地显示时间主要耗在一次序列化上。那是我第一次直观感受到：没有 traceId 的日志像散落的拼图，链路追踪不是用来看拓扑图的。

<!-- more -->

## Trace、Span 与上下文传播

一次请求在分布式系统里经过的所有操作组成一棵 Trace 树。每个节点是一个 Span，记录操作名、开始与结束时间、标签、事件日志，以及 `traceId`、`spanId`、`parentSpanId`。Trace 把所有 Span 串起来，Span 之间的父子关系还原出调用顺序和耗时占比。OpenTracing 把这些概念标准化成一组 API：`Tracer` 负责创建和注入上下文，`Span` 表示一个操作，`Scope` 表示当前线程里激活的 Span（底层通常借 ThreadLocal 实现）。

手动埋点的写法大致如下，重点是每个 Span 必须成对 `finish`，异常也要记录：

```java
public String calculateRoute(Order order) {
    Span span = tracer.buildSpan("calculate-route")
            .withTag("order.type", order.getType())
            .start();
    try (Scope ignored = tracer.activateSpan(span)) {
        return routeService.calc(order);       // 内部调用 tracer.activeSpan() 可取到当前 Span
    } catch (RuntimeException e) {
        Tags.ERROR.set(span, true);
        span.setTag("error.message", e.getMessage());
        throw e;
    } finally {
        span.finish();
    }
}
```

上下文传播是跨进程链路不断的关键。进程内靠 ThreadLocal 保存的当前 Span，离开进程时要注入到传输载体：HTTP 通常是请求头（如 B3 的 `X-B3-TraceId`，SkyWalking 用 `sw8`），RPC 用 attachment，消息队列放到消息 header。下游收到后提取出来作为父上下文，再创建自己的 Span。如果中间某个环节没传递，链路就断成两段，看起来每个服务都很快，实际上整体很慢。

OpenTracing 本身只定义接口，需要绑定具体实现。2019 年 OpenTracing 与 OpenCensus 合并成立了 OpenTelemetry，但站在 2020 年的工程视角，OpenTelemetry 的 API 和 SDK 还在快速迭代，现网已有系统直接用厂商 Agent 或者沿用 OpenTracing 工具包更现实。把业务代码对 OpenTracing API 的依赖控制在埋点边界内，将来切换实现才不会牵一发动全身。

## 接入 SkyWalking 8 与日志关联

SkyWalking 的 Agent 通过 Java Agent 在类加载时做字节码增强，自动埋点 Spring MVC、Dubbo、HTTP Client、JDBC、Redis 客户端、Kafka/RabbitMQ 等常见组件，对业务代码侵入很小。8.x 版本的后端称为 OAP，负责接收数据、聚合、查询，UI 单独部署；演示环境用内置 H2 就能跑，生产一般换 Elasticsearch 来存海量 Span。Agent 启动时只需要挂上参数：

```bash
java -javaagent:/opt/skywalking/agent/skywalking-agent.jar \
  -Dskywalking.agent.service_name=order-service \
  -Dskywalking.collector.backend_service=10.0.0.20:11800 \
  -Dskywalking.agent.sample_n_per_3_secs=50 \
  -jar order-service.jar
```

`sample_n_per_3_secs=50` 表示每 3 秒最多采样 50 条链路，负数表示全部采样。采样决策发生在入口，结果写进传播头，下游按同一决策继续记录，这样一条链路不会出现一半有一半无。但在入口按 QPS 阈值采样是头部采样：高流量时被采样掉的请求里可能恰好有那条报错或慢请求，事后无法补回。我的做法是低流量服务全采样，高流量服务按比例采样，同时确保错误日志里打印 traceId，至少能从日志定位到具体请求。

让日志和链路对上，是在 Logback 里引入 SkyWalking 的日志工具包，把 `%tid` 放进 pattern：

```xml
<dependency>
  <groupId>org.apache.skywalking</groupId>
  <artifactId>apm-toolkit-logback-1.x</artifactId>
  <version>8.0.0</version>
</dependency>
```

```xml
<appender name="CONSOLE" class="ch.qos.logback.core.ConsoleAppender">
  <encoder class="ch.qos.logback.core.encoder.LayoutWrappingEncoder">
    <layout class="org.apache.skywalking.apm.toolkit.log.logback.v1.x.TraceIdPatternLogbackLayout">
      <pattern>%d{yyyy-MM-dd HH:mm:ss.SSS} [%tid] %-5level %logger{36} - %msg%n</pattern>
    </layout>
  </encoder>
</appender>
```

有了这行 `[%tid]`，排查时可以反着来：先在链路里找到耗时异常的 Span，复制 traceId，再去日志平台过滤出这个请求的完整日志；也可以从一条报错日志出发，直接跳到对应调用链看上下文。

## 链路断在哪：异步与队列

Agent 的自动埋点覆盖了同步调用，但到了自定义线程池、定时任务和消息消费端，父子关系很容易丢失。典型场景是接口里把任务提交给 `ThreadPoolExecutor` 后立刻返回，工作线程里的日志没有 traceId，新起的 Span 也成了无父节点的独立链路。原因是线程切换后 ThreadLocal 里没有原来的上下文。解决思路要么用 Agent 提供的上下文快照包装任务（提交时捕获、运行时恢复、结束时清理），要么在业务边界用 `@Trace` 或 `ContextManager.createLocalSpan()` 手动补一段 Span，并把 traceId 一起传下去。

消息队列更麻烦：生产者在发送时把上下文注入消息 header，消费者消费时提取；如果 Producer/Consumer 的客户端版本没有被 Agent 识别，或者业务自己二次包装了消息格式，链路就会在生产端结束、在消费端重新开一棵树。这时手工注入提取比折腾 Agent 插件更省事。另外，MQ 的异步因果关系和同步调用不同，消费延迟很大时，整条链路的“总耗时”把排队时间也算了进去，看图时要区分是业务慢还是积压。

还有一个常见断点是 HTTP 客户端的连接池和异步回调。比如 OkHttp 的 enqueue、Netty 的异步调用，回调执行线程和调用线程不是同一个，如果没做上下文传播，下游请求的 Span 会挂错父节点甚至独立成链。验证方法很简单：找一个经过异步线程池的接口，看链路里是否出现两条无关联的 trace，或者某一段耗时凭空消失。

## 边界与取舍

链路数据量随调用深度成倍增长，一个循环里每次都建 Span，或者把订单号、URL 参数原样当作操作名，很快就会把存储和查询拖垮。操作名要归一化（例如 `GET /orders/{id}`），业务 ID 放标签而不是 Span 名称；循环内的调用要么聚合，要么只对慢调用采样。Agent 的插件也不是越多越好，本地压测时对比过开启全量插件与只开 HTTP/DB/Redis 的 CPU 和延迟差异，核心服务上通过排除无关插件（如部分日志框架、冷门客户端）能明显降低开销。

跨主机时钟偏差同样会影响排障。Span 的耗时用各机器本地时钟相减，NTP 没同步时父子 Span 的时间线会对不上，甚至出现子 Span 早于父 Span 开始的情况；如果看到诡异的负耗时，先查时间同步再怀疑代码。OAP 和 Agent 的版本也尽量保持同一大版本，Agent 上报协议变了却混用旧后端，表面上数据能进来，字段缺失或聚合错误往往要到用的时候才发现。

总结我的实践顺序：先把 traceId 打进每一条日志、打通 HTTP 和 RPC 传播，再让 Agent 自动埋点覆盖数据库和缓存，最后只给真正的业务边界（异步任务、MQ 消费、第三方回调）补手工 Span。OpenTracing API 可以作为埋点的抽象，但不要为了“标准”重写所有代码；链路的最终目的不是图画得多完整，而是把一次慢请求的时间到底花在哪里说清楚。
