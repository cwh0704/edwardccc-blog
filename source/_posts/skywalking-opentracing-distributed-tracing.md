---
title: "链路追踪：SkyWalking 与 OpenTracing"
date: 2020-09-07 21:33:00
description: "梳理 Trace 与 Span、跨进程上下文传播与采样机制，结合 SkyWalking 8.x Agent 接入和 OpenTracing 埋点示例，分析异步断链与存储选型等取舍。"
categories:
  - 云原生
tags:
  - 链路追踪
  - SkyWalking
cover: /img/covers/skywalking-opentracing-distributed-tracing.svg
---

日志里几段耗时加起来不到 100ms，进入 Controller、调用下游返回、查询 Redis 返回，每一段看着都不慢，用户端却等了 1.5 秒，这是接入链路追踪前很常见的场景。给服务接上 SkyWalking Agent 再压一轮，调用链会把多出来的时间定位到某次序列化或某个没打日志的远程调用上。没有 traceId 的日志只能一段一段对时间，链路追踪除了画出服务拓扑，更实用的地方是把一次请求的耗时拆到每个 Span 上。

<!-- more -->

## Trace、Span 与上下文传播

一次请求在分布式系统里经过的所有操作组成一棵 Trace 树。每个节点是一个 Span，记录操作名、开始与结束时间、标签、事件日志，以及 `traceId`、`spanId`、`parentSpanId`。Trace 把所有 Span 串起来，父子关系还原出调用顺序和耗时占比；Span 还可以标上 `span.kind`（client、server、producer、consumer），看图上就能区分是进程内计算还是跨进程调用。

OpenTracing 把这些概念标准化成一组 API：`Tracer` 负责创建 Span 和注入、提取上下文，`Span` 表示一个操作，`Scope` 表示当前线程里激活的 Span，底层通常借 ThreadLocal 实现。手动埋点时，每个 Span 必须成对 `finish`，异常也要记录，否则 Span 不会上报。写法很直接：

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

上下文传播是跨进程链路不断的关键。进程内靠 ThreadLocal 保存的当前 Span，离开进程时要注入到传输载体：HTTP 通常是请求头（如 B3 的 `X-B3-TraceId`，SkyWalking 用 `sw8`），RPC 用 attachment，消息队列放到消息 header。下游收到后提取出来作为父上下文，再创建自己的 Span。如果中间某个环节没传递，链路就断成两段，每个服务看起来都很快，整体却很慢。

以 SkyWalking 的 `sw8` 为例，头里的值是 8 段以小横线连接的字符串，除采样标记和父 Span 编号外，Trace ID、段 ID、父服务名、父实例名、父端点、客户端目标地址等字段都做了 Base64 编码。这种看起来啰嗦的格式是为了让 OAP 做聚合和拓扑分析时不必再解压整条链路。除了 `sw8`，还有承载扩展信息的 `sw8-x` 和承载业务透传键值对的 `sw8-correlation`，后者可以用来把租户号、灰度标之类的上下文带到下游。

OpenTracing 本身只定义接口，需要绑定具体实现。2019 年 OpenTracing 与 OpenCensus 合并成立了 OpenTelemetry，但站在 2020 年的工程视角，OpenTelemetry 的 API 和 SDK 还在快速迭代，现网已有系统直接用厂商 Agent 或者沿用 OpenTracing 工具包更现实。把业务代码对 OpenTracing API 的依赖控制在埋点边界内，将来切换实现才不会牵一发动全身。

## 接入 SkyWalking 8 与日志关联

SkyWalking 的 Agent 通过 Java Agent 在类加载时做字节码增强，自动埋点 Spring MVC、Dubbo、HTTP Client、JDBC、Redis 客户端、Kafka/RabbitMQ 等常见组件，对业务代码侵入很小。8.x 版本的后端称为 OAP，负责接收数据、聚合、查询，UI 单独部署；演示环境用内置 H2 就能跑，不过 H2 是内存库，只适合短时间演示，生产一般换 Elasticsearch 来存海量 Span。Agent 通过 gRPC 上报，默认端口 11800，启动时只需要挂上参数：

```bash
java -javaagent:/opt/skywalking/agent/skywalking-agent.jar \
  -Dskywalking.agent.service_name=order-service \
  -Dskywalking.collector.backend_service=10.0.0.20:11800 \
  -Dskywalking.agent.sample_n_per_3_secs=50 \
  -jar order-service.jar
```

`sample_n_per_3_secs=50` 表示每个服务实例每 3 秒最多采样 50 个入口 TraceSegment，负数或 0 表示不启用这个限制，也就是全量采样。采样决策发生在入口，结果写进 `sw8` 的采样位，下游按同一决策继续记录，这样一条链路不会出现一半有一半无。这种头部采样的局限也很明显：高流量时被采掉的请求里可能恰好有那条报错或慢请求，事后无法补回。通常的做法是低流量服务全采样，高流量服务按比例采样，同时确保错误日志里打印 traceId，至少能从日志定位到具体请求。

Agent 还有两个限额参数容易被忽略：`agent.span_limit_per_segment` 默认 300，限制单个 TraceSegment 里的 Span 数；`agent.ignore_suffix` 可以按后缀跳过静态资源入口，避免把下载、图片请求也卷一进来。这些参数是在 Agent 内存和上报带宽之间做取舍，链路埋得越细，越要留意。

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

