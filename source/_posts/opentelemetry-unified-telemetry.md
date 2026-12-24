---
title: "可观测性进阶：OpenTelemetry 统一采集"
date: 2023-12-04 12:52:00
description: "从 API/SDK 与 Collector 管道讲清 OpenTelemetry 采集模型，结合 Java 接入与采样配置，讨论日志关联、上下文传播与尾部采样边界。"
categories:
  - 云原生
tags:
  - OpenTelemetry
  - 可观测性
cover: /img/covers/opentelemetry-unified-telemetry.svg
---

排查一个慢请求，过去通常要同时打开三个系统：Prometheus 看指标曲线，Jaeger 或 SkyWalking 看调用链，ELK 里按时间点翻日志，然后靠人脑把三者的时钟和标签对上。OpenTelemetry（OTel）想解决的就是这件事：用一套厂商无关的 API、SDK 和协议（OTLP），把 trace、metric、log 统一采集，再通过 Collector 分发给任意后端。

2023 年底的 OTel 还没到装上就完事的程度。trace 和 metric 的 API/SDK 已稳定，log 的 bridge API/SDK 在 2023 年年中转为稳定，但各语言的日志 appender、语义约定和 Collector 里的采样组件成熟度并不一致。按一次 Java 服务接入的路径，把机制和实践串起来。

<!-- more -->

## API、SDK 与 Collector 的分工

OTel 的埋点代码面向 API，运行时才绑定 SDK。API 只负责创建 Tracer、Span、Meter，不包含采样、批处理和导出逻辑；SDK 才负责真正收集、采样、聚合和导出。拆开的好处是库作者可以只依赖轻量的 API，最终应用再选择把数据发到哪里。属性命名遵循语义约定（semantic conventions），例如 HTTP 方法、数据库类型、服务名，这是跨语言、跨后端能做查询和告警的前提。

调用链的关联靠上下文传播（context propagation），跨进程走 W3C Trace Context 标准，HTTP 头里是 `traceparent` 和 `tracestate`；需要跨跳传递业务标签时用 baggage，但注意 baggage 会随每个请求传播，不要塞敏感数据或大对象。Collector 是独立进程，结构是 receiver、processor、exporter，按 signal 组织成 pipeline。它把应用和观测后端解耦：应用只需要发 OTLP，gRPC 端口 4317，HTTP 端口 4318，后面换 Jaeger、Tempo 还是商业厂商都改 Collector 配置即可。

## Java 服务接入：两条路

接入 Java 服务有两条路。零代码改造用 javaagent：

```bash
java -javaagent:/opt/otel/opentelemetry-javaagent.jar \
  -Dotel.service.name=order-service \
  -Dotel.exporter.otlp.endpoint=http://otel-collector:4317 \
  -Dotel.traces.sampler=parentbased_traceidratio \
  -Dotel.traces.sampler.arg=0.1 \
  -jar order-service.jar
```

javaagent 通过字节码增强自动埋点 HTTP 框架、JDBC、Redis、消息客户端，改动小、接入快；代价是版本兼容性要单独验证，尤其是 JDK 和第三方框架的增强点。第二条路是手动 SDK 或 Spring Boot 3 的 Micrometer Observation 桥接，适合需要精细控制 span 名称、属性和业务 span 的场景。手动埋点的关键是异常必须记录并结束 span：

```java
Span span = tracer.spanBuilder("inventory.reserve")
        .setAttribute("sku.id", skuId)
        .startSpan();
try (Scope ignored = span.makeCurrent()) {
    inventoryService.reserve(skuId, count);
} catch (RuntimeException e) {
    span.recordException(e);
    span.setStatus(StatusCode.ERROR, e.getMessage());
    throw e;
} finally {
    span.end();
}
```

`recordException` 只记录异常事件，不会自动把 span 标成错误，状态仍要自己设置；`makeCurrent` 返回的 Scope 用 try-with-resources 关闭，`span.end()` 放在 finally，异常路径才不会漏掉 span。

日志关联是实际接入时最实用的部分。Java agent 会在日志事件构造时把 `trace_id`、`span_id`、`trace_flags` 注入到 MDC 副本里，日志格式写上 `trace_id=%X{trace_id} span_id=%X{span_id}`，排障时就能从任何一条日志跳到完整调用链。注意它不是把值写进线程的 MDC：业务代码里直接 `MDC.get("trace_id")` 取不到，需要程序内获取时用 `Span.current().getSpanContext()`。Spring Boot 3.2 已经内置了基于 Micrometer Tracing 的观测抽象，可以通过配置桥接到 OTel 并导出 OTLP，但老项目用 agent 加日志格式注入通常更快。

## Collector 管道与采样

常见的网关型 Collector 配置会这样写，接收 OTLP，经限流和批处理后，把 trace 发到 Tempo，把 metric 暴露给 Prometheus 抓取：

