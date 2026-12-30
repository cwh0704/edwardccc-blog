---
title: "Prometheus + Grafana 监控体系入门"
date: 2020-08-21 12:19:00
description: "从拉取模型、四种指标类型与 Exporter 讲起，结合 Spring Boot 的 JVM 监控示例梳理 PromQL 查询、告警规则与 Grafana 面板设计，并总结高基数标签、抓取与时钟同步等常见误区。"
categories:
  - 云原生
tags:
  - Prometheus
  - 监控
cover: /img/covers/prometheus-grafana-monitoring.svg
---

发布后接口开始超时，Grafana 面板上 CPU、内存、磁盘却都是正常的绿色，告警也没响，这种场面并不少见。常见原因是监控只采了主机指标，没有线程池、连接池和 GC 指标；告警规则里又没写 `for`，瞬时抖动恢复后只留下一条没来得及触发的记录。监控设计需明确各面板回答的故障问题，例如请求延迟与线程池、连接池和 GC 状态的关联，再确定采集范围与告警规则。

<!-- more -->

## 拉取模型与四种指标类型

Prometheus 的核心是拉取（pull）：它按配置定期访问目标的 `/metrics` 端点，抓取文本格式的指标样本，连同采集时间一起写入本地时序数据库。相比应用主动推数据，拉取让目标存活状态天然可见，`up == 0` 就表示抓取失败；目标列表也可以通过文件、Consul、Kubernetes 服务发现动态更新，不用每加一台机器就改配置。

每个样本由指标名和一组标签（label）唯一确定一条时间序列，例如 `http_server_requests_seconds_count{application="order-service",uri="/api/order",status="200"}`。理解“标签组合数就是序列数”很重要，后面讲高基数和内存占用都绕不开这一点。

指标分四类，用错了 PromQL 就会得出奇怪结论：

| 类型 | 行为 | 查询注意 |
| --- | --- | --- |
| Counter | 只增不减，例如请求总数、GC 次数；重启会归零 | 用 `rate`/`increase`，它们能处理归零重置；直接求差值没有意义 |
| Gauge | 可增可减的瞬时值，例如内存使用量、线程数、连接池活跃数 | 直接展示或求平均，不能拿来做 `rate` |
| Histogram | 客户端按预设桶统计分布，暴露 `_bucket`、`_sum`、`_count` | 桶边界由客户端决定，服务端用 `histogram_quantile` 近似分位数，多个实例的同一指标可以聚合后再算 |
| Summary | 客户端直接算出分位数（如 P99） | 不能跨实例聚合，因为分位数本身不可加；多副本服务想看整体 P99，优先用 Histogram |

Spring Boot 2.2/2.3 的 Java 服务可通过 Micrometer 暴露 Prometheus 格式；老项目或非 Spring 的 JVM 进程也可使用 `jmx_exporter`。在 `pom.xml` 中加入 `micrometer-registry-prometheus` 并开放端点，需要核对 HTTP 请求直方图与业务 SLO 的桶边界。

```yaml
# application.yml（示例，Spring Boot 2.3 写法）
management:
  endpoints:
    web:
      exposure:
        include: health,info,prometheus
  metrics:
    tags:
      application: order-service
    distribution:
      percentiles-histogram:
        "[http.server.requests]": true
      slo:
        "[http.server.requests]": 100ms,300ms,1s
```

这里为 HTTP 请求打开直方图并设置与 SLO 对齐的桶边界。`percentiles-histogram` 默认会在 1ms 到 1min 范围内生成一组指数分布的桶，密度不低、每个接口和状态码都会多出几十条 `le` 序列；

如果业务目标是“P99 低于 300ms”，用 `slo` 补上 100ms、300ms、1s 这几个关键边界，再配合 `minimum-expected-value`、`maximum-expected-value` 收窄范围，既省序列又能让分位数在关键阈值附近更准。Spring Boot 2.2 里对应的属性名叫 `sla`，2.3 才改成 `slo`，照着旧文档配不上时先检查版本。

```yaml
# prometheus.yml（示例）
global:
  scrape_interval: 15s
  evaluation_interval: 15s

scrape_configs:
  - job_name: order-service
    metrics_path: /actuator/prometheus
    static_configs:
      - targets: ['10.0.0.11:8080', '10.0.0.12:8080']
        labels:
          env: staging
```

## PromQL：把指标变成可回答的问题

面板和告警最终都落到查询上。几个高频写法：

```promql
# 1. 每个实例的 5 分钟平均 QPS
sum by (instance) (rate(http_server_requests_seconds_count{application="order-service"}[5m]))

# 2. 平均耗时（只能看趋势，不能代表长尾）
sum(rate(http_server_requests_seconds_sum{application="order-service"}[5m]))
  /
sum(rate(http_server_requests_seconds_count{application="order-service"}[5m]))

# 3. 按接口统计 P99（Histogram 近似）
histogram_quantile(0.99,
  sum by (le, uri) (rate(http_server_requests_seconds_bucket{application="order-service"}[5m])))

# 4. JVM 堆内存使用量与 GC Pause 速率
sum by (instance) (jvm_memory_used_bytes{application="order-service", area="heap"})
sum by (instance) (rate(jvm_gc_pause_seconds_count{application="order-service"}[5m]))
```

几个细节容易踩：`rate` 的时间窗口最好不小于抓取间隔的 4 倍，窗口太短会因样本不足或抓取抖动产生锯齿；`irate` 只看最后两个点，适合看瞬时尖峰，不适合告警；`histogram_quantile` 必须保留 `le` 标签聚合，而且它是在桶内做线性插值，桶边界没覆盖到真实延迟分布、或者最大桶太小导致大量样本落在 `+Inf` 里，算出来的 P99 会明显失真。

