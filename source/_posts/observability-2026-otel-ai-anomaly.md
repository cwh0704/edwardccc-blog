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

静态阈值难以同时处理业务周期、发布抖动和低流量噪声。异常检测可以提供偏离基线的候选，但不能凭一条高分曲线宣布根因。先统一遥测身份、保留可解释的统计证据，再让模型辅助排序与整理，处置权限仍由规则和人掌握。

<!-- more -->

## 数据底座与未采样统计

指标、日志与链路使用一致的服务、环境和实例身份。`service.name`、`deployment.environment.name` 与命名空间属于关联维度，trace 标识用于回到具体请求。资源属性和请求属性分开管理，字段名还要匹配应用实际采用的语义约定版本。

错误率分母需要尽量完整。尾部采样刻意保留错误和慢请求，直接从采样结果求比例会改变分布。可以使用应用全量计数，或在尾部采样之前生成聚合指标；经过头部采样的输入仍不等于全量，管线位置不能补回已经丢失的 span。

### 两条 trace 管线分别承担统计与留存

配置结构采用 Collector Contrib 0.117.0 的 `spanmetrics` connector 名称。未采样分支生成指标，另一分支保留错误与慢请求。代码未启动 Collector，也未连接存储后端；端点与无 TLS 设置仅用于隔离测试环境。

```yaml
receivers:
  otlp:
    protocols:
      grpc:
        endpoint: 127.0.0.1:4317
processors:
  memory_limiter:
    check_interval: 1s
    limit_mib: 512
  tail_sampling:
    decision_wait: 10s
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
connectors:
  spanmetrics:
    dimensions:
      - name: http.request.method
      - name: http.route
      - name: http.response.status_code
    histogram:
      unit: ms
exporters:
  otlp/tempo:
    endpoint: tempo:4317
    tls: {insecure: true}
  prometheusremotewrite:
    endpoint: http://mimir:9009/api/v1/push
service:
  pipelines:
    traces/metrics:
      receivers: [otlp]
      processors: [memory_limiter]
      exporters: [spanmetrics]
    traces/sampled:
      receivers: [otlp]
      processors: [memory_limiter, tail_sampling]
      exporters: [otlp/tempo]
    metrics:
      receivers: [spanmetrics]
      exporters: [prometheusremotewrite]
```

同一 trace 的 span 需到达同一个尾部采样实例。按普通请求轮询分散数据，会产生不完整决策；增加实例也需要保持路由一致。指标分支应控制维度基数，原始 URL、用户编号和异常正文不进入标签。

日志和 span 在应用入口就限制敏感载荷，进入 Collector 后再清理不能撤回先前的传输。需要关注接收拒绝、队列增长和导出失败，不能把没有新数据解释成业务恢复。检测器要区分正常、数据缺失与覆盖不足。

连接器生成的 span 调用数不天然等于 HTTP 请求数。内部调用、客户端调用与服务入口可能属于同一请求，统计时先限定入口 span 和路由范围。错误状态也要与业务定义一致，不能把预期拒绝、取消与服务器失败混成一个分子。

聚合维度变化会改变时间序列身份。新旧语义约定并行时，不应直接把两套字段的曲线相加，需核对是否描述同一批请求。指标计数、日志事件与链路样本各有采集范围，交叉验证时保留范围说明，避免把数量不一致直接判断为数据丢失。

## 季节基线与零波动护栏

按同一星期几、同一小时提取历史样本，用中位数描述中心，MAD 描述偏差。不同路由和服务分别建模，避免流量结构变化污染同一个基线。训练窗口只用过去数据，不能将当前异常点提前纳入自己的预期值。

MAD 为零时除以极小数，会把一点正常浮动变成极高分。设置业务绝对偏差下限和尺度下限，配合最小请求量，才能让分数有实际含义。下限是检测策略参数，不能宣称存在适用于所有服务的统一默认值。

连续超限要按连续时间窗计算。缺失一个小时、低流量跳过或历史样本不足时重置连续计数，不能把相隔几天的异常拼成一次持续故障。新服务缺少基线时报告覆盖不足，保留症状型静态告警作为保护。

历史窗口定期更新，发布、流量切换与节假日作为上下文。基线受到持续故障污染后，异常可能逐渐变成“正常”；需要排除已确认故障窗口，并保留原始规则版本，才能解释为何同一数值在不同日期得到不同判断。

输入先检查错误比例范围、非负请求数和递增时间，重复时间窗不能当作独立证据。窗口过期或采集延迟时暂缓连续判断，恢复后重新形成连续段。检测结果的可信范围由输入质量决定，不能靠模型给出一个置信分数补齐缺失数据。

示例为每个点扫描此前样本，便于阅读，不适合作为大规模时序处理实现。运行环境应按季节位置维护有限历史，并限制服务和路由数量。计算与存储预算提前核算，历史增长或标签漂移时停止新增维度，避免检测平台自身成为故障源。

## 离线回放异常、低流量与缺测

保存为 `anomaly_fixture.py`，执行 `python3 -I anomaly_fixture.py`。每个整数代表一个小时序号，四周合成历史没有来自生产。当前窗口含连续异常、低请求量和缺失小时，检测阈值全部显式设置。

