---
title: "可观测性三件套：Logs、Metrics 与 Traces"
date: 2022-10-10 22:11:00
description: "区分指标、日志、链路追踪各自适合回答的问题与成本，结合 TraceID 跨线程传播、PromQL 告警、SLO 错误预算与日常排障流程，说明可观测性三件套如何配合而不是重复建设。"
categories:
  - 云原生
tags:
  - 可观测性
  - 监控
cover: /img/covers/observability-logs-metrics-traces.svg
---

告警显示订单接口 5xx 比例升高。只看指标，能知道影响范围和开始时间，却不知道是哪条请求、哪次下游调用出的错；翻日志能找到堆栈，但如果没有统一的 trace id，跨服务就串不起一条请求。Logs、Metrics、Traces 各自回答不同问题，配合起来才能快速定位，而不是买三套系统各存一份相似的数据。

<!-- more -->

## 三类数据的职责和成本模型

指标（Metrics）是聚合后的数值时间序列，适合看趋势、做告警和容量规划。它便宜、查询快、适合长期保留，但前提是标签基数可控：把 user_id、order_id、request_id 当标签放进去，时间序列数量会爆炸，Prometheus 内存和存储很快撑不住。日志（Logs）是离散事件，保留了完整上下文，适合查具体报错和现场；它最灵活，也最贵，索引和存储成本随量线性上升。链路追踪（Traces）记录单次请求跨服务、跨中间件的调用路径和耗时，适合回答"慢在哪一跳、哪次调用失败了"，通常通过采样控制成本。

一个常见的 PromQL 例子，按接口算错误比例和 P99 延迟（指标名示例来自 Micrometer 的 Prometheus 导出格式）：

```promql
# 5 分钟内接口 5xx 比例超过 1%
sum(rate(http_server_requests_seconds_count{status=~"5.."}[5m])) by (uri)
/
sum(rate(http_server_requests_seconds_count[5m])) by (uri)
> 0.01

# 直方图指标估算 P99，必须保留 le 标签聚合
histogram_quantile(0.99,
  sum(rate(http_server_requests_seconds_bucket[5m])) by (le, uri))
```

这里有两个 PromQL 细节：`rate()` 在窗口内至少要两条样本，采集间隔太长或者刚启动时曲线会断点；`histogram_quantile` 基于桶做线性插值，桶边界太稀疏时 P99 只是近似值，高精度延迟要用更细的桶或者原生直方图。另外，按 `uri` 聚合前要先确认路径已被模板化（如 `/orders/{id}`），否则每个订单 ID 一条时间序列，基数问题立刻出现。

这三类数据的定位不同：指标告诉你"有异常、范围多大"，链路告诉你"哪条路径慢、哪次调用错"，日志告诉你"当时的输入、堆栈和上下文是什么"。少了任何一个，排障都会缺一块拼图。

## TraceID 串联与上下文传播

链路追踪能跨服务，靠的是上下文传播。现在的通用做法是 W3C Trace Context 规范，HTTP 头里带 `traceparent`，格式是 `版本-trace id-parent id-flags`，例如 `00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01`；其中 trace id 是 32 位十六进制、parent id（也就是当前 span id）是 16 位，flags 的最低位表示是否采样。消息队列则把上下文放进消息头。网关在请求入口创建根 span，下游服务、RPC 客户端、数据库访问各自创建子 span；如果某跳没有正确传播，链路就会断成两截。

还要让日志和链路对上：把 traceId、spanId 写进日志的 MDC，日志平台按 traceId 一搜就能看到这条请求的全部日志。真正容易踩坑的是异步场景：线程池复用线程后 ThreadLocal 里的上下文丢了，或者消息消费端没有从消息头恢复上下文。完整的实现交给 OpenTelemetry 或 SkyWalking 这类链路库更省心，但要确认线程池装饰、MQ 拦截器和 JDBC 探针都安装到位。下面用一段简化代码说明入口如何解析并透传 traceId，完整 span 管理仍应由链路库完成：

```java
public class TraceIdFilter extends OncePerRequestFilter {
    private static final Pattern TRACEPARENT =
            Pattern.compile("^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$");

    @Override
    protected void doFilterInternal(HttpServletRequest request,
                                    HttpServletResponse response,
                                    FilterChain chain) throws ServletException, IOException {
        String traceId = UUID.randomUUID().toString().replace("-", "");
        String spanId = null;
        String header = request.getHeader("traceparent");
        if (header != null) {
            Matcher m = TRACEPARENT.matcher(header);
            if (m.matches() && !m.group(1).matches("0{32}")) {
                traceId = m.group(1);
                spanId = m.group(2);
            }
        }
        MDC.put("traceId", traceId);
        if (spanId != null) {
            MDC.put("spanId", spanId);
        }
        response.setHeader("X-Trace-Id", traceId);
        try {
            chain.doFilter(request, response);
        } finally {
            MDC.remove("traceId");
            MDC.remove("spanId");
        }
    }
}
```

