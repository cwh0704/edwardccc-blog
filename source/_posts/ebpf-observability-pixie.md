---
title: "eBPF 可观测性：用 Pixie 做无侵入追踪"
date: 2025-08-06 22:18:00
description: "介绍 Pixie 基于 eBPF 的无侵入采集原理、PxL 查询和自动服务依赖图，对比 Sidecar 与 SDK Agent 方案，并总结内核兼容与性能开销等边界。"
categories:
  - 云原生
tags:
  - eBPF
  - 可观测性
cover: /img/covers/ebpf-observability-pixie.svg
---

排查线上跨服务超时，最棘手的状况往往是链路里夹着几套没有接入链路追踪的老服务。把 OpenTelemetry SDK 逐个埋进去、回归再发版，短期排期根本来不及；给全集群 Pod 批量注入 Sidecar 代理又涉及重建和额外资源消耗。

Pixie 这类基于 eBPF 的无侵入可观测工具，可以在不改应用代码、不重启业务容器的前提下还原服务依赖、HTTP 慢接口和底层慢 SQL。它能迅速兜住应急排障窗口，但内存留存时长、加密协议覆盖和敏感数据治理上也有清晰的工程边界。

<!-- more -->

## Pixie 的采集与边缘存储架构

Pixie 在每个 Kubernetes 集群里部署一套名为 Vizier 的数据面，把采集、协议还原和短期存储都留在集群内部，只在发起查询或配置导出插件时汇总结果。这套设计绕开了“把全量原始明文流量一股脑推向中心存储”的高昂带宽和存储账单。

### PEM 与 Vizier 数据流

每个节点上以 DaemonSet 运行的 PEM（Pixie Edge Module）承担了最重的工作：在内核态通过 kprobes 挂载网络系统调用（如 `connect`、`send`、`recv`）抓取原始连接与字节流，在用户态通过 uprobes 挂载 OpenSSL、BoringSSL、Go `crypto/tls` 等加密库的加解密入口，在明文进入加密层之前完成拦截。字节流进入 PEM 内的协议解析器后，还原成 HTTP/1.1、HTTP/2、gRPC、DNS、MySQL、PostgreSQL、Redis、Kafka 等结构化事件，直接写入节点本地内存环形缓冲表。

```text
+-------------------------------------------------------------------+
| Kubernetes Worker Node (DaemonSet: PEM)                           |
|                                                                   |
|  [App Process] --(TLS/Socket)--> [uprobes / kprobes (eBPF)]       |
|                                          |                        |
|                                          v                        |
|  [Protocol Parsers: HTTP/gRPC/MySQL/Redis/DNS]                    |
|                                          |                        |
|                                          v                        |
|  [In-Memory Ring Buffer Tables: http_events, mysql_events, ...]   |
+----------------------------+--------------------------------------+
                             |  (PxL 算子下推执行，仅回传聚合/过滤结果)
                             v
+-------------------------------------------------------------------+
| Vizier Control Plane (Cluster Internal)                           |
|  [Query Broker] <---> [Metadata Service (Pod/Service/NS 映射)]    |
|        |                                                          |
|        v                                                          |
|  [Kelvin (跨节点聚合、Join 与定时 OTel 导出)]                     |
+----------------+----------------------------------+---------------+
                 |                                  |
                 v                                  v
     [px CLI / Live UI / API]            [OTel Collector -> Prometheus/Tempo]
```

当运维或研发通过 `px` 命令行或 Live UI 发起查询时，Query Broker 将 PxL 脚本编译成分布式执行计划，过滤和本地聚合尽量下推到各个节点的 PEM 并行算完，只有跨节点 Join 和全局排序才会送到 Kelvin 汇总。因为所有服务调用都必经 Socket，PEM 天然能结合 Metadata 服务拼出实时服务依赖图，给出每条边的吞吐、延迟和错误率。

### 边缘内存缓冲与中心化存储对比

