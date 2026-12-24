---
title: "GPU 调度入门：Kubernetes 中的 GPU Operator"
date: 2025-05-15 22:50:00
description: "梳理设备插件、显卡算子、多实例切分与时间片共享的工作机制，结合示例给出集群中显卡资源申请、监控与常见调度问题。"
categories:
  - 云原生
tags:
  - GPU
  - Kubernetes
cover: /img/covers/gpu-scheduling-kubernetes-operator.svg
---

在 Kubernetes 集群里跑 GPU Pod 时，一个常见的困惑是：节点上 `nvidia-smi` 能看到两张卡，Pod 写了 `nvidia.com/gpu: 1` 之后却一直 Pending，事件里写着 `Insufficient nvidia.com/gpu`。节点有显卡和调度器“知道有显卡”是两回事，中间还隔着驱动、容器运行时和 Device Plugin。把这一套理顺之后，GPU 调度本身并不复杂，但共享和隔离的问题不少。

<!-- more -->

## Device Plugin 如何把 GPU 暴露给调度器

Kubernetes 本身不认识 GPU，它通过 Device Plugin 机制对接厂商设备。流程大致是：kubelet 启动时监听本机的插件注册目录（默认 `/var/lib/kubelet/device-plugins`），NVIDIA 的 device plugin 以 DaemonSet 形式运行在每张 GPU 节点上，向 kubelet 注册并上报可分配设备列表；kubelet 把 `nvidia.com/gpu` 的数量写进 Node 的 allocatable 和 capacity；调度器随后把它当成扩展资源（extended resource）参与调度。Pod 被调度到节点后，kubelet 调用插件的 Allocate 接口拿到设备 ID，并通过环境变量或 CDI 注入容器。

扩展资源有几条硬约束：数量只能是整数，不支持 `0.5` 这种分数请求；如果同时写 `requests` 和 `limits`，两者必须相等，不能超卖；可以只写 `limits`，此时 Kubernetes 会把 `limits` 当作 `requests`；反过来只写 `requests` 而不写 `limits` 会被 APIServer 拒绝。资源只在调度时扣减，和 GPU 实际是否在算没有关系，一个 Pod 只声明不干活也会一直占着配额。理解这一点，就能解释为什么 `nvidia-smi` 显示空闲，调度器却认为没卡可用：要去看节点 status 里的 allocatable 和已分配情况，而不是只看显卡本身。

手工装齐驱动、容器运行时和插件的组合比较繁琐，所以生产环境通常用 NVIDIA GPU Operator 统一管理。它用一条 ClusterPolicy 编排多个组件：节点特征发现（NFD，给节点打上 GPU 型号、显存等标签）、驱动容器（宿主机已装驱动时也可关闭）、NVIDIA Container Toolkit、device plugin、DCGM exporter、MIG Manager 和验证组件。排障时先看 operator 命名空间下各 Pod 的状态，再对照节点标签和驱动版本，比在网上搜零散脚本高效得多。

## MIG 与时间片共享

一张卡整卡分配给一个 Pod 很浪费，尤其是小模型推理或离线任务。集群里常见的共享方式有两种，性质完全不同。

MIG（Multi-Instance GPU）是硬件级切分，在 A100、H100 这类支持的卡上，把计算单元和显存切成互相隔离的实例，例如一张 80GB 的 A100 可以切成 7 个 `1g.10gb` 实例。每个实例有独立显存和故障域，适合多租户推理。使用上需要由 MIG Manager 按节点配置对应的 profile，device plugin 根据策略把资源暴露成 `nvidia.com/mig-1g.10gb` 这样的名字，Pod 按名字申请即可。切换 MIG 配置通常要排空节点上的工作负载，不能当成随时可做的热操作。

时间片共享则是 device plugin 层面的逻辑切分。配置 replicas 为 4 后，调度器会在节点上看到 4 个虚拟的 `nvidia.com/gpu`，多个 Pod 轮流使用 GPU 时间片。它只共享计算时间，不隔离显存：一个 Pod 显存占满，其他 Pod 的 CUDA 分配就会失败；延迟也会互相干扰。它适合开发测试、轻量批处理，不适合大模型在线推理。在 GPU Operator 里通过一段共享配置开启：

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: gpu-sharing-config
  namespace: gpu-operator
data:
  default: |-
    version: v1
    flags:
      migStrategy: none
    sharing:
      timeSlicing:
        renameByDefault: false
        failRequestsGreaterThanOne: false
        resources:
        - name: nvidia.com/gpu
          replicas: 4
