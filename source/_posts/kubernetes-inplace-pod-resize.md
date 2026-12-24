---
title: "Kubernetes 原地扩缩容：In-Place Pod Resize 落地"
date: 2026-12-15 20:20:00
description: "从版本状态和 resize 子资源讲起，梳理重启策略与资源约束、延期和不可行两类状态的处理，以及和 VPA、HPA 的配合、监控与回滚。"
categories:
  - 云原生
tags:
  - Kubernetes
  - 资源管理
  - VPA
cover: /img/covers/kubernetes-inplace-pod-resize.svg
---

很多线上订单服务的 CPU requests 长期写死在 500m，大促流量一来被 CFS 频繁限流，传统做法只能修改 Deployment 模板并触发滚动重建。对承载长连接网关、有状态缓存或大型模型推理的进程而言，容器重建带来的连接抖动和预热代价，往往比调大几个核本身更贵。

Kubernetes 从 1.27 引入 In-Place Pod Resize（KEP-1287），1.33 进入 beta 默认开启，1.35 正式 GA。现在可以直接原地修改运行中 Pod 的 CPU 与内存配额：CPU 调整默认不重启容器，内存是否重启由 `resizePolicy` 控制。把子资源入口、约束边界、异常状态处理以及 VPA/HPA 协同梳理清楚，才能避免在集群里踩出隐蔽的容量和稳定性事故。

<!-- more -->

## 版本状态与 resize 子资源

截至 2026 年 12 月，Kubernetes 1.37 是当前稳定版本，原地调整特性在核心工作负载上已经相当成熟，但入口路径和状态字段与早期 alpha 时期变化很大，实操时要对齐新接口。

### API 入口与字段职责

修改运行中 Pod 的资源必须通过 `pods/resize` 子资源，普通 update 或 patch 会被 API Server 拒绝。`kubectl` 没有独立的 `resize` 子命令，1.32 及以上使用 `--subresource resize` 配合 `patch`、`edit` 或 `apply --server-side`；老版本不支持，`kubectl set resources` 也不能用于运行中 Pod 的原地调整。

可调整范围限定为 CPU 和内存的 `requests` 与 `limits`，覆盖普通容器、sidecar 以及 1.37 转正的非重启型 init 容器；ephemeral 容器不支持。期望值在 `spec.containers[*].resources`，kubelet 已接纳但未写完 cgroup 的值记在 `status.containerStatuses[*].allocatedResources`，实际生效值记在 `status.containerStatuses[*].resources`。

从 1.33 起，旧字段 `status.resize` 已被移除，改为两个 Pod Condition 表达状态：`PodResizePending`（带 `reason: Deferred` 或 `Infeasible`）和 `PodResizeInProgress`（写入出错时带 `reason: Error`）。

### 从期望值到实际值的状态流转

一条原地扩容或缩容请求提交到集群后，会依次经过 API 准入校验、kubelet 节点余量评估与 cgroup 写入几个环节，完整流转路径清晰可追踪：

```text
[Patch pods/resize (Desired)]
             |
             v
    +-------------------+   校验失败(越过 Quota/LimitRange/改 QoS/非 Linux)
    |   API Admission   | --------------------------------------------------> [直接报错拒绝, Spec 不变]
    +-------------------+
             | 通过，写入 spec.containers[*].resources
             v
    +-------------------+   节点永久不满足(static CPU manager/swap+NotRequired)
    |   Kubelet Check   | --------------------------------------------------> [PodResizePending: Infeasible]
    +-------------------+                                                      (不再重试, 需人工改回或重建)
        |             |
        | 节点空闲不足 | 节点空闲充足，更新 allocatedResources
        v             v
[PodResizePending:    +---------------------------+
    Deferred]         |    PodResizeInProgress    | --(写 cgroup 失败/缩内存超现用)--> [reason: Error]
 (排队定时重试)       +---------------------------+
        |                        |
        +---(节点腾出容量)-------+ cgroup 写入完成(按需重启容器)
                                 v
                     [status.containerStatuses[*].resources (Actual)]
```

理顺这张状态图后，排障时就能迅速判断请求卡在准入、节点容量排队还是底层 cgroup 生效环节，不会盲目反复下发 patch。

## resizePolicy 与约束

原地调整并不是把所有容器都做成零中断，不同运行时的内存模型以及 Kubernetes 既有的 QoS 契约，划出了清晰的操作边界。

### CPU 与内存的重启策略选择

