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

线上订单服务的 CPU requests 长期写死在 500m，被 CFS 限流后只能改 Deployment 模板再滚动重建；对长连接网关或推理进程，重建代价往往高于调参本身。Kubernetes 在 1.27 引入 In-Place Pod Resize（KEP-1287），1.33 beta 默认开启，1.35 转正。现在可直接改运行中 Pod 的 CPU 和内存，CPU 改动通常不重启容器，内存是否重启看 `resizePolicy`。

<!-- more -->

## 版本状态与 resize 子资源

截至 2026 年 12 月，1.37 是当前稳定版本。入口是 Pod 的 `resize` 子资源（`pods/resize`），改 `resources` 必须走这里，普通 update 会被拒绝。`kubectl` 没有独立的 `resize` 子命令，1.32 及以上用 `--subresource resize` 配合 `patch`、`edit` 或 `apply --server-side`，更老的 kubectl 不支持，`kubectl set resources` 也已失效。

可改字段只有 CPU 和内存的 `resources`：普通容器、sidecar，以及 1.37 转正的非重启型 init 容器；ephemeral 容器不支持。期望值在 `spec.containers[*].resources`，实际值在 `status.containerStatuses[*].resources`，kubelet 已接纳未写完 cgroup 的记在 `allocatedResources`。1.33 起用 `PodResizePending`（`reason: Deferred` 或 `Infeasible`）和 `PodResizeInProgress`（出错带 `reason: Error`）取代 `status.resize`。

## resizePolicy 与约束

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

CPU 用默认的 `NotRequired`，直接写 cgroup，不重启容器；内存对 JVM、Go、Python 这类运行时设 `RestartContainer`，因为堆上限和 `GOMEMLIMIT` 启动时就已确定，改 cgroup 不会让进程跟着变。同时改两种资源时，只要一项要求重启就会重启。Pod `restartPolicy: Never` 时只允许 `NotRequired`。重启会递增 `restartCount`、重跑 startupProbe 并断开连接，按滚动发布对待，别绕开 PDB。

QoS 等级创建后不变：Guaranteed 的 requests 必须继续等于 limits，要成对改；Burstable 不能让 CPU 和内存的 requests 同时等于 limits；BestEffort 不能新增 requests 或 limits。已有字段不能整体删除，只能改数值。GPU、hugepages 等扩展资源和 ephemeral-storage 不支持；Windows 节点准入即被拒；static CPU/memory manager 管理的 Pod 不能原地调对应资源；启用 swap 的 Pod 改内存 requests 要求 `RestartContainer`，否则 `Infeasible`。

内存限额下调从 1.35 起放开，属于 best-effort：当前用量高于新限额时 kubelet 跳过并保留 `PodResizeInProgress`（`reason: Error`）。cgroup v2 上超限可能 OOM kill，v1 上内核拒绝写入；检查与写入间有竞态，缩内存分几步走。

## 发起调整与回滚

```shell
POD=order-api-7b9c8d-abcde

# 只改 CPU
kubectl -n order patch pod $POD --subresource resize --patch \
  '{"spec":{"containers":[{"name":"order-api","resources":{"requests":{"cpu":"1"},"limits":{"cpu":"2"}}}]}}'

# 看 resize condition
kubectl -n order get pod $POD -o json | jq '.status.conditions[] | select(.type | startswith("PodResize"))'
```

patch 只写要改的 CPU 即可，其余字段会保留；改完对比 `status.containerStatuses[*].resources` 和 `restartCount`，值变了、计数没变就是原地生效，内存重启时计数加一属于预期。

回滚就是向同一子资源打旧值，Guaranteed Pod 要把 requests 和 limits 一起改回。超出节点 allocatable、非 Linux 节点、改变 QoS、越过 LimitRange 或 ResourceQuota 的请求在准入阶段报错，spec 和 condition 不变，改好数值重发即可。手动调整后若不同步模板，下次发布或节点排空会还原。

## Deferred 与 Infeasible

请求不超过 allocatable、但超过当前空闲时，API server 接受 spec，kubelet 标 `PodResizePending`（`reason: Deferred`），之后定时重试，Pod 退出或缩容时也会触发；多个 Deferred 按 PriorityClass、QoS、等待时长排队。1.37 的 alpha gate `InPlacePodVerticalScalingSchedulerPreemption` 允许调度器在同一节点抢占低优先级 Pod 腾容量，需在控制面和 kubelet 同时打开。

