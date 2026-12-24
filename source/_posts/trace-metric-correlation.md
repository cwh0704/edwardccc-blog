---
title: "分布式链路追踪进阶：Trace 与 Metric 关联"
date: 2021-07-21 21:10:00
description: "指标聚合后丢失请求身份，链路又受采样限制。从这个问题出发，梳理 exemplar、spanmetrics 与日志关联三种方式，以及采样策略和高基数标签的边界。"
categories:
  - 云原生
tags:
  - 可观测性
  - 链路追踪
cover: /img/covers/trace-metric-correlation.svg
---

监控面板告警订单查询接口 P99 升高，下钻能看到是哪个实例、哪个路由，却回答不了“是偶发长尾还是某一类请求整体变慢”；打开 Jaeger 按时间翻出一条慢 trace，又得手工对照同一时刻的指标，效率很低。Metrics 经过聚合，天然丢掉了单次请求的身份；Trace 记录单次请求，却因为采样只保留了部分数据。两者割裂时，排障就退化成在两个系统之间来回猜。

把 TraceID 作为连接键，可以让指标上的一个异常点直接跳到具体调用链，也能从一条慢链路反查它贡献了多少错误率。这件事有几种不同层次的实现，每种都有明确的成本边界。

<!-- more -->

## TraceID 作为标签的基数问题

最直接的想法是给指标加一个 `trace_id` label。这是典型的基数爆炸：每个请求一个 TraceID，时间序列数量随 QPS 线性增长，Prometheus 的内存和索引很快会被拖垮，而且这类序列几乎不会再被查询第二次，存储完全是浪费。指标标签应该保持在低基数、可枚举的维度上，比如服务名、路由模板、状态码；TraceID 这种高基数标识只能作为**样例**短暂附带在聚合结果上，而不能成为聚合的维度。

关联有三个方向：从指标到链路，用 exemplar 在直方图桶上挂一条样例 TraceID；从链路到指标，用 span 数据聚合出调用量、错误率和延迟；从日志到链路，在结构化日志里写入 TraceID 和 SpanID。三者依赖同一套上下文传播标准，也就是 W3C Trace Context 的 `traceparent` 头：

```text
traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
```

其中依次是版本、32 位十六进制 TraceID、16 位十六进制 SpanID 和两位十六进制采样标志，`01` 表示已采样；配套的 `tracestate` 用来携带供应商扩展信息。OpenTelemetry 的数据模型在此之上增加了 Resource（描述服务名、主机等产生方信息）和 Span 的 attributes、events、status，TraceID 和 SpanID 在所有导出器和后端之间保持一致，这是跨系统关联的前提。如果各组件自己生成不同的 ID 或不透传上下文，后面的所有关联都无从谈起。

## Exemplar：在直方图桶上挂一条样例

Exemplar 的思路是：直方图依然按桶聚合，但每个桶额外保存最近若干条观测的样例，包含取值、时间戳和一组标签。Prometheus 从 2.26 开始提供实验性的 exemplar 存储，需要在启动参数里加上 `--enable-feature=exemplar-storage` 打开；这些样例保存在内存的环形缓冲区里，容量有限、按序列保留最近样例，重启就丢，也做不了聚合查询，只能用来从异常点跳转到具体链路。开启后，Grafana 等面板可以把 exemplar 显示在直方图或查询结果上，点击跳到对应的 trace；后端通过 `query_exemplars` 接口取样例。

Go 客户端需要 `client_golang` v1.11.0 及以上版本才提供 exemplar API，接口是 `prometheus.ExemplarObserver`：

```go
var requestDuration = prometheus.NewHistogramVec(
    prometheus.HistogramOpts{
        Name:    "http_server_request_duration_seconds",
        Help:    "HTTP 请求耗时",
        Buckets: []float64{0.05, 0.1, 0.25, 0.5, 1, 2, 5},
    },
    []string{"route", "method", "status"},
)

// client_golang v1.11.0 起，*HistogramVec 生成的 Observer 实现 ExemplarObserver
func observeRequest(route, method, status string, cost time.Duration, traceID string, sampled bool) {
    obs := requestDuration.WithLabelValues(route, method, status)
    if eo, ok := obs.(prometheus.ExemplarObserver); ok && sampled && traceID != "" {
        eo.ObserveWithExemplar(cost.Seconds(), prometheus.Labels{"trace_id": traceID})
        return
    }
    obs.Observe(cost.Seconds())
}
```

