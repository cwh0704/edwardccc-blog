---
title: "Kubernetes 成本优化：Requests、VPA 与 FinOps"
date: 2024-09-11 23:11:00
description: "从成本可见性、资源请求与限制的调度机制，到 VPA、HPA、节点池和闲置资源回收，梳理 Kubernetes 成本治理流程与常见误区及落地边界。"
categories:
  - 云原生
tags:
  - Kubernetes
  - FinOps
cover: /img/covers/kubernetes-cost-optimization-finops.svg
---

不少集群都有这样的现象：整体 CPU 利用率长期在 15% 左右，节点池却因为“可分配资源不足”持续扩容，账单月月上涨。业务并没有突然变忙，问题通常出在大量 Pod 的 requests 随手写高，调度器按 requests 占坑，真正跑起来的用量却很小。Kubernetes 成本优化不只是月底删几台机器，而是一套“看得见、说得清、改得动、守得住”的流程。FinOps 强调的 Inform、Optimize、Operate 三个阶段，落到集群里就是标签、指标、配额和定期复盘。

<!-- more -->

## 先把账算清楚：可见性与分摊

成本无法归属到团队，就不会有人对浪费负责。第一步是统一标签，至少包含团队、应用、环境和成本中心，新增命名空间和 Deployment 时由准入策略强制检查。然后用 Kubecost、OpenCost 这类工具采集节点、存储、网络和闲置成本，按命名空间和标签分摊。

在不引入额外平台的情况下，Prometheus 也能回答最关键的两个问题：资源被预留了多少，实际用了多少。调度器只认 requests，所以 requests 的分布才是“账面占用”：

```promql
# 各命名空间 CPU requests 占集群可分配量的比例（仅示意口径）
sum by (namespace) (kube_pod_container_resource_requests{resource="cpu"})
/ scalar(sum(kube_node_status_allocatable{resource="cpu"}))

# 实际 CPU 用量与 requests 的比值，长期低于 0.3 说明预留偏多
sum by (namespace) (
  rate(container_cpu_usage_seconds_total{container!="POD",container!=""}[5m])
)
/ sum by (namespace) (
  kube_pod_container_resource_requests{resource="cpu"}
)

# 内存 working set 与 requests 的比值
sum by (namespace) (container_memory_working_set_bytes{container!="POD",container!=""})
/ sum by (namespace) (kube_pod_container_resource_requests{resource="memory"})
```

内存要看 working set 而不是累计分配量，`container_memory_working_set_bytes` 更接近容器真实占用。注意 `kube_pod_container_resource_requests` 和 `kube_node_status_allocatable` 来自 kube-state-metrics，标签和单位要按所用版本确认。monitoring 组件自身、DaemonSet 和系统命名空间往往占用不小比例，报表里应该单独列成平台固定成本，不要摊进业务团队，否则没人信这个数。也别只看平均值，按 Pod 看 P95、P99 和最大使用量，才能判断 requests 是不是拍脑袋写的。

## requests 与 limits：调度机制决定成本

很多人把 requests 当成“期望值”随便写，其实它直接参与调度、CPU 相对份额和驱逐：节点上所有 Pod 的 requests 之和不能超过 allocatable；CPU requests 决定 cgroup 的 CPU 权重，在节点争抢时按比例分配；节点内存压力时，kubelet 按 QoS 和资源超出 requests 的程度排序驱逐，BestEffort 最先，其次是超出 requests 的 Burstable Pod，最后才是 Guaranteed 和未超 requests 的 Pod。limits 则决定运行时的边界：CPU 超限会被 CFS 限流，表现为延迟毛刺，即使节点还有空闲核；内存超限则直接 OOMKill。

常见反模式是 CPU requests 写 2 核、limits 也写 2 核，实际只用 0.2 核，节点被占满却跑不满；或者反过来 requests 很低、limits 很高，导致大量 Pod 挤在一台机器上互相争抢。还有一些服务明明没跑满 CPU 却经常毛刺，查 `container_cpu_cfs_throttled_seconds_total` 和 `container_cpu_cfs_throttled_periods_total` 会发现是 limits 设得太紧触发了节流。我的经验是：

- **CPU**：按历史 P95 到 P99 用量设置 requests，留一定突发余量；除非明确要限制邻居干扰，不要给业务 Pod 设过低的 CPU limits，尤其是延迟敏感的在线服务。
- **内存**：内存不可压缩，requests 贴近实际峰值并留 20% 左右缓冲，limits 要高于历史峰值，避免 OOM；Go、Java 这类有运行时内存的服务要关注其自身堆配置和容器 limit 的配合。
- **QoS**：核心服务可以设 requests 等于 limits 获得 Guaranteed 级别，普通服务用 Burstable，压测和批处理才考虑 BestEffort。注意 Guaranteed 要求 Pod 内所有容器都同时设置 CPU 和内存的 requests 与 limits 且相等。