调度器和 ResourceQuota 都按 desired、allocated、actual 的最大值计账（`Infeasible` 除外），Deferred 的扩容还没生效，账面上已占住节点容量和配额，挂久了压缩调度空间。它不算错误，但要盯持续时间；集群自动扩缩容一般由 Pending Pod 触发，不会为 Deferred 的 resize 加节点，节点池要留余量。

`Infeasible` 表示当前节点永远满足不了：static Pod、static CPU/memory manager 管理的 Guaranteed Pod、启用 swap 的 Pod 改内存 requests 等。kubelet 不再重试，spec 停在期望值、status 停在旧值，只能修正请求或重建 Pod；若期望值来自 VPA 或脚本，先停掉来源再改回。

## 接入 VPA 与 HPA

```yaml
apiVersion: autoscaling.k8s.io/v1
kind: VerticalPodAutoscaler
metadata: {name: order-api, namespace: order}
spec:
  targetRef: {apiVersion: apps/v1, kind: Deployment, name: order-api}
  updatePolicy:
    updateMode: InPlaceOrRecreate
  resourcePolicy:
    containerPolicies:
      - containerName: order-api
        controlledResources: ["cpu", "memory"]
        controlledValues: RequestsAndLimits
```

VPA 1.6.0 起 `InPlaceOrRecreate` 转稳（1.4 alpha、1.5 beta），`Auto` 已弃用、等同 `Recreate`。它先走 `/resize`，节点放不下或不可行、Deferred 超 5 分钟、InProgress 超 1 小时、改变 QoS、内存下调需重启时回退驱逐；updater 一次更新 Pod 内全部容器。VPA 在 Pod 创建时由 admission controller 写入推荐，重建的 Pod 会带新值，手动 patch 的不会。1.7 的 `InPlace` 模式仍是 alpha，打开 gate 后只原地改、永不驱逐。

`RequestsOnly` 只动 requests，套在 Guaranteed Pod 上会压低 requests 却留下 limits，QoS 变更被拒后 VPA 回退驱逐，这类 Pod 用 `RequestsAndLimits`。`--in-place-skip-disruption-budget` 默认关闭，只在所有容器都是 `NotRequired` 时跳过 PDB 检查，有 `RestartContainer` 或可能回退驱逐时仍检查 PDB 和 `minReplicas`。

HPA 用 requests 作 CPU/内存利用率的分母，原地改 requests 会立刻改变利用率；与 VPA 盯同一指标会互相拉扯，requests 调高后利用率下降，HPA 缩副本。常见分法是 HPA 按 QPS 扩副本，VPA 管内存基线，或先停在 `Off`。VPA 从采集到执行通常要几分钟。1.35 起 kubelet 有 `kubelet_pod_pending_resizes`、`kubelet_pod_infeasible_resizes_total` 等 ALPHA 指标和 `ResizeDeferred`、`ResizeInfeasible`、`ResizeError` 事件。上线前优先选 cgroup v2 节点，确认 kubelet 不低于 1.33、kubectl 不低于 1.32，单节点池试跑并核对 LimitRange 与配额；GPU、Windows 和 static CPU manager 节点排除。

## 参考文档

- [Kubernetes Documentation: Resize CPU and Memory Resources assigned to Containers](https://kubernetes.io/docs/tasks/configure-pod-container/resize-container-resources/)
- [KEP-1287: In-place Update of Pod Resources](https://www.kubernetes.dev/resources/keps/1287/)
- [Kubernetes 1.35: In-Place Pod Resize Graduates to Stable](https://kubernetes.io/blog/2025/12/19/kubernetes-v1-35-in-place-pod-resize-ga/)
- [Vertical Pod Autoscaler: In-Place Updates](https://github.com/kubernetes/autoscaler/blob/master/vertical-pod-autoscaler/docs/features.md)
- [Gardener: Adoption of In-Place Pod Resource Updates in Gardener](https://gardener.cloud/blog/2026/05/05-19-in-place-pod-resource-updates/)
- [Palark: In-place Pod Resizing in Kubernetes](https://palark.com/blog/in-place-pod-resizing-kubernetes/)