容器模板里通过 `resizePolicy` 分别为 CPU 和内存声明调整时是否需要重启容器：

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: order-api
spec:
  containers:
    - name: order-api
      image: registry.example.com/order-api:1.8.2
      resizePolicy:
        - resourceName: cpu
          restartPolicy: NotRequired
        - resourceName: memory
          restartPolicy: RestartContainer
      resources:
        requests: {cpu: "500m", memory: "1Gi"}
        limits:   {cpu: "2",    memory: "2Gi"}
```

CPU 保持默认的 `NotRequired`，kubelet 直接刷新 cgroup 的 CPU shares 与 quota 即可生效，进程无感。内存则要看运行时特征：JVM 的堆上限（`-Xmx` / `MaxRAMPercentage`）、Go 进程的 `GOMEMLIMIT` 以及部分 C++/Python 内存池在进程启动时读取宿主机或 cgroup 限额并固化，运行中只改 cgroup 不会让应用自动收缩或扩开堆空间，对这类服务应显式设置 `RestartContainer`。

同时修改 CPU 和内存时，只要涉及的任一资源策略要求重启，kubelet 就会执行容器重启。当 Pod 的 `spec.restartPolicy` 为 `Never` 时，只允许使用 `NotRequired`。触发 `RestartContainer` 会递增 `restartCount`、重新执行 `startupProbe` 并断开已有长连接，在变更管控上应等同于滚动发布对待，切勿绕开 PDB 批量并发触发。

### QoS 等级与资源调整约束对照

Pod 在创建时确立的 QoS 等级（Guaranteed、Burstable、BestEffort）在生命周期内绝对不可改变，任何会触发 QoS 跳变的 resize 请求都会在 API 准入阶段被拦下：

| Pod QoS 等级 | 允许的原地修改操作 | 被准入拒绝的修改操作 |
| --- | --- | --- |
| Guaranteed | 成对同步修改 CPU 或内存的 `requests` 与 `limits`，保持两者严格相等 | 只改 `requests` 或只改 `limits` 导致两者不等；移除任意已有资源字段 |
| Burstable | 独立修改已有资源的 `requests` 或 `limits` 数值，保持满足 `requests <= limits` | 修改后使所有容器的 CPU 与内存同时满足 `requests == limits`（越界为 Guaranteed）；删除已有资源键 |
| BestEffort | 不可通过 `pods/resize` 调整资源 | 新增任意 CPU 或内存的 `requests` 或 `limits`（越界为 Burstable/Guaranteed） |

除 QoS 约束外，还有几条硬边界需要注意：已经声明的资源字段只能改数值，不能整体删掉键；GPU、RDMA、hugepages 等扩展资源以及 `ephemeral-storage` 均不支持原地调整；Windows 节点在准入阶段即会直接拒绝；受 static CPU manager 或 static memory manager 绑核管理的 Pod 无法原地修改对应资源；启用 swap 的节点上修改内存 `requests` 时，策略必须为 `RestartContainer`，否则 kubelet 会标记为 `Infeasible`。

### 内存限额下调的竞态与降容策略

Kubernetes 1.35 起放开了运行中容器的内存 `limits` 下调，但该操作属于 best-effort。kubelet 在写入新的内存上限前会先检查容器当前的实际工作集内存用量，若当前用量已经高于新限额，kubelet 会跳过写入并把状态停留在 `PodResizeInProgress`（`reason: Error`）。

在用量检查与真正写入 cgroup 的极短窗口内仍存在并发分配竞态：cgroup v2 上一旦新限额瞬间低于实际内存，内核可能直接触发 OOM Kill；cgroup v1 上内核则会拒绝写入新值。因此对内存敏感的服务做缩容时，不要一步从 8 GiB 砍到 2 GiB，应按步长分批下调并观察每一批的 RSS 水位和 GC 行为。

## 发起调整、状态观测与回滚

熟悉命令行下发和状态核验格式，是把原地扩缩容接入自动化运维或手动应急的前提。

### 使用 patch 子资源发起调整

只扩容某个容器的 CPU 时，patch 载荷里只需写出要变更的容器名和目标 CPU 字段，其余内存配置和其他容器都会原样保留：

```shell
POD=order-api-7b9c8d-abcde

# 通过 resize 子资源将 CPU requests 从 500m 原地提升至 1 核
kubectl -n order patch pod "$POD" --subresource resize --patch \
  '{"spec":{"containers":[{"name":"order-api","resources":{"requests":{"cpu":"1"},"limits":{"cpu":"2"}}}]}}'