把原始事件留在节点内存环形缓冲里，写满后自动覆盖最老记录，带来了与传统中心化 APM 完全不同的成本和留存特征：

| 对比维度 | Pixie 边缘内存缓冲 | 传统中心化 APM / 链路存储 |
| --- | --- | --- |
| 原始事件落点 | 节点本地 PEM 内存表 | 外部时序库 / ES / ClickHouse 集群 |
| 默认留存窗口 | 取决于节点流量，通常数小时至约 24 小时 | 7 天至 90 天以上，可按冷热分层扩展 |
| 跨机房/中心传输开销 | 仅查询结果或聚合指标出节点，极低 | 全量 Span 持续上报，网络与写入成本高 |
| 采样策略 | 节点内默认全量抓取，排障时再按条件查 | 往往需前置头部采样或尾部采样控成本 |
| 业务语义与 Trace 串联 | 抓 Socket 协议事件，不自动注入 Trace ID | 进程内埋点可带业务字段与完整调用树 |

这种架构把短周期全量抓包和长周期指标归档天然分了层：突发故障发生后的几小时内，工程师可以直接回溯未经采样的原始慢请求与 SQL；超过留存窗口的历史趋势和 SLA 报表，则交给聚合导出后的长期存储体系承接。

### 节点准入与内核前置条件

Pixie 对底层节点环境有明确门槛。集群需要 Kubernetes 1.21 以上，Linux 节点内核版本不低于 4.14，并且 PEM Pod 必须以 `privileged` 权限运行以加载和挂载 BPF 程序；在未启用完整 BTF 的旧内核发行版上，还需要节点预装对应的内核头文件以便动态编译探针。

托管的无服务器节点形态（如 EKS Fargate、GKE Autopilot）不开放特权容器和宿主内核 BPF 挂载，无法部署 PEM。此外每个节点建议预留至少 1 GiB 至 2 GiB 独立内存配额给 PEM，上线前要核对集群的 PodSecurity 策略、污点容忍和节点内存水位。

## 跨服务慢请求排查实战：HTTP 与 MySQL 关联

Pixie 的所有界面和命令行底层执行的都是同一种类 Python 数据帧语言 PxL。排障时通常先从自动拓扑图里圈定 P99 异常的服务，再用 PxL 把同一 Pod 在同一时间窗口里的 HTTP 慢请求和下游数据库慢查询拼到一起验证因果。

### 联合 http_events 与 mysql_events 定位慢 SQL

在没有分布式 Trace ID 穿透的老服务里，单看 `http_events` 只能确认某个接口耗时飙升，无法判断是 CPU 计算卡顿、下游 RPC 超时还是数据库慢查询拖慢了接口。利用 `df.ctx['pod']` 取出工作负载名称，再把事件时间戳按 10 秒窗口对齐（`px.bin`），就能把同一个业务 Pod 在慢请求爆发窗口内发出的慢 MySQL 语句关联出来：

```python
import px

# 1. 从最近 15 分钟的 http_events 筛出慢请求或 5xx 错误
http_df = px.DataFrame(table='http_events', start_time='-15m')
http_df.namespace = http_df.ctx['namespace']
http_df.pod = http_df.ctx['pod']
http_df.service = http_df.ctx['service']
http_df.latency_ms = http_df.latency / 1e6

http_df = http_df[http_df.namespace == 'order-prod']
http_df = http_df[(http_df.resp_status >= 500) or (http_df.latency_ms > 500)]
http_df.time_bucket = px.bin(http_df.time_, px.seconds(10))

slow_http = http_df.groupby(['time_bucket', 'pod', 'service', 'req_path']).agg(
    http_hits=('resp_status', px.count),
    http_max_ms=('latency_ms', px.max),
)

# 2. 同期读取 mysql_events，筛出同命名空间内耗时超过 200ms 的 SQL
sql_df = px.DataFrame(table='mysql_events', start_time='-15m')
sql_df.namespace = sql_df.ctx['namespace']
sql_df.pod = sql_df.ctx['pod']
sql_df.sql_latency_ms = sql_df.latency / 1e6

sql_df = sql_df[(sql_df.namespace == 'order-prod') and (sql_df.sql_latency_ms > 200)]
sql_df.time_bucket = px.bin(sql_df.time_, px.seconds(10))

slow_sql = sql_df.groupby(['time_bucket', 'pod', 'remote_addr', 'req_cmd', 'req_body']).agg(
    sql_hits=('sql_latency_ms', px.count),
    sql_max_ms=('sql_latency_ms', px.max),
)

# 3. 按时间窗和 Pod 关联，定位拖慢接口的具体慢 SQL
joined = slow_http.merge(
    slow_sql,
    how='inner',
    left_on=['time_bucket', 'pod'],
    right_on=['time_bucket', 'pod'],
    suffixes=['', '_sql'],
)

out = joined[['time_bucket', 'pod', 'req_path', 'http_hits', 'http_max_ms',
              'remote_addr', 'req_cmd', 'sql_max_ms', 'req_body']]
px.display(out.head(20), 'slow_http_with_mysql')
```

