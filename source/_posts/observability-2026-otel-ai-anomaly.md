---
title: "可观测性 2026：OpenTelemetry 与 AI 异常检测"
date: 2026-09-17 12:44:00
description: "以统一 OpenTelemetry 数据为底座，介绍基线建模、异常检测和告警降噪的落地方法，强调可解释证据链、反馈闭环，以及模型误报和低流量场景下的边界。"
categories:
  - 云原生
tags:
  - OpenTelemetry
  - 可观测性
cover: /img/covers/observability-2026-otel-ai-anomaly.svg
---

值班最消耗人的不是处理故障，而是从几十条告警里判断哪一条值得起床。静态阈值的问题很典型：阈值设得松，大促流量上涨或发布后正常抖动都会触发；设得紧，又容易漏掉那种整体延迟只上升了百分之十几、却意味着某个依赖正在退化的前兆。这两年很多团队把“AI 异常检测”当成解药，但如果直接拿时序模型套在每条监控曲线上，得到的只会是一堆无法解释的报警。

我在内部测试环境做过一轮告警降噪实验，体会是：统一的可观测数据是前提，统计基线比复杂模型更可靠，而模型最适合做的是排序和解释，不是直接决定叫不叫醒人。

<!-- more -->

## 先把数据底座统一：Collector 与关联键

异常检测的输入质量决定了上限。如果指标、链路和日志各自为政，服务名和实例标识对不上，再好的模型也只能看到割裂的曲线。OpenTelemetry 的价值在于用统一的资源属性（resource attributes）描述服务身份：service.name、deployment.environment.name、k8s.namespace.name 等，并通过 trace_id、span_id 和 exemplar 把指标点关联回具体请求。

实践中，我会先用 Collector 把遥测信号收敛到标准管线：入口限流，尾部采样保留错误和慢请求，再用 spanmetrics connector 从链路生成按路由和状态码聚合的指标，避免依赖应用手写大量指标名。

```yaml
receivers:
  otlp:
    protocols:
      grpc:
        endpoint: 0.0.0.0:4317
processors:
  memory_limiter:
    check_interval: 1s
    limit_mib: 2048
  tail_sampling:
    decision_wait: 10s
    policies:
      - name: errors
        type: status_code
        status_code: { status_codes: [ERROR] }
      - name: slow
        type: latency
        latency: { threshold_ms: 800 }
      - name: baseline
        type: probabilistic
        probabilistic: { sampling_percentage: 5 }
exporters:
  otlp/tempo:
    endpoint: tempo:4317
connectors:
  spanmetrics:
    dimensions:
      - name: http.method
      - name: http.route
      - name: http.response.status_code
    histogram:
      unit: ms
service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [memory_limiter, tail_sampling]
      exporters: [otlp/tempo, spanmetrics]
    metrics:
      receivers: [spanmetrics]
      exporters: [prometheusremotewrite]
```

这里要特别克制维度基数。把 user_id、原始 URL 或异常堆栈放进指标标签，短期看很方便，长期会让存储成本和查询延迟失控。高基数信息应该留在日志和链路里，指标只保留可聚合的维度。

## 基线建模：先做可解释统计，再考虑模型

我在实验里比较过直接上时序模型和先做统计基线。对大多数业务指标，后者已经能覆盖相当一部分场景：按服务、路由、状态码分组，使用过去同时间段的滑动窗口，计算中位数和中位数绝对偏差（MAD），再叠加最小请求量门槛，避免低流量时错误率剧烈跳动。上面的指标和下面的数据用同一套资源属性对齐，就能把“错误率偏高”定位到某条路由。

```python
import numpy as np

def robust_anomalies(series, window_hours=168, min_requests=50, z_threshold=4.0):
    """series: [(timestamp, error_rate, request_count)]，按时间升序。
    返回持续超过阈值的中位数/MAD 异常点，仅作排序候选，不直接触发分页。"""
    hits = []
    for i in range(window_hours, len(series)):
        ts, value, requests = series[i]
        if requests < min_requests:
            continue
        hist = np.array([v for _, v, _ in series[i - window_hours:i]])
        median = np.median(hist)
        mad = np.median(np.abs(hist - median)) or 1e-9
        score = 0.6745 * (value - median) / mad
        if score > z_threshold:
            hits.append((ts, round(value, 4), round(median, 4), round(score, 2)))
    return hits
```

实际使用时还要加两个约束：第一，连续几个点超阈值才算异常，单点尖刺通常来自流量波动或采集延迟；第二，把发布事件、开关变更和依赖拓扑作为特征。很多“异常”在时间上和一次发布完全重合，这比模型本身更有解释力。

对于确有周期性、趋势性的业务量指标，可以用 STL 分解或带日历特征的时序模型，把预期区间算出来，再把模型输出转成可读的上下界。但无论用什么模型，告警文本都必须给出：当前值、预期范围、偏离开始时间、贡献最大的维度，以及同一时间窗内的变更事件和下游错误。否则值班人只能选择忽略或盲信。

## 告警降噪与闭环：从模型打分到证据链

告警降噪的流水线通常分三层。第一层是规则层面的去重和抑制：同一服务同一根因的告警合并，下游依赖故障导致的级联告警延迟或静音。第二层是相关性分组：沿调用链把症状归到最上游、最早出现的异常节点，日志里的错误签名和链路中的错误 span 作为佐证。第三层才是模型排序：根据历史处置结果和当前证据强度给出优先级，帮助值班人决定先看哪一条。

反馈闭环很关键。每条告警被处理后，值班人标记为真实故障、误报还是已知噪声；误报要能生成带过期时间的静默规则，并作为下一次调参的样本。没有这个反馈数据，模型永远无法验证自己是否比阈值更好。上线新检测逻辑前，我会先用历史数据回放，对比现有告警和候选方案的召回率、误报数量以及平均确认时间；如果告警量没有下降而召回也没提升，就不值得上线。

大模型在这个链路里适合做两件事：把多条证据整理成人能快速阅读的摘要，以及根据运行手册生成下一步排查查询。但不应让它直接决定分页——日志内容可能包含用户输入，存在提示注入风险；模型也可能给出看似合理实则错误的因果结论。稳妥的做法是让它输出“引用到的指标和日志链接 + 建议动作”，最终判断仍由规则和人来完成。

## 边界与常见误区

- **相关性不等于因果**：发布、流量变化和错误率同时出现，只能作为线索；混乱的线上环境里总有巧合。
- **低流量与稀疏错误**：错误率在请求数很少时没有统计意义，应该同时看绝对计数和置信区间，或直接跳过检测。
- **新服务冷启动**：没有历史基线时，可以先借用同类服务的分布做对照，但很快要切换为自身基线，并明确标注覆盖不足。
- **不要追求全自动根因**：自动修复的风险远高于自动告警降噪，先让系统把证据摆清楚，再逐步引入受限的自动化。
- **保留原始 OTel 数据**：存储后端和检测算法都可能更换，标准的 OTLP 数据是长期资产，不要把语义绑定在某个厂商专有格式上。

归根结底，AI 异常检测解决的是“信号太多、注意力有限”的问题，而不是“可以不用理解系统”。好的实现应该让值班人更快看懂异常，而不是多出一个需要猜测的黑盒。