```

### 读取 spec、allocatedResources 与 condition 输出

发起调整后，用 `jq` 一次抽出期望值、已分配值、实际生效值、重启计数与 `PodResize*` Conditions，能完整核对生效进度：

```shell
kubectl -n order get pod "$POD" -o json | jq '{
  desired:    .spec.containers[0].resources,
  allocated:  .status.containerStatuses[0].allocatedResources,
  actual:     .status.containerStatuses[0].resources,
  restarts:   .status.containerStatuses[0].restartCount,
  conditions: [.status.conditions[] | select(.type | startswith("PodResize"))]
}'
```

在测试集群对运行中的 Pod 连续发起一次 CPU 原地扩容（已生效）和一次超当前节点空闲内存的扩容（进入延期排队），可以看到清晰的字段形态（测试集群示例输出）：

```json
{
  "desired": {
    "limits":   { "cpu": "2", "memory": "6Gi" },
    "requests": { "cpu": "1", "memory": "4Gi" }
  },
  "allocated": {
    "cpu": "1",
    "memory": "1Gi"
  },
  "actual": {
    "limits":   { "cpu": "2", "memory": "2Gi" },
    "requests": { "cpu": "1", "memory": "1Gi" }
  },
  "restarts": 0,
  "conditions": [
    {
      "type": "PodResizePending",
      "status": "True",
      "reason": "Deferred",
      "message": "Node didn't have enough resource: memory, requested: 4294967296, used: 58300825600, capacity: 61440000000"
    }
  ]
}
```

从输出可以一眼核验：`cpu` 已经在 `allocated` 和 `actual` 中同步变成了 `1` 且 `restarts` 保持为 `0`，说明 CPU 扩容已原地生效；而 `memory` 的 `desired` 为 `4Gi`，`allocated` 和 `actual` 仍停留在旧值 `1Gi`，并挂上了 `PodResizePending`（`reason: Deferred`），明确指出节点当前内存余量不足。

### 回滚与准入拒绝的处理

原地调整的回滚动作同样是向 `pods/resize` 子资源打回旧数值，Guaranteed Pod 回滚时同样要将 `requests` 与 `limits` 成对还原。如果请求超出节点总 `allocatable`、命中非 Linux 节点、触发 QoS 变化或越过命名空间的 `LimitRange` / `ResourceQuota`，API Server 会在准入环节直接返回 422/403 报错，`spec` 和 `conditions` 均保持不变，修正数值后重发即可。

需要留意模板漂移问题：手动通过 `pods/resize` 调大的资源只存在当前 Pod 实例上，如果不同步回写到 Deployment 或 StatefulSet 模板，下一次应用发版、镜像更新或节点排空重建时，新 Pod 会退回老配置，造成容量回弹。

## Deferred 与 Infeasible 状态处置

`PodResizePending` 下的两个 `reason` 代表完全不同的运维含义，混在一起处理很容易误判。

### Deferred 排队、计账与调度器抢占

当请求不超过节点 `allocatable` 但超过当前空闲容量时，API Server 接收新 `spec`，kubelet 标记 `PodResizePending`（`reason: Deferred`）并定时重试，同节点有 Pod 退出或缩容时也会立刻唤醒；多个 `Deferred` 请求按 `PriorityClass`、QoS 与等待时长排队。1.37 的 alpha gate `InPlacePodVerticalScalingSchedulerPreemption` 允许调度器在同节点抢占低优 Pod 腾容量，需在控制面与 kubelet 同步开启。

调度器和 `ResourceQuota` 都按 `desired`、`allocated`、`actual` 的最大值计账（`Infeasible` 除外）。`Deferred` 扩容尚未生效但已锁住节点额度和配额，久挂会挤压调度空间。集群自动扩缩容通常由 Pending Pod 触发，不会为 `Deferred` 加节点，节点池需预留缓冲余量。

### Infeasible 不可行条件的定位与止血

`Infeasible` 表示当前节点永远满足不了该调整：static Pod、static CPU/memory manager 管理的 Guaranteed Pod，或启用 swap 的节点改内存 `requests` 却未设 `RestartContainer`。kubelet 不再重试，`spec` 停在期望值、`status` 停在旧值。若期望值来自 VPA 或脚本，先停掉来源再改回旧值或重建 Pod。

## 接入 VPA 与 HPA 的生产实践

### VPA InPlaceOrRecreate 的回退条件

将 VPA 的 `updateMode` 设为 `InPlaceOrRecreate` 后，updater 优先走 `pods/resize`，必要时回退驱逐重建：

```yaml
apiVersion: autoscaling.k8s.io/v1
kind: VerticalPodAutoscaler
metadata:
  name: order-api
  namespace: order