有了这行 `[%tid]`，排查时可以反着来：先在链路里找到耗时异常的 Span，复制 traceId，再去日志平台过滤出这个请求的完整日志；也可以从一条报错日志出发，直接跳到对应调用链看上下文。如果日志采集链路依赖 MDC、没有使用自定义 Layout，可以用 `TraceIdMDCPatternLogbackLayout` 配 `%X{tid}`，效果相同。Agent 没生效时，`%tid` 会输出 `TID: N/A`，这本身也是一个快速的健康检查信号。

## 链路断在哪：异步与队列

Agent 的自动埋点覆盖了同步调用，但到了自定义线程池、定时任务和消息消费端，父子关系很容易丢失。典型场景是接口里把任务提交给 `ThreadPoolExecutor` 后立刻返回，工作线程里的日志没有 traceId，新起的 Span 也成了无父节点的独立链路，原因是线程切换后 ThreadLocal 里没有原来的上下文。SkyWalking 的工具包给出了几种补法：给任务类加 `@TraceCrossThread`，或用 `RunnableWrapper.of()`、`CallableWrapper.of()`、`SupplierWrapper.of()` 包装后提交，包装动作会在提交线程捕获上下文快照并在工作线程恢复：

```java
ExecutorService pool = Executors.newFixedThreadPool(4);
pool.submit(RunnableWrapper.of(() -> {
    // 工作线程里恢复了提交时的 TracingContext，日志会带上同一个 traceId
    handleAsyncTask();
}));
```

需要更细粒度控制时，Agent 内核的 `ContextManager` 也提供了 `capture()`、`continued(snapshot)` 和 `stopSpan()`，适合在框架层或自研线程池里使用；业务代码里更常见的做法是给方法加 `@Trace` 注解，让方法调用在调用链里显式出现，需要自己打日志或返回 traceId 时用 `TraceContext.traceId()`。

消息队列更麻烦：生产者在发送时把上下文注入消息 header，消费者消费时提取；如果 Producer/Consumer 的客户端版本没有被 Agent 识别，或者业务自己二次包装了消息格式，链路就会在生产端结束、在消费端重新开一棵树。这时手工注入提取比折腾 Agent 插件更省事。另外，MQ 的异步因果关系和同步调用不同，消费延迟很大时，整条链路的“总耗时”把排队时间也算了进去，看图时要区分是业务慢还是积压。SkyWalking 的 `sw8-x` 里有个容易忽略的客户端发送时间戳字段，消费者端据此可以算出消息传输耗时并打上 `transmission.latency` 标签，排查积压时很有用。

还有一个常见断点是 HTTP 客户端的连接池和异步回调。比如 OkHttp 的 enqueue、Netty 的异步调用，回调执行线程和调用线程不是同一个，如果没做上下文传播，下游请求的 Span 会挂错父节点甚至独立成链。验证方法很简单：找一个经过异步线程池的接口，看链路里是否出现两条无关联的 trace，或者某一段耗时凭空消失。

## 开销、时钟偏差与埋点顺序

链路数据量随调用深度成倍增长，一个循环里每次都建 Span，或者把订单号、URL 参数原样当作操作名，很快就会把存储和查询拖垮。操作名要归一化（例如 `GET /orders/{id}`），业务 ID 放标签，不要塞进 Span 名称；循环内的调用要么聚合，要么只对慢调用采样。Agent 的插件也不是越多越好，核心服务上可以只保留需要的插件，排除无关插件（如部分日志框架、冷门客户端），降低 CPU 和类加载开销。

跨主机时钟偏差同样会影响排障。Span 的耗时用各机器本地时钟相减，NTP 没同步时父子 Span 的时间线会对不上，甚至出现子 Span 早于父 Span 开始的情况；如果看到诡异的负耗时，先查时间同步再怀疑代码。OAP 和 Agent 的版本也尽量保持同一大版本，Agent 上报协议变了却混用旧后端，表面上数据能进来，字段缺失或聚合错误往往要到用的时候才发现。存储侧则要提前算好保留天数与索引分片，Span 的标签和日志字段越多，单条记录越胖，查询慢的时候先看是不是 Span 数量或标签基数失控。

排障顺序通常可以这样走：先把 traceId 打进每一条日志、打通 HTTP 和 RPC 传播，再让 Agent 自动埋点覆盖数据库和缓存，最后只给真正的业务边界（异步任务、MQ 消费、第三方回调）补手工 Span。OpenTracing API 可以作为埋点的抽象，但不要为了“标准”重写所有代码；链路是否完整只是手段，能把一次慢请求的时间到底花在哪里说清楚才要紧。

## 参考文档

- [SkyWalking Cross Process Propagation Headers Protocol (sw8)](https://skywalking.apache.org/docs/main/latest/en/api/x-process-propagation-headers-v3/)
- [SkyWalking Cross Process Correlation Headers Protocol (sw8-correlation)](https://skywalking.apache.org/docs/main/latest/en/api/x-process-correlation-headers-v1/)
- [SkyWalking Java Agent Configuration Properties](https://skywalking.apache.org/docs/skywalking-java/latest/en/setup/service-agent/java-agent/configurations/)
- [OpenTracing Specification — The OpenTracing Data Model](https://opentracing.io/specification/#the-opentracing-data-model)
- [Distributed Tracing, a Survey of Past and Future](https://www.spectrocloud.com/blog/distributed-tracing-past-and-future)