日志格式里用 `%X{traceId}`、`%X{spanId}` 输出即可；跨线程时需要用装饰器（Spring 里可用 `TaskDecorator`）把 MDC 传过去，否则异步任务里的日志查不到 traceId。服务间调用要记得把 `traceparent` 头继续往下传，响应头里的 `X-Trace-Id` 只是方便浏览器和排障人员查看，不是标准字段。

## 告警分级与 SLO

告警最容易出问题的不是技术，而是策略：每个 CPU 超过 80% 都发短信，值夜班的人很快对所有告警麻木。更合理的做法是按"用户是否感知"分层：错误率、延迟、核心业务量这些症状型指标走分页告警；CPU、磁盘、连接池使用率这些原因型指标走工单或看板，只有在即将耗尽时才升级。

SLO（服务等级目标）能把告警从拍脑袋阈值变成有依据的判断。先定义 SLI（比如请求成功率、P99 延迟），再定目标（例如 99.9%），剩余的 0.1% 就是错误预算。用多窗口燃烧率告警，既能在预算快速消耗时及时叫人，也能避免单点抖动反复打扰。下面的例子给 99.9% 可用性 SLO 配了 1 小时和 5 分钟双窗口：14.4 倍燃烧率持续 1 小时会烧掉月度预算的 2%（30 天按 720 小时算，0.02 × 720 / 1 = 14.4），5 分钟窗口用来让告警快速恢复：

```yaml
groups:
  - name: order-api-slo
    rules:
      - alert: OrderApiErrorBudgetBurn
        expr: |
          (
            sum(rate(http_server_requests_seconds_count{app="order-api",status=~"5.."}[1h]))
            /
            sum(rate(http_server_requests_seconds_count{app="order-api"}[1h]))
          ) > (14.4 * 0.001)
          and
          (
            sum(rate(http_server_requests_seconds_count{app="order-api",status=~"5.."}[5m]))
            /
            sum(rate(http_server_requests_seconds_count{app="order-api"}[5m]))
          ) > (14.4 * 0.001)
        for: 2m
        labels:
          severity: page
        annotations:
          summary: "order-api 1 小时与 5 分钟错误率均超过 99.9% SLO 的快速燃烧阈值"
```

阈值要按自己的 SLO 调整，比如 6 倍燃烧率、6 小时窗口对应烧掉 5% 预算，1 倍、3 天窗口对应 10% 预算的工单告警。规则多了以后用 recording rules 预计算各窗口错误比，避免告警评估时反复扫描原始指标。同时记得配 Alertmanager 的分组、抑制和静默，同一根因引发的几十条告警应当合并成一条。

## 排障流程与常见误区

比较高效的排障顺序是：先看大盘确认影响范围和时间点，再挑一条出错或慢的请求看链路，最后按 traceId 拉出相关日志。服务维度看 RED（请求速率、错误、耗时），资源维度看 USE（使用率、饱和度、错误）。这套顺序能避免一上来就扎进日志海里。

几个高频误区：时钟不同步导致日志和链路的先后顺序对不上，NTP 要在所有节点配好；全量采样在高峰期会把 Collector 和存储压垮，通常是按比例头部采样，再配合尾部采样保留错误和慢请求，但尾部采样要预留足够缓冲内存，而且需要同一个 trace 的所有 span 汇聚到同一个 Collector 实例；指标标签基数失控往往是研发随手加业务字段造成的；日志保留期一律设得很长，账单比出事更早找上门。还有一点，三件套要有统一的资源属性（例如 `service.name`、`instance`），不然同一服务在三个系统里名字都不一样，根本关联不起来。

## 参考文档

- [OpenTelemetry Documentation — Traces](https://opentelemetry.io/docs/concepts/signals/traces/)
- [OpenTelemetry Documentation — Context Propagation](https://opentelemetry.io/docs/concepts/context-propagation/)
- [Prometheus Documentation — Alerting Rules](https://prometheus.io/docs/prometheus/latest/configuration/alerting_rules/)
- [Google SRE Book — Monitoring Distributed Systems](https://sre.google/sre-book/monitoring-distributed-systems/)
- [Google SRE Workbook — Alerting on SLOs](https://sre.google/workbook/alerting-on-slos/)