这里特意判断了 `sampled`：如果这条 trace 在入口就被采样策略丢弃，后端的链路存储里根本没有它，exemplar 存了也只会给出一个点不开的死链。exemplar 标签的总长度不能超过 128 个 rune，标签名和普通指标标签一样需要符合规范，但 `trace_id` 只属于 exemplar，不会给指标增加基数。还有一个容易漏的配置：`promhttp.HandlerOpts{EnableOpenMetrics: true}` 要打开，否则 `/metrics` 默认只输出 Prometheus 文本格式，协商时不会附带 exemplar。

OpenMetrics 文本格式里，桶的聚合计数后面跟着一条带 TraceID 的样例：

```text
http_server_request_duration_seconds_bucket{route="/orders/{id}",method="GET",status="200",le="0.5"} 1024 # {trace_id="4bf92f3577b34da6a3ce929d0e0e4736"} 0.412 1626832800.123
```

`route` 必须用路由模板（例如 `/orders/{id}`），不能用原始路径，否则 metric 本身的标签基数先爆了。

## 从 Span 聚合出 RED 指标

另一个方向是直接从链路数据生成指标。OpenTelemetry Collector 的 contrib 发行版提供了 `spanmetrics` processor（目前仍处于实验阶段），它在 Collector 内统计每个服务、每个 operation 的调用次数、错误数和延迟直方图，导出一组 RED（Rate、Errors、Duration）指标。好处是调用量、错误率和延迟的维度与 trace 保持一致，排查时两边口径对得上。

```yaml
receivers:
  otlp:
    protocols:
      grpc:
        endpoint: 0.0.0.0:4317
processors:
  spanmetrics:
    metrics_exporter: prometheus
    latency_histogram_buckets: [50ms, 100ms, 200ms, 500ms, 1s, 2s, 5s]
    dimensions:
      - name: http.route
      - name: http.method
  tail_sampling:
    decision_wait: 10s
    num_traces: 100000
    policies:
      - name: errors
        type: status_code
        status_code: {status_codes: [ERROR]}
      - name: slow
        type: latency
        latency: {threshold_ms: 800}
      - name: baseline
        type: probabilistic
        probabilistic: {sampling_percentage: 5}
exporters:
  prometheus:
    endpoint: 0.0.0.0:8889
  jaeger:
    endpoint: jaeger-collector:14250
service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [spanmetrics, tail_sampling]
      exporters: [jaeger]
    metrics:
      receivers: [otlp]
      exporters: [prometheus]
```

`spanmetrics` 通过 `metrics_exporter` 指定指标写出的 exporter 名称，这个 exporter 必须出现在某条 pipeline 里，所以上面单独配了一条 metrics pipeline。processor 的顺序直接影响结果：`spanmetrics` 放在 `tail_sampling` 前面，看到的是全部 span，算出来的指标反映真实流量；如果反过来，尾部采样只放行错误、慢请求和 5% 基线，`spanmetrics` 聚合出的“总调用量”只是采样后的数量，拿来算错误率会失真。全量 span 经过 Collector 的内存和 CPU 开销要靠充足的资源兜底，高流量下更常见的折中是：业务指标仍由应用侧的中间件独立打点，`spanmetrics` 只用于按 operation 维度补全。

还要控制 operation 的基数。`spanmetrics` 会为每个 operation 建一条时间序列，如果 span 名里带着原始 URL、SQL 语句的字面量或者用户 ID，指标序列数量会迅速失控。统一约定 span 名使用路由模板或固定的业务操作名，原始细节放在 attributes 里。

## 采样策略决定关联是否可靠