```python
from statistics import median

def detect(points):
    hits = []
    streak = 0
    previous = None
    cold = low = 0
    for index, (hour, rate, requests) in enumerate(points):
        if not 0 <= rate <= 1 or requests < 0:
            raise ValueError("invalid_point")
        if previous is not None and hour <= previous:
            raise ValueError("non_increasing_hours")
        if previous is not None and hour != previous + 1:
            streak = 0
        previous = hour
        if requests < 50:
            streak = 0
            low += 1
            continue
        past = [value for h, value, count in points[:index]
                if count >= 50 and h % 168 == hour % 168][-4:]
        if len(past) < 4:
            streak = 0
            cold += 1
            continue
        center = median(past)
        mad = median(abs(value - center) for value in past)
        scale = max(1.4826 * mad, 0.005)
        score = (rate - center) / scale
        abnormal = score > 4 and rate - center >= 0.02
        streak = streak + 1 if abnormal else 0
        if streak >= 3:
            hits.append((hour, center, score))
    return hits, cold, low

history = [(week * 168 + hour, rate, 100)
           for week, rate in enumerate([0.01, 0.011, 0.009, 0.01])
           for hour in range(8)]
current = [(672, 0.09, 100), (673, 0.09, 100), (674, 0.09, 100),
           (675, 0.90, 10), (676, 0.09, 100), (678, 0.09, 100)]
hits, cold, low = detect(sorted(history + current))
assert [hour for hour, _, _ in hits] == [674]
assert cold == 32 and low == 1
for hour, center, score in hits:
    print(f"candidate_hour={hour} baseline={center:.4f} score={score:.1f}")
print(f"cold_points={cold} low_volume_points={low}")
print("gap_hour_678_candidate=" + str(any(hour == 678 for hour, _, _ in hits)))
constant = [(week * 168 + hour, 0.01, 100)
            for week in range(4) for hour in range(3)]
assert not detect(sorted(constant + [(672 + h, 0.015, 100) for h in range(3)]))[0]
print("zero_mad_small_change_candidate=False")
for invalid, expected in [([(0, 0.1, -1)], "invalid_point"),
                          ([(0, 0.1, 100), (0, 0.1, 100)], "non_increasing_hours")]:
    try:
        detect(invalid)
        raise AssertionError("invalid time series accepted")
    except ValueError as error:
        assert str(error) == expected
```

本地合成时序回放实测输出：

```text
candidate_hour=674 baseline=0.0100 score=16.0
cold_points=32 low_volume_points=1
gap_hour_678_candidate=False
zero_mad_small_change_candidate=False
```

结果验证连续窗口、低流量跳过、缺测重置和零 MAD 尺度下限。它没有测量真实故障召回、误报率或模型效果，四周数据也不足以验证完整业务季节性。实际时间需统一时区与窗口边界，不能把采集到达顺序当作事件时间。

### 候选需要可回溯的解释

输出保存基线、偏差、请求数、时间窗和规则版本，并能定位相应原始聚合数据。分数只用于候选排序，低量窗口被跳过后仍可能存在重大单次失败，需由绝对失败数或关键业务断言覆盖。

## 从候选到告警证据链

去重按服务、窗口和错误签名合并，抑制沿依赖关系处理级联症状。最早出现异常的节点只是调查线索，不能从时间先后自动推断根因。发布记录、错误 span 与资源耗尽信号提供不同证据，至少保留彼此的来源和时间范围。

| 层次 | 输出 | 权限边界 | 失败时保留 |
| --- | --- | --- | --- |
| 统计检测 | 偏差与候选 | 不决定修复动作 | 静态症状告警 |
| 规则聚合 | 分组、抑制与级别 | 有限告警策略 | 原始告警记录 |
| 模型辅助 | 证据摘要与查询建议 | 不执行写操作 | 原始指标与日志 |
| 人工处置 | 确认与回退决策 | 按运行手册授权 | 可审计的处置结果 |

模型只能整理被允许读取的片段，日志中的用户输入仍是不可信数据。建议查询限制到只读范围，指标名和证据引用必须可核验。没有证据的因果描述标为推测，不把语言流畅程度当成可信度。

处置结果分为真实故障、误报与覆盖不足，反馈带规则版本和有效期。静默规则需要到期复查，不能永久掩盖反复发生的异常。回放比较现行规则与候选规则时使用同一事件标注，人工确认时间和告警数量也不能与召回率混为一个目标。

## 预算、隐私与回退条件

遥测预算按信号量、标签基数、保留期和队列内存制定。尾部等待会保留未决 trace，慢请求和高峰会放大内存；内存保护触发时可能拒绝接收，采样不再完整。检测器需要感知数据质量，不能持续输出看似精确的分数。

模型辅助还设上下文、输出、调用次数和时间预算，优先聚合同一事件后再生成摘要。原始日志、提示和个人身份不发送给外部模型；独立租户的遥测按授权隔离，事件归并不能把另一个租户的错误细节暴露出来。

上线采用旁路候选模式，与既有告警并行，不自动关闭静态保护。误报增多或数据质量下降时恢复旧规则，停止模型辅助，保留原始证据供人工排查。规则回退不改变已经发生的故障，也不能自动撤回告警造成的处置动作。

自动修复需要独立的授权、范围与回滚设计，不由异常分数直接触发。是否分页仍依据可确认的用户影响与预算消耗，检测分数只作证据之一；离线回放不提供生产成效或历史性能结论。

## 参考文档

- [OpenTelemetry 文档 — Semantic Conventions](https://opentelemetry.io/docs/concepts/semantic-conventions/)
- [OpenTelemetry 文档 — Collector Configuration](https://opentelemetry.io/docs/collector/configuration/)
- [OpenTelemetry 规范 — OpenTelemetry Protocol (OTLP)](https://opentelemetry.io/docs/specs/otel/protocol/otlp/)
- [Google SRE Workbook — Alerting on SLOs](https://sre.google/workbook/alerting-on-slos/)
- [Datadog Blog — Automatically group events and reduce noise with AI-powered Intelligent Correlation](https://www.datadoghq.com/blog/aiops-intelligent-correlation/)
