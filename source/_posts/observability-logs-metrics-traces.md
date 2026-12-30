---
title: "可观测性三件套：Logs、Metrics 与 Traces"
date: 2022-10-10 22:11:00
description: "区分指标、日志、链路追踪各自适合回答的问题与成本，结合 TraceID 跨线程传播、PromQL 告警、SLO 错误预算与日常排障流程，说明三类数据如何配合，避免重复建设。"
categories:
  - 云原生
tags:
  - 可观测性
  - 监控
cover: /img/covers/observability-logs-metrics-traces.svg
---

告警显示接口错误比例升高，指标能描述范围和开始时间；日志留下异常与上下文，链路说明哪次调用、哪一跳失败。三类数据采用同一服务身份和 trace 标识，排障才能从聚合现象回到请求。重复购买存储系统并不能补齐缺失的关联关系。

<!-- more -->

## 三类信号的职责与成本

指标是聚合后的时间序列，适合趋势、告警和容量规划。标签必须可控，把用户、订单和请求编号做成标签，会让序列数量随业务增长。日志是离散事件，保留具体上下文，适合查异常，但索引、正文和保留期都要进入预算。

链路描述单次请求跨服务与依赖的调用关系及耗时，采样可以控制留存。抽到一条慢链路能提供排查线索，没抽到错误链路却不能证明没有错误。总体成功率与延迟分布应由聚合指标承担，不直接从偏向错误的采样结果求比例。

| 信号 | 适合回答 | 主要成本变量 | 不适合承担 |
| --- | --- | --- | --- |
| Metrics | 影响范围与趋势 | 标签基数、采集间隔 | 请求正文与完整堆栈 |
| Logs | 具体错误与上下文 | 事件量、索引和保留期 | 大范围实时比率计算 |
| Traces | 失败路径与调用耗时 | span 数、采样和属性 | 未采样请求的总体统计 |

### 缺失错误序列与零流量要分开

按 Micrometer 的示例指标计算接口错误率时，健康接口可能没有五百类状态的序列。用总请求序列生成同标签零值，才能补齐错误分子；直接加一个无标签零向量不能补出每个接口。总请求为零或采集缺失则应报告未知。

```promql
(
  (
    sum by (uri) (rate(http_server_requests_seconds_count{status=~"5.."}[5m]))
    or on (uri)
    (0 * sum by (uri) (rate(http_server_requests_seconds_count[5m])))
  )
  / sum by (uri) (rate(http_server_requests_seconds_count[5m]))
) > 0.01
and on (uri)
(sum by (uri) (rate(http_server_requests_seconds_count[5m])) > 0)

histogram_quantile(0.99,
  sum by (le, uri) (rate(http_server_requests_seconds_bucket[5m])))
```

`rate` 需要足够样本，新启动和采集断点会影响结果。直方图保留 `le` 聚合，分位数依赖桶边界，不能把插值结果当成逐请求精确分位数。客户端 Summary 的分位数又不能直接跨实例求平均，选择时需明确聚合范围。

接口路径采用模板，例如 `/orders/{id}`，原始路径不进入标签。缺失值补零只适用于确认总请求存在但错误序列不存在的情况，不能掩盖采集故障。告警还需独立检查数据新鲜度，错误率表达式没有结果不等于服务健康。

## TraceID 与异步上下文传播

W3C Trace Context 使用 `traceparent` 传递版本、trace 标识、父 span 标识和标志位。入站父标识来自上游，当前服务创建自己的 span，再把当前 span 标识传给下一跳。只复制同一个 trace 标识，不能构成完整的父子调用关系。

日志记录 trace 和 span 标识，便于从一次异常跳转到链路。响应里附加自定义查询标识可以方便排查，但不替代标准出站传播。标识来自请求时也不是可信身份，不能用来授权或选择租户数据，采样标志更不能授予额外权限。

线程池复用线程时，上下文可能丢失或残留。任务提交时捕获上下文，执行前恢复，结束后清理；只在工作线程中设置一次 ThreadLocal，会把上一请求的标识带给下一请求。消息消费还需从消息头提取上下文，并为当前处理建立自己的 span。

完整 span 生命周期交给已验证的链路库更稳妥，手工日志标识过滤器不等于可导出的链路实现。框架、线程池、消息客户端和自定义 RPC 分别检查传播，尤其关注异步边界是否出现两个根 span。同步请求通过不能替代这些测试。

请求头和 baggage 不携带密码、个人身份或大段业务正文。跨组织边界只传播允许的字段，日志也避免记录完整请求体。时间同步帮助解释事件先后，但因果关系来自父子调用与证据，不能单凭两台机器的时间戳判断责任。

## 用 SLO 约束分页告警

症状型指标描述用户影响，资源型指标解释原因。错误率、核心请求延迟可以进入分页告警，CPU 和连接池通常先进入看板或工单；接近耗尽且能对应用户影响时再升级，避免每次波动都打断值班。

