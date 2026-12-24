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

值班最消耗人的环节，通常是从几十条告警里判断哪一条值得处理。静态阈值的问题很典型：阈值松了，大促流量上涨或发布后的正常抖动都会触发；阈值紧了，又容易漏掉整体延迟只上升百分之十几、却意味着某个依赖正在退化的前兆。不少团队把“AI 异常检测”当成解药，但把时序模型直接套在每条监控曲线上，得到的往往是一堆无法解释的报警。

比较稳妥的顺序是：先把可观测数据统一，再用可解释的统计基线做初筛，模型更适合做排序和解释，而不是直接决定叫不叫醒人。

<!-- more -->

## 数据底座：Collector、资源属性与关联键

异常检测的输入质量决定上限。指标、链路和日志各自为政时，服务名和实例标识对不上，再好的模型也只能看到割裂的曲线。OpenTelemetry 用统一的资源属性描述服务身份：`service.name`、`deployment.environment.name`、`k8s.namespace.name`、`service.instance.id`，并通过 `trace_id`、`span_id` 和 exemplar 把指标点关联回具体请求。

实践中，可以先用 Collector 把遥测信号收敛到标准管线：入口限流和内存保护，尾部采样保留错误与慢请求，再用 `span_metrics` connector 从链路生成按路由和状态码聚合的指标，避免依赖应用手写大量指标名。尾部采样要求同一条 trace 的所有 span 到达同一个 Collector 实例，通常放在独立网关层并按 trace ID 做负载均衡。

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
connectors:
  # 旧版本里组件名是 spanmetrics，新版本改为 span_metrics
  span_metrics:
    dimensions:
      - name: http.request.method
      - name: http.route
      - name: http.response.status_code
    histogram:
      unit: ms
exporters:
  otlp/tempo:
    endpoint: tempo:4317
  prometheusremotewrite:
    endpoint: http://mimir:9009/api/v1/push
service:
  pipelines:
    traces/metrics:
      receivers: [otlp]
      processors: [memory_limiter]
      exporters: [span_metrics]
    traces/sampled:
      receivers: [otlp]
      processors: [memory_limiter, tail_sampling]
      exporters: [otlp/tempo]
    metrics:
      receivers: [span_metrics]
      exporters: [prometheusremotewrite]
```

这里要克制维度基数。把 `user_id`、原始 URL 或异常堆栈放进指标标签，短期方便，长期会让存储成本和查询延迟失控；高基数信息留在日志和链路里，指标只保留可聚合的维度。维度名要和应用的语义约定版本对齐，比如新版 HTTP 语义约定使用 `http.request.method`、`http.response.status_code`，否则连接器里取了维度却全是空值。另外，尾部采样会改变数据分布，异常检测最好基于全量聚合指标或单独保留未采样统计，别拿采样后的分布直接算错误率。

## 基线建模：先让统计基线跑起来

对大多数业务指标，统计基线已经能覆盖相当一部分场景：按服务、路由、状态码分组，取同一星期几、同一小时的过去样本，计算中位数和中位数绝对偏差（MAD），再叠加最小请求量门槛，避免低流量时错误率剧烈跳动。相比直接上复杂时序模型，这类做法容易解释、容易排障，也容易把结论交给 SRE 讨论。

```python
from statistics import median

def robust_candidates(points, season=168, min_requests=50,
                      z_limit=4.0, min_streak=3):
    """points: [(unix_ts, error_rate, request_count)]，按小时采样升序。
    先将秒级时间戳换算成小时序号，再按同一星期几同一小时取过去样本作基线。"""
    hits, streak = [], 0
    for i, (unix_ts, rate, reqs) in enumerate(points):
        if reqs < min_requests:
            streak = 0
            continue
        hour_idx = unix_ts // 3600
        past = [r for t, r, q in points[:i]
                if q >= min_requests and (t // 3600) % season == hour_idx % season]
        if len(past) < 2:
            continue
        med = median(past)
        mad = median([abs(x - med) for x in past])
        if mad == 0:
            # 基线完全没有波动时，用中位数相对量级构造极小分母避免除零
            mad = max(abs(med) * 0.01, 1e-9)
        score = 0.6745 * (rate - med) / mad  # 修正 z 分数，近似标准差单位
        if score > z_limit:
            streak += 1
            if streak >= min_streak:
                hits.append((unix_ts, round(rate, 4), round(med, 4), round(score, 2)))
        else:
            streak = 0
    return hits
```

实际使用时还要加三个约束：连续几个点超阈值才算异常，单点尖刺通常来自流量波动或采集延迟；低流量错误率没有统计意义，要同时看绝对计数和置信区间，必要时直接跳过检测；把发布事件、开关变更和依赖拓扑作为特征，很多“异常”在时间上和一次发布完全重合，这类关联比模型本身更有解释力。对确有周期性、趋势性的业务量指标，可以用 STL 分解或带日历特征的时序模型算预期区间，但输出必须能转成可读的上下界。

## 告警降噪：从打分到证据链

降噪流水线通常分三层：规则层做去重、抑制和延迟，同一服务同一根因的告警合并，下游依赖故障导致的级联告警静音；相关性层沿调用链把症状归到最上游、最早出现的异常节点，用错误签名和错误 span 做佐证；模型层才根据历史处置结果和当前证据强度给出优先级，帮助值班人决定先看哪一条。

处置结果要回流到下一次检测。每条告警处理后，值班人标记为真实故障、误报还是已知噪声；误报生成带过期时间的静默规则，并作为下一次调参的样本。上线新检测逻辑前，用历史数据回放，对比现有告警和候选方案的召回率、误报数量和平均确认时间；告警量没下降、召回也没提升，就不要上线。大模型适合做两件事：把多条证据整理成人能快速阅读的摘要，以及按运行手册生成下一步排查查询。它不应直接决定是否分页，日志内容可能包含用户输入，存在提示注入风险；模型也可能给出看似合理实则错误的因果结论。稳妥的做法是让它输出引用的指标和日志证据加建议动作，最终判断仍由规则和人完成。

## 检测逻辑容易误判的场景

相关性不等于因果。发布、流量变化和错误率同时出现只能算线索，混乱的线上环境里总有巧合。请求数很少时，错误率没有统计意义，应结合绝对计数、置信区间或业务影响判断；新服务没有历史基线，可以先借用同类服务的分布做对照，很快切换为自身基线，并明确标注覆盖不足。

全自动根因也不值得追求，自动修复的风险远高于自动告警降噪，先把证据链摆清楚，再逐步引入受限的自动化。存储后端和检测算法都可能更换，标准 OTLP 数据是长期资产，语义不要绑定在某个厂商的专有格式上；同时核对语义约定版本升级带来的字段改名。

异常检测解决的是“信号太多、注意力有限”的问题，省不掉理解系统这一步。好的实现让值班人更快看懂异常，少一个需要猜测的黑盒。

## 参考文档

- [OpenTelemetry 文档 — Semantic Conventions](https://opentelemetry.io/docs/concepts/semantic-conventions/)
- [OpenTelemetry 文档 — Collector Configuration](https://opentelemetry.io/docs/collector/configuration/)
- [OpenTelemetry 规范 — OpenTelemetry Protocol (OTLP)](https://opentelemetry.io/docs/specs/otel/protocol/otlp/)
- [Google SRE Workbook — Alerting on SLOs](https://sre.google/workbook/alerting-on-slos/)
- [Datadog Blog — Automatically group events and reduce noise with AI-powered Intelligent Correlation](https://www.datadoghq.com/blog/aiops-intelligent-correlation/)
