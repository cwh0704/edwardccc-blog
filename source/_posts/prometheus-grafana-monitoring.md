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

有一次发布后接口超时，Grafana 大盘上 CPU、内存、磁盘全是绿色，告警也没响。事后复盘才发现：我们只采了主机指标，没有线程池、连接池和 GC；告警规则里甚至没写 `for`，瞬时抖动恢复后就查不到记录。那次之后我把监控重新按“能回答哪些问题”来设计，而不是先把面板铺满。

<!-- more -->

## 拉取模型与四种指标类型

Prometheus 的核心是拉取（pull）：它按照配置定期访问目标的 `/metrics` 端点，抓取文本格式的指标样本，连同采集时间一起写入本地时序数据库。相比应用主动推数据，拉取让目标存活状态天然可见——`up == 0` 就表示抓取失败；目标列表也可以通过文件、Consul、Kubernetes 服务发现动态更新，不用每加一台机器就改配置。

每个样本由指标名和一组标签（label）唯一确定一条时间序列，例如 `http_server_requests_seconds_count{application="order-service",uri="/api/order",status="200"}`。理解“标签组合数就是序列数”非常重要，后面讲高基数和内存占用都绕不开这一点。

指标分四类，用错了 PromQL 就会得出奇怪结论：

- **Counter**：只增不减，例如请求总数、GC 次数。重启会归零，查询时要用 `rate`/`increase`，它们能处理归零重置；直接对 Counter 求差值没有意义。
- **Gauge**：可增可减的瞬时值，例如内存使用量、线程数、连接池活跃数。直接展示或求平均即可，不能拿来做 `rate`。
- **Histogram**：在客户端按预设桶统计分布，暴露 `_bucket`、`_sum`、`_count`。桶边界由客户端决定，服务端用 `histogram_quantile` 近似分位数，多个实例的同一指标可以聚合后再算。
- **Summary**：客户端直接算出分位数（如 P99），但不能跨实例聚合，因为分位数本身不可加。多副本服务想看整体 P99，优先用 Histogram。

Java 服务在 2020 年主流是 Spring Boot 2.2/2.3，接入 Micrometer 后暴露 Prometheus 格式，比单独维护 JMX Exporter 省事；老项目或非 Spring 的 JVM 进程仍然常用 `jmx_exporter`。在 `pom.xml` 里加入 `micrometer-registry-prometheus`，再把端点打开：

```yaml
# application.yml（示例）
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
        http.server.requests: true
      slo:
        http.server.requests: 100ms,300ms,1s
```

这里特意为 HTTP 请求打开直方图并设置与 SLO 对齐的桶边界：默认桶可能落在 500ms、1s 这些位置，要是业务目标是“P99 低于 300ms”，桶边界不对，算出来的分位数就只能靠猜。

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

# 4. JVM 堆内存使用量与 Full GC 速率
jvm_memory_used_bytes{application="order-service", area="heap"}
sum by (instance) (rate(jvm_gc_pause_seconds_count{application="order-service", cause="Allocation Failure"}[5m]))
```

几个细节容易踩：`rate` 的时间窗口最好不小于抓取间隔的 4 倍，窗口太短会因样本不足或抓取抖动产生锯齿；`irate` 只看最后两个点，适合看瞬时尖峰，不适合告警；`histogram_quantile` 必须保留 `le` 标签聚合，且只有在总请求量足够时才稳定；页面平均值很漂亮不代表用户不慢，尾延迟一定要用分位数看。另外 JVM 堆内存是 Gauge，看的是 GC 后的基线而不是锯齿顶点，单看瞬时值很容易误报。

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
            sum by (le) (rate(http_server_requests_seconds_bucket{application="order-service"}[5m]))) > 0.5
        for: 5m
        labels:
          severity: warning
        annotations:
          summary: "order-service P99 超过 500ms"
          description: "当前 P99 约为 {{ $value | humanizeDuration }}，已持续 5 分钟"
      - alert: OrderServiceDown
        expr: up{job="order-service"} == 0
        for: 1m
        labels:
          severity: critical
```

告警要尽量面向用户可感知的症状（错误率、延迟、可用性）加少量原因型告警（磁盘将满、连接池耗尽），每条告警都该知道“收到后第一步看哪个面板、能不能回滚”。`severity=warning` 发到值班群，`critical` 才电话通知；发布期间用静默或抑制压掉已知告警，但静默要有过期时间。

Grafana 面板按 RED 方法组织：Rate（QPS）、Errors（错误率）、Duration（延迟分位）；资源类面板按 USE 方法：使用率、饱和度、错误。一个服务一页，顶部放核心指标和发布事件注解，下面按入口、JVM、连接池、GC 分层，点击延迟图表可以通过变量下钻到具体接口。面板不是越多越好，我后来删掉了大半“看着热闹但从没人看”的图表。

## 踩坑与边界

最疼的坑是标签基数失控。有人在埋点里把 `userId`、`orderId` 或者未归一化的 `uri` 原样放进标签，一个接口几个请求就产出一条新序列，几天后 Prometheus 内存暴涨、抓取超时。解决办法是从源头限制标签：路径用路由模板而不是实际 URL，状态码用 `status`，用户维度放到日志或链路里；实在改不了，就在采集端用 `metric_relabel_configs` 丢弃或重写。

第二个坑是历史存储与高可用。单机 Prometheus 不是长期存储，默认保留周期有限，节点挂了这段时间的数据就缺了；要多副本配 Alertmanager 集群去重，长期存储再考虑远端写入。第三方推送场景才用 Pushgateway，且要配合定时任务显式清理，否则任务停了旧指标一直留着重发告警。

最后是机器时钟。Prometheus 依赖抓取时间戳，宿主机时间不同步会让 `rate` 出现负值或跳变，部署前确认 NTP。监控体系的价值不在装了多少组件，而在故障时能不能在几分钟内回答：哪里坏了、影响多少用户、和最近哪次变更有关。