spec:
  targetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: order-api
  updatePolicy:
    updateMode: InPlaceOrRecreate
  resourcePolicy:
    containerPolicies:
      - containerName: order-api
        controlledResources: ["cpu", "memory"]
        controlledValues: RequestsAndLimits
```

VPA 1.6.0 起 `InPlaceOrRecreate` 转稳（1.4 alpha、1.5 beta），`Auto` 已弃用并等同 `Recreate`；1.7 的 `InPlace` 模式仍是 alpha，开启 gate 后只原地改、永不驱逐。出现五类情况会触发回退驱逐：节点放不下或 `Infeasible`、`Deferred` 超 5 分钟、`InProgress` 超 1 小时、变更触碰 QoS，或内存下调需要重启。

VPA updater 一次更新 Pod 内全部受控容器，由 admission controller 在创建阶段注入推荐值，重建后的 Pod 带新值而手动 patch 的不会。对 Guaranteed Pod 用 `RequestsOnly` 会只压低 `requests` 触发 QoS 拒绝并回退驱逐，这类负载应配 `RequestsAndLimits`。`--in-place-skip-disruption-budget` 默认关闭，只在所有容器都是 `NotRequired` 时跳过 PDB；涉及 `RestartContainer` 或回退驱逐时仍检查 PDB 与 `minReplicas`。

### 与 HPA 共存的分工方式

HPA 用 `requests` 做 CPU/内存利用率的分母。原地调高 `requests` 会立刻拉低利用率，触发 HPA 缩副本，形成互相拉扯。常见分法是 HPA 按 QPS 或队列长度扩副本，VPA 只管内存基线或先停在 `Off`。VPA 从采集到执行通常有几分钟延迟，适合修长期配比错配，不能扛秒级尖峰。

### 观测指标、事件与灰度上线核对

1.35 起 kubelet 提供 `kubelet_pod_pending_resizes`、`kubelet_pod_infeasible_resizes_total` 等 ALPHA 指标以及 `ResizeDeferred`、`ResizeInfeasible`、`ResizeError` 事件。针对持续挂起和不可行请求配置告警，能提早暴露节点碎片或策略误配：

```yaml
# Prometheus 告警规则示例：监控 Deferred 持续时长与 Infeasible 增量
groups:
  - name: kubelet-inplace-resize
    rules:
      - alert: PodResizeDeferredTooLong
        expr: sum by (node) (kubelet_pod_pending_resizes{reason="deferred"}) > 0
        for: 10m
        labels:
          severity: warning
        annotations:
          summary: "节点 {{ $labels.node }} 存在持续超 10 分钟的 Deferred 原地扩容"

      - alert: PodResizeInfeasibleDetected
        expr: increase(kubelet_pod_infeasible_resizes_total[15m]) > 0
        labels:
          severity: critical
        annotations:
          summary: "节点 {{ $labels.node }} 在 15 分钟内出现 Infeasible 原地调整"
```

灰度上线前优先选 cgroup v2 节点，确认 kubelet 不低于 1.33（推荐 1.35+）、kubectl 不低于 1.32；先在单节点池试跑，核对 `LimitRange` 与 `ResourceQuota` 的最大值计账影响，并将 GPU、Windows 与 static CPU manager 节点排除在外。

## 参考文档

- [Kubernetes Documentation: Resize CPU and Memory Resources assigned to Containers](https://kubernetes.io/docs/tasks/configure-pod-container/resize-container-resources/)
- [KEP-1287: In-place Update of Pod Resources](https://www.kubernetes.dev/resources/keps/1287/)
- [Kubernetes 1.35: In-Place Pod Resize Graduates to Stable](https://kubernetes.io/blog/2025/12/19/kubernetes-v1-35-in-place-pod-resize-ga/)
- [Vertical Pod Autoscaler: In-Place Updates](https://github.com/kubernetes/autoscaler/blob/master/vertical-pod-autoscaler/docs/features.md)
- [Gardener: Adoption of In-Place Pod Resource Updates in Gardener](https://gardener.cloud/blog/2026/05/05-19-in-place-pod-resource-updates/)
- [Palark: In-place Pod Resizing in Kubernetes](https://palark.com/blog/in-place-pod-resizing-kubernetes/)
