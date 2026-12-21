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

排查跨服务超时最怕遇到没接入链路追踪的旧服务：推广 OpenTelemetry SDK 需要逐个改代码、重新发版，短期不现实；给所有 Pod 注入 Sidecar 又涉及重启和资源开销。Pixie 这类基于 eBPF 的可观测性工具对“没埋点、又急着定位问题”的场景比较省事，但它也有明确的边界。

<!-- more -->

## Pixie 的采集架构

Pixie 的数据面叫 Vizier，部署在每个 Kubernetes 集群里，由几个组件组成：PEM（Pixie Edge Module）以 DaemonSet 形式运行在每个节点上，负责采集和节点本地的短期存储；Kelvin 汇聚各节点的部分结果，处理需要跨节点完成的聚合和 join；Query Broker 负责编译 PxL 脚本并分发到 PEM 执行；Metadata 服务保存 Pod、Service、Namespace 等上下文；Cloud 或自托管控制面提供 Live UI、API 和脚本管理。

采集主要靠 eBPF 探针。PEM 会在网络相关的系统调用（如 `send`、`recv`、`connect`）上挂 kprobes，拿到连接建立、收发字节等信息；对于 TLS，则在 OpenSSL、BoringSSL、Go 的 `crypto/tls` 等加密库的加解密函数入口挂 uprobes，在明文进出加密库的边界抓取内容，这样即使流量是 HTTPS 也能解析。再加上若干内核 tracepoint 补充调度和网络信息。抓到字节流后，PEM 里的协议解析器会还原成 HTTP/1.1、HTTP/2、gRPC、DNS、MySQL、PostgreSQL、Redis、Kafka 等协议事件，写入节点本地的内存数据表。

数据存在 PEM 的内存表里，每张表有容量上限，写满后淘汰最旧的数据，所以保留时长取决于流量大小，通常是几小时，上限大约一天；PEM 默认内存限制是 2 GiB，其中大约六成留给数据存储。PEM 还会附带进程和资源指标、JVM 指标、采样 CPU profile 等。因为所有服务调用都经过 socket，Pixie 不需要应用埋点就能拼出服务依赖图，看到每条边的吞吐、延迟和错误率。它抓的是 Span 级别的协议事件，不采集日志和事件流，也不会修改请求去补 trace ID；要还原完整分布式调用链，仍需要应用侧或代理侧埋点。

环境要求也比较硬：Kubernetes 1.21 以上，Linux 节点内核 4.14 以上，需要 privileged 的 PEM Pod 来挂载 BPF 程序，官方建议安装内核头文件；EKS Fargate、GKE Autopilot 这类不支持 eBPF 的托管环境装不上，每个节点还要预留至少 1 GiB 内存。部署前先确认节点内核版本、权限策略和资源余量。

## 用 PxL 查慢请求和错误

Pixie 的查询语言 PxL 是 Python 风格的数据帧 API，所有界面（Live UI、CLI、API）执行的都是 PxL 脚本，Live UI 只负责可视化。这段 PxL 查最近 15 分钟各服务 5xx 或超过 500 毫秒的请求分布：

```python
import px

df = px.DataFrame(table='http_events', start_time='-15m')
df.service = df.ctx['service']
df.latency_ms = df.http_resp_latency_ns / 1e6

# 只保留错误或慢请求
df = df[(df.http_resp_status >= 500) | (df.latency_ms > 500)]

out = df.groupby(['service', 'http_req_path']).agg(
    errors=('http_resp_status', px.count),
    avg_latency_ms=('latency_ms', px.mean),
    max_latency_ms=('latency_ms', px.max),
)
px.display(out.head(20))
```

`px.DataFrame` 从节点内存里的表读取数据，`df.ctx` 用于关联 Kubernetes 元数据，计算会被尽量下推到 PEM 并行执行。Live UI 里内置了不少现成脚本，比如 HTTP 请求统计、数据库查询统计、DNS 分析，还有 `px/http_trace_id` 这类脚本可以从指定的请求头里取出 trace ID 并过滤请求。排查时一般先看自动生成的服务依赖图定位可疑边，再用 PxL 按服务和接口下钻，结合数据库事件表看慢 SQL、连接数和 DNS 解析延迟。它的优势是数据已经存在节点内存里，打开页面就能查，不需要提前决定采样哪些接口；需要长期保留时，可以定时把聚合结果或少量事件以 OpenTelemetry 格式导出到外部存储。