Head-based 采样在入口就决定了是否保留，成本低、实现简单，常见做法是按比例随机采样，或者用 `parent-based` 策略保证同一条链路的服务决策一致，OpenTelemetry 里就是 `ParentBased(TraceIdRatioBased(0.1))` 这类组合。但入口决策时还不知道请求最终是否报错，头部采样只能靠提高比例来覆盖错误和慢请求，流量一大会很浪费。

更实用的做法有两层。一层是**确定性采样**：对 TraceID 做哈希或取固定位转成整数，再与阈值比较；各服务用同一套规则，不能各自随机。比如把 TraceID 哈希后做 `hash % 100 < 10` 决定 10% 采样，网关和服务用同一套规则就能得到相同结论，即使中间有服务没有透传采样标志，也不会出现半条链路被采、半条被丢的情况。OpenTelemetry 的 `TraceIdRatioBased` 采样器也是基于 TraceID 本身做比例判断，跨语言实现时要注意各 SDK 取 TraceID 的字节位置或哈希方式是否一致，有跨团队链路时最好把规则明确写下来。

另一层是**尾部采样**：在 Collector 里按 TraceID 聚齐一条链路的所有 span，等待一个决策窗口后再判断：错误必留、超过延迟阈值的必留、其余按 5% 采样。代价是 Collector 要缓存窗口内的全部 span，`num_traces` 要和 `decision_wait`、流量匹配，超过容量会丢数据或严重影响采样质量；而且同一条 trace 的 span 必须落到同一个 Collector 实例上，扩展多个 Collector 时前面要加一层按 TraceID 路由的负载均衡（例如 loadbalancing exporter 的 traceID 路由），否则每个实例只看到半条链路，拼不出完整的 trace。另外，尾部采样要等 `decision_wait` 才做决定，排查时链路在界面上的可见性也会延迟几秒到十秒。

## 日志关联与 MDC 的清理

日志是最容易接入也最容易出错的一环。Java 服务通常在拦截器里把 TraceID、SpanID 放进 SLF4J 的 MDC，日志模板里带出来：

```xml
<pattern>%d{ISO8601} %-5level [%X{traceId:-},%X{spanId:-}] %logger{36} - %msg%n</pattern>
```

这样日志系统按 `trace_id` 建立字段索引后，一条链路对应的日志就能被检出来。问题在于 MDC 是 ThreadLocal 的：线程池复用、`@Async`、CompletableFuture 和定时任务都会丢失上下文，而且在线程归还池子之前如果没有清理，下一条无关请求的日志会带着上一条的 TraceID，污染检索结果。需要用支持上下文传递的装饰器（如 Spring 的 `TaskDecorator`、OpenTelemetry Context 的包装工具）或 TransmittableThreadLocal 处理异步边界，并在 finally 里清理 MDC。跨 HTTP 和 gRPC 时要透传 `traceparent`，消息队列则要把上下文写进消息头，消费端创建新 span 时用 link 指向生产端，不必简单复用一个父子关系，因为生产与消费在时间上已经解耦。

另一个常见误区是认为接入了追踪就能自动关联指标。Exemplar、spanmetrics、日志字段是三种独立的工程实现，需要分别配置并验证。验收时可以按三步走：从面板上的一个高延迟 exemplar 点进去能落到 trace，从 trace 能跳到对应服务实例，从 trace 详情能查到同一请求的日志；三跳都走通，指标、链路和日志才算真正串起来。

## 参考文档

- [W3C Trace Context](https://www.w3.org/TR/trace-context/)
- [OpenTelemetry Documentation — Traces](https://opentelemetry.io/docs/concepts/signals/traces/)
- [OpenTelemetry Specification — Metrics Data Model: Exemplars](https://github.com/open-telemetry/opentelemetry-specification/blob/main/specification/metrics/data-model.md#exemplars)
- [OpenMetrics Specification — Exemplars](https://github.com/prometheus/OpenMetrics/blob/main/specification/OpenMetrics.md#exemplars)
- [What's New in Prometheus 2.26? (PromLabs Blog)](https://promlabs.com/blog/2021/04/01/whats-new-in-prometheus-2-26/)