```yaml
receivers:
  otlp:
    protocols:
      grpc: { endpoint: 0.0.0.0:4317 }
      http: { endpoint: 0.0.0.0:4318 }

processors:
  memory_limiter:
    check_interval: 2s
    limit_mib: 512
  batch:
    timeout: 5s
    send_batch_size: 8192
  attributes/clean:
    actions:
      - key: http.target
        action: delete   # 仅适用于 traces/logs，去掉高基数字段
      - key: user.id
        action: delete

exporters:
  otlp/tempo:
    endpoint: tempo:4317
    tls: { insecure: true }
  prometheus:
    endpoint: 0.0.0.0:9464

service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [memory_limiter, attributes/clean, batch]
      exporters: [otlp/tempo]
    metrics:
      receivers: [otlp]
      # attributes processor 不支持 metrics；清理或改写指标属性需改用 transform 或 metricstransform
      processors: [memory_limiter, batch]
      exporters: [prometheus]
```

几条经验：`memory_limiter` 要排在批处理之前，`batch` 在导出器之前，配合 `spike_limit_mib` 一起算内存预算，否则高流量时先 OOM；`sending_queue` 和 `retry_on_failure` 默认就开，但队列大小和磁盘/内存占用要和预算一起调。`attributes` processor 仅支持 `traces` 和 `logs`，放进 `metrics` 管道会在启动校验时报错，如果要清理指标属性需要改用 `transform` 或 `metricstransform` processor。`prometheus` exporter 是拉模型，它启动一个 HTTP 端点等 Prometheus 来抓，不是主动远端写入；需要主动推送时要用 remote write 类 exporter。另外建议在 Collector 统一补资源属性，例如用 `resource` 或 `resourcedetection` 处理器加上集群名、环境名，避免每个应用各自约定标签。

采样是成本大头：SDK 端按比例做头部采样（head sampling）实现简单，但会随机丢掉所有慢请求和错误请求。尾部采样（tail sampling）在 Collector 里等一个 trace 的 span 收齐后，按错误、耗时阈值、服务名决定保留，看起来更合理；代价是需要所有同 trace 的 span 到达同一个 Collector 实例，单机有状态，扩展要么用负载均衡导出器按 trace_id 路由，要么只让少量网关实例做尾部采样，同时 `decision_wait` 期内要占用内存。配置大致是这样：

```yaml
processors:
  tail_sampling:
    decision_wait: 10s
    num_traces: 100000
    policies:
      - name: errors
        type: status_code
        status_code: { status_codes: [ERROR] }
      - name: slow
        type: latency
        latency: { threshold_ms: 500 }
      - name: sample-rest
        type: probabilistic
        probabilistic: { sampling_percentage: 10 }
```

`num_traces` 到了上限会淘汰最老的 trace，`decision_wait` 越长内存压力越大，晚到的 span 也可能改变不了决策。2023 年尾部采样组件仍是有状态、配置演进中的组件，生产使用要压测并准备降级预案。

## 指标基数与上下文丢失

指标基数是首先要防的问题。把 user_id、原始 URL、订单号放进 metric label，Prometheus 很快会告诉你什么叫 series 爆炸；这类信息应该放在 trace 属性或日志里，指标只保留低基数的枚举维度，HTTP 路径用模板化的 `http.route`。

上下文丢失要分情况看。Java agent 对常见线程池（ExecutorService、ForkJoinPool）和 Kafka producer 默认做了上下文传播，受支持的客户端和框架通常能自动接上；但手写 `new Thread`、未纳入插桩的自定义线程池、部分异步回调，以及自己封装的 RPC 客户端不会自动传播，需要用 `Context.current().wrap(...)` 包装任务，或者在消息头里手动注入和提取 traceparent。排查时看链路是不是在第二跳变成两个根 span，再定位断点。

日志与链路重复采集也很常见：既保留 Filebeat 又用 OTel 采集日志，存储成本翻倍，建议先做日志格式规范加 trace_id 关联，日志信号逐步迁移。版本与语义约定变更同样要提前看：HTTP、网络等属性的命名在迁移，升级 agent 前先看变更说明，标签改名会让现有看板静默失效。

比较稳的接入顺序是分三步：先用 javaagent 或 SDK 把 trace 贯通，所有服务统一发 OTLP 到 Collector；再把核心服务的指标收口，统一标签规范；最后处理日志和尾部采样。不要一开始就追求所有信号全量接管，链路和语义约定统一之后，后面的迁移会顺很多。

## 参考文档

- [OpenTelemetry Documentation — Context propagation](https://opentelemetry.io/docs/concepts/context-propagation/)
- [OpenTelemetry Documentation — Collector configuration](https://opentelemetry.io/docs/collector/configuration/)
- [OpenTelemetry Collector Contrib — Tail Sampling Processor](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/main/processor/tailsamplingprocessor/README.md)
- [W3C Trace Context](https://www.w3.org/TR/trace-context/)
- [Elastic Observability Labs — Best practices for instrumenting OpenTelemetry](https://www.elastic.co/observability-labs/blog/best-practices-instrumenting-opentelemetry)