这段脚本把过滤和两阶段 `groupby` 下推在各节点 PEM 上完成，回传到 Kelvin 的只是少量超过阈值的聚合行，即使在较高 QPS 集群里也不会触发大表全量拉取。如果 HTTP 请求头里本身带有 `X-Request-Id` 或 `traceparent`，还可以配合内置脚本 `px/http_trace_id` 直接按单条请求做精确过滤。

### 测试集群 px run 排查输出示例

将上面的脚本保存为 `slow_http_mysql.pxl`，在测试集群通过 CLI 执行 `px run -f slow_http_mysql.pxl -o table`，会直接打印对齐后的关联结果（示例测试集群输出）：

```text
Table ID: slow_http_with_mysql
TIME_BUCKET            POD                        REQ_PATH                 HTTP_HITS  HTTP_MAX_MS  REMOTE_ADDR    REQ_CMD  SQL_MAX_MS  REQ_BODY
2025-08-05T10:14:20Z   order-api-6d8f9b7c-k9p2m   /api/v1/orders/history   18         1482.6       10.24.8.15     Query    1294.3      SELECT id, status, amount FROM orders WHERE merchant_id = 4081 AND created_at >= '2025-07-01' ORDER BY id DESC LIMIT 50
2025-08-05T10:14:30Z   order-api-6d8f9b7c-k9p2m   /api/v1/orders/history   24         1630.1       10.24.8.15     Query    1412.8      SELECT id, status, amount FROM orders WHERE merchant_id = 4081 AND created_at >= '2025-07-01' ORDER BY id DESC LIMIT 50
2025-08-05T10:14:30Z   order-api-6d8f9b7c-v3x8n   /api/v1/orders/export    6          945.4        10.24.8.15     Query    803.2       SELECT COUNT(*) FROM orders WHERE status = 'PENDING' AND updated_at < '2025-08-01'
```

看到这张表，排查路径一下就缩窄了：`/api/v1/orders/history` 在 10 秒窗内出现 24 次慢请求，峰值耗时 1630.1 ms，同期同一 Pod 发往 `10.24.8.15` 的 `SELECT ... WHERE merchant_id = ... AND created_at >= ...` 耗时达到 1412.8 ms，两者差值仅 200 ms 左右，基本可以锁定问题出在数据库查询计划或联合索引缺失上，省去了在应用侧加日志重新发版的等待时间。

## 生产部署配置与合规治理

把 Pixie 从测试集群推到生产环境，最容易出事故的环节集中在三处：节点内存吃紧导致事件快速淘汰、请求明文与 SQL 参数触发数据合规红线、以及缺少长期留存导致故障过后复盘无据可查。

### PEM 内存上限与保留窗口估算