## 与 Sidecar、SDK Agent 的取舍

三种常见方案解决的不是同一个层面的问题：

| 方案 | 数据来源 | 优点 | 主要代价与局限 |
| --- | --- | --- | --- |
| Sidecar 代理 | Pod 内 Envoy 等 L7 代理 | 支持 mTLS、流量治理，协议标准 | 注入需重启，每 Pod 有资源开销和额外一跳 |
| SDK / Java Agent | 应用进程内埋点 | 有业务上下文、精确方法级 Span | 需要改代码或挂 Agent，多语言维护成本高 |
| eBPF（Pixie） | 内核与用户态探针 | 零改造，自动依赖图和协议事件 | 缺少业务语义，协议和 TLS 库覆盖有限，数据留存短 |

比较合理的做法是让 Pixie 先兜住网络层的日常排查：服务没埋点时它能立刻给出延迟和错误分布；需要确认根因落在哪个方法、哪条业务链路，再给核心服务补上 OpenTelemetry 埋点，通过 trace ID 关联。Pixie 可以从已有请求头里把 trace ID 取出来，但不会凭空产生进程内上下文，也不会自动把跨服务 Span 拼成完整调用链。Sidecar 和 SDK 适合长期聚合、携带业务属性、控制采样策略并与告警体系整合，这几样恰好是 eBPF 网络视角的弱项。

## 开销、敏感数据与覆盖盲区

性能与开销要最先评估。eBPF 程序在每个节点上处理网络事件，流量大的节点上 PEM 的 CPU 和内存会明显上升，默认每节点 2 GiB 的限制下内存表满后会开始淘汰旧数据。上线前要在压测环境观察 PEM 资源占用，确认高吞吐下没有严重丢事件；可以通过调整 PEM 内存、限制采集的命名空间和协议集合、关闭不需要的 payload 字段来控制开销，而不是默认全开。DaemonSet 的滚动更新和节点维护也要考虑进去。

敏感数据是另一个要提前处理的点。Pixie 能解析明文请求甚至 SQL 文本，里面可能带 Token、手机号、用户数据。生产上要明确谁能访问哪些命名空间和集群、保留多久，并关闭不需要的 payload 字段；合规要求严格的业务，宁可只保留状态码和耗时，也不要把请求体长期留在内存里。数据虽然主要在集群内处理，但通过 Cloud 的 UI 访问时流量也会经过加密反向代理，自托管部署和网络隔离方案要提前确认。

覆盖盲区同样要提前确认。自定义加密协议、静态链接的特殊 TLS 实现、集群外无法解析到 Pod 的调用、非 Kubernetes 工作负载都可能采不到；应用层的问题如线程池打满、GC 停顿、锁竞争，eBPF 的网络视角也看不出来。把它接入已有的 Prometheus 告警和长期存储时，最好只把聚合后的指标或少量关键事件导出，不要指望它替代完整的 APM 和日志体系。选型时先列出自己要回答的问题：如果主要是“哪个服务、哪个接口、哪条 SQL 变慢或报错”，Pixie 的投入产出比很高；如果要求业务级归因、长期留存和严格审计，还是得从埋点和日志链路补齐。

## 参考文档

- [Architecture — Pixie Documentation](https://docs.px.dev/reference/architecture/)
- [How Pixie uses eBPF — Pixie Documentation](https://docs.px.dev/about-pixie/pixie-ebpf/)
- [PxL — Pixie Documentation](https://docs.px.dev/reference/pxl/)
- [Easy Observability with Open Standards: Introducing the Pixie Plugin System — CNCF Blog](https://www.cncf.io/blog/2022/07/06/easy-observability-with-open-standards-introducing-the-pixie-plugin-system/)
- [Gathering insights on Kubernetes applications, services, and network traffic with Pixie — AWS Open Source Blog](https://aws.amazon.com/blogs/opensource/gathering-insights-on-kubernetes-applications-services-and-network-traffic-with-pixie/)
