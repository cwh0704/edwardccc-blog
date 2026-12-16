---
title: "eBPF 可观测性：用 Pixie 做无侵入追踪"
date: 2025-08-06 22:18:00
description: "介绍 Pixie 基于 eBPF 的无侵入采集原理、PxL 查询和自动服务依赖图，对比它与 Sidecar、SDK Agent 方案的差异，并总结内核兼容与性能开销等落地边界。"
categories:
  - 云原生
tags:
  - eBPF
  - 可观测性
cover: /img/covers/ebpf-observability-pixie.svg
---

一次跨服务的偶发超时排查让我很头疼：调用链上有三个旧服务根本没有接入链路追踪，代码是几年前写的，推广 OpenTelemetry SDK 需要逐个改代码、重新发版，短期不现实；给所有 Pod 注入 Sidecar 又担心重启和资源开销。后来在测试集群用 Pixie 跑了一周，发现它对这类“没埋点、又急着定位问题”的场景确实省事。

<!-- more -->

## Pixie 的无侵入采集是怎么做的

Pixie 以 DaemonSet 形式在每个 Kubernetes 节点上运行 PEM（Pixie Edge Module），通过 eBPF 程序挂载到内核和用户态函数上采集数据，集群里再由 Vizier 负责查询执行，运维侧通过 CLI 或 Live UI 访问。它主要抓三类位置：一是 socket 相关的系统调用，用来看到连接的建立、读写和收发字节；二是 TLS 库的加解密函数，比如 OpenSSL、BoringSSL 和 Go 自带的 crypto/tls，通过 uprobes 在明文进出加密库的边界抓取内容，这样即使流量是 HTTPS 也能解析；三是若干内核 tracepoint，补充调度和网络信息。

抓到字节流之后，PEM 里的协议解析器会还原成 HTTP/1.1、HTTP/2 与 gRPC、MySQL、PostgreSQL、Redis、Kafka、DNS 等协议事件，写进节点本地的列式存储。因为所有服务之间的调用都是通过 socket 发生的，Pixie 不需要任何应用埋点就能自动拼出服务依赖图，看到每条边的吞吐、延迟和错误率。数据默认只保留较短时间并自动过期，所以它更像“随时可查的现场记录”，而不是长期归档系统。

它对环境有硬性要求：节点内核要支持 eBPF 并且通常需要 BTF 信息，太老的发行版内核或者受限的托管集群可能装不上 PEM。部署前我一般先确认节点内核版本和内核头文件，再检查 DaemonSet 所需的权限能否被集群策略接受。

## 用 PxL 查慢请求和错误

Pixie 的查询语言 PxL 是 Python 风格的数据帧操作，直接在集群内对事件表做过滤、聚合和分组。下面这段查最近 15 分钟各服务 5xx 或超过 500 毫秒的请求分布：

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

在 Live UI 里也能用 SQL 风格查询同一批表，适合习惯写 SQL 的同事，不过不同版本的支持程度略有差异，以实际部署版本为准。排查时我会先看自动生成的服务依赖图定位可疑边，再用 PxL 按服务和接口下钻，结合数据库事件表看慢 SQL、连接数和 DNS 解析延迟。它的优势是数据已经在节点内存里，打开页面就能查，不需要提前决定采样哪些接口。

## 与 Sidecar、SDK Agent 的取舍

三种常见方案解决的不是同一个层面的问题：

| 方案 | 数据来源 | 优点 | 主要代价与局限 |
| --- | --- | --- | --- |
| Sidecar 代理 | Pod 内 Envoy 等 L7 代理 | 支持 mTLS、流量治理，协议标准 | 注入需重启，每 Pod 有资源开销和额外一跳 |
| SDK / Java Agent | 应用进程内埋点 | 有业务上下文、精确方法级 Span | 需要改代码或挂 Agent，多语言维护成本高 |
| eBPF（Pixie） | 内核与用户态探针 | 零改造，自动依赖图和协议事件 | 缺少业务语义，协议和 TLS 库覆盖有限，数据留存短 |

我自己的用法是把 Pixie 当作常驻的“第一响应人”：服务没埋点时它能立刻给出网络层的延迟和错误分布；需要确认根因落在哪个方法、哪条业务链路，再把核心服务补上 OpenTelemetry 埋点，通过统一的 trace ID 关联。Pixie 能识别请求里已有的 trace 头并关联外部链路，但它不会凭空产生进程内上下文。

## 落地时必须注意的边界

第一是性能与开销。eBPF 程序在每个节点上处理的是网络事件，流量大的节点上 PEM 的 CPU 和内存会明显上升。上线前要在压测环境观察 PEM 资源占用，并确认高吞吐下内核事件队列没有大量丢包；必要时缩小采集的表范围或协议集合，而不是默认全开。

第二是敏感数据。Pixie 能解析明文请求甚至 SQL 文本，里面可能带 Token、手机号、用户数据。生产上要明确谁能访问哪些命名空间、保留多久，并关闭不需要的 payload 字段；合规要求严格的业务，宁可只保留状态码和耗时，也不要把请求体长期留在内存里。

第三是覆盖盲区。自定义加密协议、静态链接的特殊 TLS 实现、集群外的调用、非 Kubernetes 工作负载都可能采不到；应用层的问题如线程池打满、GC 停顿、锁竞争，eBPF 的网络视角也看不出来。把它接入已有的 Prometheus 告警和长期存储时，最好只把聚合后的指标或少量关键事件导出，不要指望它替代完整的 APM 和日志体系。