SLO 先定义可计数的 SLI。可用性目标百分之九十九点九，允许失败比例千分之一，错误预算按符合定义的请求数计算。重试算一次用户请求还是多次服务请求需明确，不能混用两种分母来报告预算消耗。

多窗口燃烧率比较错误比例与预算比例。以三十天、小时间流量相同的简化条件为例，十四点四倍持续一小时消耗月预算的百分之二；真实流量不均匀时需按请求数求预算，不能只用时间比例作精确账本。

长窗口判断持续影响，短窗口确认当前仍在消耗，两者同时超限才触发对应策略。低请求量时比例跳动大，要补绝对失败数与最低样本门槛；关键低频业务仍需独立断言，不能因流量小就忽略一次严重失败。

Alertmanager 的分组、抑制和有期限的静默减少重复通知。数据缺失、采集故障和业务恢复分开处理；发布事件可以辅助解释，不能自动静默全部错误。告警阈值与运行手册一起版本化，回退保留已发生的通知和处置记录。

## 离线回放错误预算与缺失值

保存为 `signals_budget.py`，执行 `python3 -I signals_budget.py`。代码用合成窗口计数实现预算算术，错误序列缺失用字典无键表示。没有运行 Prometheus，不覆盖 `rate` 的外推、计数器重置、标签匹配或真实告警引擎。

```python
BUDGET_RATIO = 0.001
THRESHOLD = 14.4

def burn(errors, total):
    return None if total <= 0 else errors / total / BUDGET_RATIO

def page(long_errors, long_total, short_errors, short_total):
    if min(long_total, short_total) < 100:
        return False
    return burn(long_errors, long_total) > THRESHOLD and burn(short_errors, short_total) > THRESHOLD

totals = {"/healthy": 1000, "/idle": 0}
errors = {}
healthy = burn(errors.get("/healthy", 0), totals["/healthy"])
idle = burn(errors.get("/idle", 0), totals["/idle"])
assert healthy == 0 and idle is None
print(f"missing_error_series_burn={healthy:.1f}")
print("zero_traffic=unknown")
long = burn(200, 10000)
short = burn(20, 1000)
assert long == short == 20 and page(200, 10000, 20, 1000)
print(f"long_burn={long:.1f} short_burn={short:.1f} page=True")
assert not page(1, 10, 1, 5)
print("low_volume_page=False")
monthly_requests = 1_000_000
allowed_errors = monthly_requests * BUDGET_RATIO
raw_logs = 1_000_000 * 500 * 7
print(f"monthly_allowed_errors={allowed_errors:.0f} raw_log_gib={raw_logs / 1024**3:.2f}")
```

本地窗口计数夹具实测输出：

```text
missing_error_series_burn=0.0
zero_traffic=unknown
long_burn=20.0 short_burn=20.0 page=True
low_volume_page=False
monthly_allowed_errors=1000 raw_log_gib=3.26
```

结果验证了错误分子缺失与无流量的区别、双窗口门槛和预算换算。日志数字是假设每天一百万条、每条五百字节、保留七天的原始大小，不含索引、压缩、副本和元数据。它不能证明实际存储成本或故障发现效果。

## 排障顺序与退路

排查先确认影响范围与时间窗，再选错误或慢请求看链路，最后按 trace 标识查询日志。服务看请求、错误与耗时，资源看使用、饱和与错误。三种视角对应不同粒度，不能从一条异常日志推断整体故障，也不能用总体均值排除长尾。

保留期按用途制定，常规成功日志与错误事件不必同样长期索引。控制采样、日志级别与属性大小，采集故障时保护业务线程，不无限阻塞等待导出。预算按实际信号量统计，重复采集同一日志会增加开销，却未增加独立证据。

尾部采样需要等待和汇聚同一 trace，内存不足或 span 晚到会影响决策。头部已经丢弃的数据无法靠尾部恢复；错误率继续来自聚合计数，链路缺失单独报告。高峰时优先保住低基数指标和关键错误日志，而非所有正文全量留存。

隔离按服务与租户授权，拥有 trace 标识不代表可以读取完整日志。查询结果脱敏，跨团队排障提供必要片段，错误正文也可能复述用户输入。遥测不能成为绕过业务权限的另一条数据接口。

接入或升级分批进行，保留旧采集入口与查询路径。新导出链路失败时回到已验证配置，避免同时更换格式、采样和存储。规则回退不清除业务故障，离线计数算例也不替代真实采集、异步传播与告警联调。

## 参考文档

- [OpenTelemetry Documentation — Traces](https://opentelemetry.io/docs/concepts/signals/traces/)
- [OpenTelemetry Documentation — Context Propagation](https://opentelemetry.io/docs/concepts/context-propagation/)
- [Prometheus Documentation — Alerting Rules](https://prometheus.io/docs/prometheus/latest/configuration/alerting_rules/)
- [Google SRE Book — Monitoring Distributed Systems](https://sre.google/sre-book/monitoring-distributed-systems/)
- [Google SRE Workbook — Alerting on SLOs](https://sre.google/workbook/alerting-on-slos/)