```

这份 ConfigMap 要在 ClusterPolicy 的 `spec.devicePlugin.config` 里引用配置名和默认项（例如 `name: gpu-sharing-config`、`default: default`），再给目标节点打上 `nvidia.com/device-plugin.config=default` 标签。Operator 不会自动监听 ConfigMap 变化，修改配置后需要重启 device-plugin Pod 才会按新数量上报资源。开启时间片后，节点原有的 `nvidia.com/gpu.product` 标签默认会加上 `-SHARED` 后缀，可以据此做节点选择；如果设置 `renameByDefault: true`，资源名本身会变成 `nvidia.com/gpu.shared`。MPS 是另一种共享方式，能提供更细的并发上下文隔离，但对客户端和容器配置有要求，线上使用前要确认框架兼容性。

## 申请、亲和性与监控

在 Pod 里申请 GPU 的写法很直接，但通常还需要配合节点选择、污点容忍和拓扑考虑。GPU 节点最好打上污点，避免普通 CPU 工作负载占满节点内存；多卡张量并行任务要确保同一个 Pod 拿到同一节点、甚至同一个 NVLink 拓扑域内的多张卡，否则性能可能差很多。一个最小示例：

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: gpu-inference-demo
spec:
  restartPolicy: Never
  nodeSelector:
    nvidia.com/gpu.product: NVIDIA-A100-SXM4-80GB
  tolerations:
  - key: nvidia.com/gpu
    operator: Exists
    effect: NoSchedule
  containers:
  - name: server
    image: example.com/inference:1.0
    resources:
      requests:
        nvidia.com/gpu: 1
      limits:
        nvidia.com/gpu: 1
    command: ["nvidia-smi", "-L"]
```

监控不能只看 Pod 是否 Running。GPU Operator 部署的 DCGM exporter 能把 GPU 利用率、显存使用、温度、功耗和 XID 错误等指标暴露给 Prometheus。几个常用指标包括 `DCGM_FI_DEV_GPU_UTIL`（利用率）、`DCGM_FI_DEV_FB_USED`（已用显存）、`DCGM_FI_DEV_POWER_USAGE` 和 `DCGM_FI_DEV_XID_ERRORS`。dcgm-exporter 会通过 kubelet 的 pod-resources 接口把 GPU 设备 ID 映射到 Pod，指标里带 `pod`、`namespace` 等标签，但有两个限制：一是自定义 Pod 标签和 UID 默认不开，需要显式开启并配置白名单以控制 Prometheus 基数；二是启用时间片共享后，设备 ID 映射会失效，指标可能只剩 GPU 维度，想归因到具体 Pod 得靠额外的映射方案。对推理平台来说，除了 GPU 指标，还应记录排队时间和请求延迟，因为“卡被占着”和“卡在有效干活”是两回事。

## 部署与排障核对项

- 驱动与运行时版本不匹配。GPU Operator 的驱动容器、Container Toolkit、主机内核和 CUDA 镜像版本需要兼容，否则常见表现是 device plugin CrashLoop、Pod 里 `nvidia-smi` 报错或 CUDA 初始化失败。
- 资源写法不对。只给 `requests` 不给 `limits`，或者写了小数 GPU，APIServer 直接拒绝；要跑多实例就用 MIG 或时间片。
- 节点标签和污点缺失，导致普通工作负载误调度到 GPU 节点或任务落到不对的卡型。
- 时间片共享下把显存需求大的服务混部，结果互相 OOM，必须限制显存或干脆用 MIG。
- 多机推理缺少 gang scheduling：分布式推理的多个 Pod 必须同时启动，如果有 Pod 一直 Pending，已经占用的 GPU 会白白浪费，这时需要引入支持队列和成组调度的组件（例如 Volcano 或 Kueue），或者至少用节点亲和加预留来控制。

还要分清 GPU 资源的“分配率”和“利用率”。前者来自调度器，后者来自 DCGM，两者不一致往往意味着资源申请粒度过粗，或者任务本身没有真正跑满。

## 参考文档

- [Kubernetes Docs — Device Plugins](https://kubernetes.io/docs/concepts/extend-kubernetes/compute-storage-net/device-plugins/)
- [Kubernetes Docs — Schedule GPUs](https://kubernetes.io/docs/tasks/manage-gpus/scheduling-gpus/)
- [NVIDIA GPU Operator — Time-Slicing GPUs in Kubernetes](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/gpu-sharing.html)
- [NVIDIA GPU Operator — GPU Operator with MIG](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/gpu-operator-mig.html)
- [NVIDIA DCGM Exporter Documentation](https://docs.nvidia.com/datacenter/cloud-native/gpu-telemetry/latest/dcgm-exporter.html)