PEM 默认内存限制是 `2Gi`，其中约 60%（约 1.2 GiB）分配给协议事件表和指标表，其余留给 eBPF 缓冲区、元数据缓存与查询执行。单节点实际可保留时长取决于事件写入速率：假设某高流量节点每秒产生 3,000 条 HTTP 与数据库事件、平均单条记录占用 1.2 KB，则每秒消耗约 3.5 MB，1.2 GiB 环形缓冲大约 6 分钟就会绕回覆盖。

在高吞吐业务节点上，需要通过压测先观察 PEM 的 CPU 占用和事件丢弃情况（运行内置脚本 `px/agent_status` 与 `px/stirling_errors` 检查探针健康度和环形缓冲区溢出计数），再决定调大 `pemMemoryLimit` 还是收敛采集协议与命名空间。

### 命名空间收敛与敏感数据脱敏

默认模式下 Pixie 能抓到完整的 HTTP 请求体、Header 以及带明文参数的 SQL 文本，里面可能包含认证 Token、手机号、订单金额或用户信息。生产集群部署 Vizier 时，应当显式开启 `dataAccess: Restricted`，该模式会在采集与展示侧自动屏蔽 PII 和请求/响应正文、只保留路径、状态码、耗时与参数化后的 SQL 轮廓。

通过 Helm 部署 Vizier 时，可以把内存上限、受限访问模式和节点调度约束收敛到一份显式 `values-prod.yaml` 中：

```yaml
# Pixie Vizier 生产环境 Helm values 示例
deployKey: "px-dep-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
clusterName: "prod-cn-east-01"
# 开启受限数据访问模式，隐藏请求体与敏感明文字段
dataAccess: "Restricted"
# 按高流量节点压测结果调整 PEM 内存上限
pemMemoryLimit: "4Gi"
# 限制 PEM 调度范围，避开无特权或 GPU 专用节点池
patches:
  vizier-pem: |
    spec:
      template:
        spec:
          affinity:
            nodeAffinity:
              requiredDuringSchedulingIgnoredDuringExecution:
                nodeSelectorTerms:
                  - matchExpressions:
                      - key: observability.pixie.io/enabled
                        operator: In
                        values: ["true"]
```

如果安全审计要求可观测数据完全不出私有网络，应采用自托管控制面替代 SaaS Cloud 控制面，并配合 RBAC 管控哪些账号能执行自定义 PxL 脚本。宁可牺牲请求体明文细节，也不要让敏感业务数据长期驻留在无审计的节点内存表里。

### 通过 OpenTelemetry Plugin 导出长期指标

节点内存表天然不适合存一周以上的历史趋势。Pixie 提供了 OpenTelemetry Plugin 机制，可以在集群内按固定周期运行 PxL 脚本，把聚合后的红黄指标（吞吐、错误率、延迟分位）以标准 OTLP 协议推送到现有的 OpenTelemetry Collector，再转存进 Prometheus 或 Tempo。

```python
import px

# 定时任务脚本：每 60 秒汇总一次 HTTP 指标并导出到 OTel Collector
df = px.DataFrame(table='http_events', start_time='-60s')
df.namespace = df.ctx['namespace']
df.service = df.ctx['service']
df.pod = df.ctx['pod']
df = df[df.namespace == 'order-prod']

df.time_ = px.bin(df.time_, px.seconds(60))
df.latency_ms = df.latency / 1e6
df.is_err = df.resp_status >= 500

agg = df.groupby(['time_', 'service', 'pod', 'req_path']).agg(
    request_count=('resp_status', px.count),
    error_count=('is_err', px.sum),
    latency_sum=('latency_ms', px.sum),
    latency_quantiles=('latency_ms', px.quantiles),
)
agg.latency_p50 = px.pluck_float64(agg.latency_quantiles, 'p50')
agg.latency_p99 = px.pluck_float64(agg.latency_quantiles, 'p99')
agg.error_rate = agg.error_count / agg.request_count

px.export(
    agg,
    px.otel.Data(
        resource={
            'service.name': agg.service,
            'k8s.pod.name': agg.pod,
            'service.instance.id': agg.pod,
        },
        data=[
            px.otel.metric.Summary(
                name='http.server.duration',
                count=agg.request_count,
                sum=agg.latency_sum,
                quantile_values={
                    0.50: agg.latency_p50,
                    0.99: agg.latency_p99,
                },
                attributes={'http.route': agg.req_path},
            ),
            px.otel.metric.Gauge(
                name='http.server.error_rate',
                value=agg.error_rate,
                attributes={'http.route': agg.req_path},
            ),
        ],
    ),
)
```

