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

某个工作日下午，告警群里弹出一条“订单接口 5xx 比例升高”。值班同学先打开 Grafana，看到错误率曲线从平线抬起来；接着去日志平台按时间范围搜 ERROR，又从一个报错请求的日志里翻出 trace id，才定位到是下游某个依赖的连接池被打满。复盘时有人问：如果当时只买了日志系统，或者只做了指标监控，这个故障要多久才能定位？

<!-- more -->

## 三类数据的职责和成本模型

指标（Metrics）是聚合后的数值时间序列，适合看趋势、做告警和容量规划。它便宜、查询快、适合长期保留，但前提是标签基数可控：把 user_id、order_id、request_id 当标签放进去，时间序列数量会爆炸，Prometheus 内存和存储很快撑不住。日志（Logs）是离散事件，保留了完整上下文，适合查具体报错和现场；它最灵活，也最贵，索引和存储成本随量线性上升。链路追踪（Traces）记录单次请求跨服务、跨中间件的调用路径和耗时，适合回答“慢在哪一跳、哪次调用失败了”，通常通过采样控制成本。

一个常见的 PromQL 例子，按接口算错误比例和 P99 延迟：

```promql
# 5 分钟内接口 5xx 比例超过 1%（标签示例来自 Micrometer 指标）
sum(rate(http_server_requests_seconds_count{status=~"5.."}[5m])) by (uri)
/
sum(rate(http_server_requests_seconds_count[5m])) by (uri)
> 0.01

# 直方图指标估算 P99
histogram_quantile(0.99,
  sum(rate(http_server_requests_seconds_bucket[5m])) by (le, uri))
```

这三类数据的定位不同：指标告诉你“有异常、范围多大”，链路告诉你“哪条路径慢、哪次调用错”，日志告诉你“当时的输入、堆栈和上下文是什么”。少了任何一个，排障都会缺一块拼图。

## TraceID 串联与上下文传播

链路追踪能跨服务，靠的是上下文传播。现在通用的做法是 W3C Trace Context 规范，HTTP 头里带 `traceparent`，值包含版本、trace id、span id 和标志位；消息队列则把上下文放进消息头。网关在请求入口创建根 span，下游服务、RPC 客户端、数据库访问各自创建子 span；如果某跳没有正确传播，链路就会断成两截。

还要让日志和链路对上：把 traceId、spanId 写进日志的 MDC，日志平台按 traceId 一搜就能看到这条请求的全部日志。真正容易踩坑的是异步场景：线程池复用线程后 ThreadLocal 里的上下文丢了，或者消息消费端没有从消息头恢复上下文。完整的实现交给 OpenTelemetry 或 SkyWalking 这类链路库更省心，但要确认线程池装饰、MQ 拦截器和 JDBC 探针都安装到位。下面用一段简化代码说明入口如何解析并透传 traceId，完整 span 管理仍应由链路库完成：

```java
public class TraceIdFilter extends OncePerRequestFilter {
    private static final Pattern TRACEPARENT =
            Pattern.compile("^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$");

    @Override
    protected void doFilterInternal(HttpServletRequest request,
                                    HttpServletResponse response,
                                    FilterChain chain) throws ServletException, IOException {
        String traceId = UUID.randomUUID().toString().replace("-", "");
        String header = request.getHeader("traceparent");
        if (header != null) {
            Matcher m = TRACEPARENT.matcher(header);
            if (m.matches()) {
                traceId = m.group(1);
            }
        }
        MDC.put("traceId", traceId);
        response.setHeader("X-Trace-Id", traceId);
        try {
            chain.doFilter(request, response);
        } finally {
            MDC.remove("traceId");
        }
    }
}
```

日志格式里用 `%X{traceId}` 输出即可；跨线程时需要用装饰器把 MDC 传过去，否则异步任务里的日志查不到 traceId。

## 告警分级与 SLO

告警最容易出问题的不是技术，而是策略：每个 CPU 超过 80% 都发短信，值夜班的人很快对所有告警麻木。我更倾向于按“用户是否感知”分层：错误率、延迟、核心业务量这些症状型指标走分页告警；CPU、磁盘、连接池使用率这些原因型指标走工单或看板，只有在即将耗尽时才升级。

SLO（服务等级目标）能把告警从拍脑袋阈值变成有依据的判断。先定义 SLI（比如请求成功率、P99 延迟），再定目标（例如 99.9%），剩余的 0.1% 就是错误预算。用多窗口燃烧率告警，既能在预算快速消耗时及时叫人，也能避免单点抖动反复打扰：

```yaml
groups:
  - name: order-api-slo
    rules:
      - alert: OrderApiErrorBudgetBurn
        expr: |
          (
            sum(rate(http_server_requests_seconds_count{app="order-api",status=~"5.."}[5m]))
            /
            sum(rate(http_server_requests_seconds_count{app="order-api"}[5m]))
          ) > (14.4 * 0.001)
        for: 2m
        labels:
          severity: page
        annotations:
          summary: "order-api 5 分钟错误率超过 99.9% SLO 的快速燃烧阈值"
```

这里的 14.4 对应 1 小时内烧掉 2% 月度预算的速率，阈值要按自己的 SLO 调整。同时记得配 Alertmanager 的分组、抑制和静默，同一根因引发的几十条告警应当合并成一条。

## 排障流程与常见误区

我习惯的排障顺序是：先看大盘确认影响范围和时间点，再挑一条出错或慢的请求看链路，最后按 traceId 拉出相关日志。服务维度看 RED（请求速率、错误、耗时），资源维度看 USE（使用率、饱和度、错误）。这套顺序能避免一上来就扎进日志海里。

几个高频误区：时钟不同步导致日志和链路的先后顺序对不上，NTP 要在所有节点配好；全量采样在高峰期会把 Collector 和存储压垮，通常是按比例头部采样，再配合尾部采样保留错误和慢请求，但尾部采样要预留足够缓冲内存；指标标签基数失控往往是研发随手加业务字段造成的；日志保留期一律设得很长，账单比出事更早找上门。还有一点，三件套要有统一的资源属性（例如 service.name、instance），不然同一服务在三个系统里名字都不一样，根本关联不起来。