按接口算分位时 `sum by (le, uri)` 不能漏掉 `uri`，否则得到的是所有接口混在一起的总体分位数，一个慢接口会被大量快请求稀释。总体平均值可能掩盖慢请求，尾延迟需结合分位数与接口维度分别观察。

JVM 堆内存是 Gauge，`jvm_memory_used_bytes` 会按 `id` 拆成多个内存池序列，不聚合直接看图会得到多条线，用 `sum by (instance)` 或按池筛选更清晰。看堆内存更关注 GC 后的基线，不必盯着锯齿顶点，单看瞬时值很容易误报；GC 指标也最好按 GC 类型或 `action` 标签分开看，不同收集器、不同 `cause` 的标签值并不一致。

## 告警与看板：少而可执行

告警在 Prometheus 里按规则文件求值，触发后发给 Alertmanager。Alertmanager 负责分组（group）、抑制（inhibit）、静默（silence）和路由，避免一次网络抖动引发几百条相同告警。规则里的 `for` 是必需的防抖：指标越线持续一段时间再发，能过滤大部分瞬时毛刺。

```yaml
# alert-rules.yml（示例）
groups:
  - name: order-service
    rules:
      - alert: HttpP99LatencyHigh
        expr: |
          histogram_quantile(0.99,
            sum by (le, uri) (rate(http_server_requests_seconds_bucket{application="order-service"}[5m]))) > 0.5
        for: 5m
        labels:
          severity: warning
        annotations:
          summary: "order-service {{ $labels.uri }} P99 超过 500ms"
          description: "当前 P99 约为 {{ $value | humanizeDuration }}，已持续 5 分钟"
      - alert: OrderServiceDown
        expr: up{job="order-service"} == 0
        for: 1m
        labels:
          severity: critical
```

告警要尽量面向用户可感知的症状（错误率、延迟、可用性）加少量原因型告警（磁盘将满、连接池耗尽），每条告警都要让人知道收到后第一步看哪个面板、能不能先回滚。`severity=warning` 发到值班群，`critical` 才电话通知；发布期间用静默或抑制压掉已知告警，但静默要有过期时间。

Grafana 面板按 RED 方法组织：Rate（QPS）、Errors（错误率）、Duration（延迟分位）；资源类面板按 USE 方法：使用率、饱和度、错误。一个服务一页，顶部放核心指标和发布事件注解，再往下按入口、JVM、连接池、GC 分层，点击延迟图表可以通过变量下钻到具体接口。面板按排障用途保留，缺少明确使用场景的图表可以移除；请求、JVM、连接池和 GC 分层仍需保持对应的查询入口。

## 标签基数、存储与时钟问题

最常见的问题是标签基数失控。有人在埋点里把 `userId`、`orderId` 或者未归一化的 `uri` 原样放进标签，一个接口几个请求就产出一条新序列，几天后 Prometheus 内存暴涨、抓取超时。

解决办法是从源头限制标签：路径用路由模板，不用实际 URL，状态码用 `status`，用户维度放到日志或链路里；实在改不了，就在采集端用 `metric_relabel_configs` 丢弃或重写，`labeldrop`、`replace` 都是在数据入库前做裁剪的手段。

历史存储和高可用同样容易忽略。单机 Prometheus 不是长期存储，默认保留 15 天，也受磁盘容量限制，节点挂了这段时间的数据就缺了；常见做法是跑两套 Prometheus 抓同样的目标做冗余，Alertmanager 集群会对重复告警去重分组，长期存储再考虑远端写入。

第三方推送场景才用 Pushgateway，抓取它的 job 要设置 `honor_labels: true`，而且推送上去的指标不会自动过期，任务停了旧指标会一直留着继续触发告警，需要定时清理或通过管理接口显式删除对应分组的指标，开启持久化时还要注意清理重启后的残留。

时钟问题也常被误解。Prometheus 抓取时通常用服务器自己的时间给样本打时间戳，大多数 exporter 的 `/metrics` 输出并不带时间戳，所以目标机器时钟偏几秒一般不影响指标时间轴；但如果 exporter 自己输出时间戳且 `honor_timestamps` 保持默认的 true，或者通过 Pushgateway、远端写入带入第三方时间戳，目标端的时间偏差就会直接写进 TSDB。

更关键的是 Prometheus 服务器、Alertmanager 和 Grafana 所在机器的时钟：服务器时间回拨会让时间序列出现乱序、断点或 `rate` 异常尖峰，时间漂移会让告警静默和面板时间对不上。部署前确认所有相关机器的 NTP 状态，运行期间观察时钟漂移，并将异常时间段与乱序、断点和告警静默记录对照。

监控体系是否够用，最终看故障时能不能在几分钟内回答：哪里坏了、影响多少用户、和最近哪次发布或配置变更有关。

## 参考文档

- [Prometheus Documentation: Metric Types](https://prometheus.io/docs/concepts/metric_types/)
- [Prometheus Documentation: Querying Basics](https://prometheus.io/docs/prometheus/latest/querying/basics/)
- [Prometheus Documentation: Alerting Rules](https://prometheus.io/docs/prometheus/latest/configuration/alerting_rules/)
- [Grafana Documentation: Prometheus Data Source](https://grafana.com/docs/grafana/latest/datasources/prometheus/)
- [Grafana Labs Blog: Introduction to PromQL](https://grafana.com/blog/introduction-to-promql-the-prometheus-query-language/)