## VPA、HPA 与节点池

requests 长期不准，靠人工调不现实，VPA 的价值在于给出基于历史用量的建议。VPA 的 Recommender 用带时间衰减的直方图统计历史用量，默认目标值大约按 P90 加 15% 安全余量估算，下界取 P50、上界取 P95，内存还会按 24 小时区间的峰值统计并在发生 OOM 时上调推荐值；输出的是 target 和 lowerBound/upperBound，而不是一个固定数字。早期我建议先用 `updateMode: "Off"` 只观察，跑一两周再决定是否自动更新：

```yaml
apiVersion: autoscaling.k8s.io/v1
kind: VerticalPodAutoscaler
metadata:
  name: order-api-vpa
  namespace: order
spec:
  targetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: order-api
  updatePolicy:
    updateMode: "Off" # 先只出建议；确认稳定后再评估 Recreate 或 Initial
```

`updateMode` 除了 `Off`，还有 `Initial`（只在 Pod 创建时写入推荐，不驱逐运行中的 Pod）、`Recreate`/`Auto`（按推荐驱逐重建 Pod，2024 年 `Auto` 基本等价于 `Recreate`）；设置 `minReplicas` 可以避免在副本太少时驱逐。要注意自动模式依赖驱逐重建 Pod，可能引起短暂不可用，单副本服务不要直接开；而且 VPA 和 HPA 最好不要同时基于 CPU/内存指标扩缩，否则两者互相打架。常见组合是 HPA 按 QPS 或自定义指标扩副本，VPA 只用 `resourcePolicy.containerPolicies` 里的 `controlledResources` 控制内存建议，不同时控制 CPU requests。HPA 计算利用率的分母也是 requests，requests 虚高会让 HPA 误以为负载很低，扩容永远不触发；反过来 HPA 默认有 10% 的容忍偏差，缩容还有约 5 分钟的稳定窗口，看板上看到副本数滞后于流量时先别急着改 requests。

节点层面有三个杠杆。第一是**规格与装箱**：小规格节点碎片少，大规格节点单价低，按负载形态混合使用。第二是**节点池分层**：无状态服务放抢占式实例或 Spot 节点池，配合 PDB、优雅退出和对中断事件的处理；有状态服务、数据库和关键控制面放按量或包年包月节点池。第三是**缩容策略**：Cluster Autoscaler 或 Karpenter 根据 pending Pod 扩缩节点，优先级设置不好会出现频繁抖动，可以配置缩容延迟、节点合并或 consolidation 策略。闲置回收还包括清理长期无人访问的测试命名空间、给临时环境加 TTL、用 Descheduler 把碎片 Pod 重新装箱。

## 治理流程与边界

技术手段之外，配额是守住底线的办法。给每个命名空间设 `ResourceQuota` 和 `LimitRange`，默认 requests/limits 有兜底值，防止一个团队把集群吃干；如果配额限制了 requests/limits 而 Pod 没写这些字段，又没有 LimitRange 提供默认值，Pod 会直接被准入拒绝：

```yaml
apiVersion: v1
kind: ResourceQuota
metadata:
  name: order-quota
  namespace: order
spec:
  hard:
    requests.cpu: "8"
    requests.memory: 16Gi
    limits.cpu: "12"
    limits.memory: 24Gi
    pods: "40"
```

配额不是越小越好。常见的误区是把 requests.cpu 配额压到和日常用量一样，结果发布时滚动更新多起一批 Pod 就被拒，只能临时提额度。配额应该覆盖“正常峰值 + 发布余量”的动态流程，而不是把配额当成本控制开关，否则团队会习惯性申请扩容，数据反而失真。

治理节奏上，每周给各团队发成本与利用率看板，按应用展示成本趋势和低效项；对异常增长设告警，比如某命名空间单日成本环比翻倍；优化建议必须挂着负责人和有截止时间的事项，不能只发报告。衡量效果不要只看总账单，还要看单位成本，例如每万请求成本、每活跃用户成本，这样业务增长和浪费能被区分开。成本优化最大的坑是把资源压到影响稳定性，一次因为内存 limits 过窄导致的故障，损失远大于省下的机器钱，所以任何调低 requests 的动作都要配合压测和 SLO 观察，分批滚动，不要一次全改。

## 参考文档

- [Kubernetes — Resource Management for Pods and Containers](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/)
- [Kubernetes — Pod Quality of Service Classes](https://kubernetes.io/docs/concepts/workloads/pods/pod-qos/)
- [Vertical Pod Autoscaler — FAQ](https://github.com/kubernetes/autoscaler/blob/master/vertical-pod-autoscaler/docs/faq.md)
- [FinOps Foundation — FinOps Phases](https://www.finops.org/framework/phases/)
- [Google Cloud Blog — Kubernetes Requests vs Limits](https://cloud.google.com/blog/products/containers-kubernetes/kubernetes-best-practices-resource-requests-and-limits)