导出脚本在插件配置里绑定集群内的 `otel-collector.monitoring.svc.cluster.local:4317` 端点后，即可把短生命周期的内存观测转化为可告警、可回溯的长期 Prometheus 时序指标。导出粒度建议只保留聚合指标和极少量采样慢 Span，切忌直接导出未聚合的原始事件流，否则会把远端监控存储迅速打满。

## 与 Sidecar、SDK 方案的协同与覆盖盲区

把 eBPF 放进整套可观测架构里看，它和 Sidecar 代理、应用内 SDK/Agent 覆盖的是不同层次的观测信号，三者互补多过替代。

### 三种方案的职责切分

| 方案 | 数据采集位置 | 核心优势 | 主要代价与限制 |
| --- | --- | --- | --- |
| Sidecar 代理 | Pod 内 L7 代理（如 Envoy） | 兼顾 mTLS、流量治理与统一出口指标 | 注入需重启 Pod，单 Pod 内存与网络多一跳开销 |
| SDK / Java Agent | 应用进程内部埋点 | 携带业务属性、精确到方法级 Span 与调用树 | 需要代码改动或挂 Agent，多语言维护成本高 |
| eBPF（Pixie） | 节点内核与用户态加密库探针 | 零侵入即时上线，自动生成拓扑与协议事件 | 缺业务语义，受限于支持协议与内存留存时长 |

实际协作中，比较省力的分工是让 Pixie 覆盖全集群默认基线，解决“老服务没埋点、突发超时先看哪一层慢”的问题；核心交易与网关链路依然接入 OpenTelemetry SDK，注入标准 `traceparent` 与业务标签，再用 Pixie 提取请求头里的 Trace ID 和底层数据库事件做交叉印证。

### 内核与协议视角的天然盲区

对 Pixie 的能力预期需要划清红线，免得上线后才发现关键问题查不到。在协议层面，自定义二进制私有协议、静态编译且被剥离符号表的冷门 TLS 库、或者采用非标准端口且不符合内置解析特征的流量，PEM 只能抓到原始字节或连接统计，还原不出业务级请求与 SQL。

在架构与故障维度上，集群外部的托管数据库或第三方 API 只能看到出口连接耗时，看不到对端内部状态。应用进程内部的问题（如 JVM Full GC 停顿、Go 协程死锁、数据库连接池排队耗尽、线程池打满拒绝）在 Socket 边界上只表现为迟迟没有发出下一个字节或响应间隔拉长，无法直接归因到具体代码行。把 Pixie 定位在网络与协议层的快速排障引擎，与持续剖析（Profiling）、应用指标和结构化日志配合使用，才能拼出完整的可观测视图。

## 参考文档

- [Architecture — Pixie Documentation](https://docs.px.dev/reference/architecture/)
- [How Pixie uses eBPF — Pixie Documentation](https://docs.px.dev/about-pixie/pixie-ebpf/)
- [PxL — Pixie Documentation](https://docs.px.dev/reference/pxl/)
- [Easy Observability with Open Standards: Introducing the Pixie Plugin System — CNCF Blog](https://www.cncf.io/blog/2022/07/06/easy-observability-with-open-standards-introducing-the-pixie-plugin-system/)
- [Gathering insights on Kubernetes applications, services, and network traffic with Pixie — AWS Open Source Blog](https://aws.amazon.com/blogs/opensource/gathering-insights-on-kubernetes-applications-services-and-network-traffic-with-pixie/)
