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

过去几年排查一个慢请求，通常要同时打开三个系统：Prometheus 看指标曲线，Jaeger 或 SkyWalking 看调用链，ELK 里按时间点翻日志，然后靠人脑把三者的时钟和标签对上。OpenTelemetry（OTel）想解决的就是这件事：用一套厂商无关的 API、SDK 和协议（OTLP），把 trace、metric、log 统一采集，再通过 Collector 分发给任意后端。

不过 2023 年底的 OTel 并不是「装上就万事大吉」。几种信号的成熟度不同，Collector 的采样与拓扑也有代价。这篇按一次 Java 服务接入的路径，把机制和实践讲清楚。

<!-- more -->

## 三个层次：API、SDK 与 Collector

OTel 的埋点代码面向 API，运行时才绑定 SDK。API 只负责创建 Tracer、Span、Meter，不包含采样、批处理和导出逻辑；SDK 才负责真正收集、采样、聚合和导出。这个拆分的意义在于，库作者可以只依赖轻量的 API，最终应用选择把数据发到哪里。属性命名遵循语义约定（semantic conventions），例如 HTTP 方法、数据库类型、服务名，这是跨语言、跨后端能做查询和告警的前提。

调用链的关联靠上下文传播（context propagation），跨进程走 W3C Trace Context 标准，HTTP 头里是 traceparent 和 tracestate；需要跨跳传递业务标签时用 baggage，但注意 baggage 会随每个请求传播，不要塞敏感数据或大对象。Collector 是独立进程，结构是 receiver → processor → exporter，按 signal 组织成 pipeline。它把应用和观测后端解耦：应用只需要发 OTLP，gRPC 端口 4317，HTTP 端口 4318，后面换 Jaeger、Tempo 还是商业厂商都改 Collector 配置即可。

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

javaagent 通过字节码增强自动埋点 HTTP 框架、JDBC、Redis、消息客户端，改动小、落地快；代价是版本兼容性要单独验证，尤其是 JDK 和第三方框架的增强点。第二条路是手动 SDK 或 Spring Boot 3 的 Micrometer Observation 桥接，适合需要精细控制 span 名称、属性和业务 span 的场景。手动埋点的关键是异常必须记录并结束 span：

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

日志关联是落地时最实用的部分：在日志 MDC 中写入 trace_id 和 span_id，日志格式加上这两个字段，排障时就能从任何一条日志跳到完整调用链。Spring Boot 3.2 已经内置了基于 Micrometer 的观测抽象，可以桥接到 OTel，但老项目用 agent 加日志 MDC 注入通常更快。

## Collector 管道与采样

下面是一个常见的网关型 Collector 配置，接收 OTLP，经限流和批处理后转发到 Tempo 和 Prometheus：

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
        action: delete   # 去掉高基数字段，避免指标膨胀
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
      processors: [memory_limiter, attributes/clean, batch]
      exporters: [prometheus]
```

几条经验：memory_limiter 要在批处理之前，batch 在导出器之前，否则高流量时先 OOM；sending_queue 和 retry_on_failure 默认就开，但队列大小要和内存预算一起算。采样是成本大头：SDK 端按比例做头部采样（head sampling）实现简单，但会随机丢掉所有慢请求和错误请求。尾部采样（tail sampling）在 Collector 里等一个 trace 的 span 收齐后，按错误、耗时阈值、服务名决定保留，看起来更合理；代价是需要所有同 trace 的 span 到达同一个 Collector 实例，单机有状态，扩展要么用负载均衡导出器按 trace_id 路由，要么只让少量网关实例做尾部采样，同时 decision_wait 期内要占用内存。2023 年尾部采样组件还算不上完全成熟，生产使用要压测和降级预案。

## 坑点与落地顺序

第一个坑是指标基数。把 user_id、原始 URL、订单号放进 metric label，Prometheus 很快会告诉你什么叫 series 爆炸；这类信息应该放在 trace 属性或日志里，指标只保留低基数的枚举维度。第二个坑是上下文丢失：跨 Kafka、线程池、@Async 或手写 new Thread 时，当前上下文不会自动传播，需要显式包装任务或从消息头恢复；否则链路在第二跳就断成两个根 span。第三个坑是日志与链路重复采集：既保留 Filebeat 又用 OTel 采集日志，存储成本翻倍，建议先做日志格式规范加 trace_id 关联，日志信号逐步迁移。第四个坑是版本与语义约定变更，升级 agent 前先看变更说明，标签改名会让现有看板静默失效。

我的建议是分三步落地：先用 javaagent 或 SDK 把 trace 贯通，所有服务统一发 OTLP 到 Collector；再把核心服务的指标收口，统一标签规范；最后处理日志和尾部采样。不要一开始就追求所有信号全量接管，链路和语义约定统一之后，后面的迁移会顺很多。
