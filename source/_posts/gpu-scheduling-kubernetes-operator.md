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

节点上能看到显卡，申请 `nvidia.com/gpu: 1` 的 Pod 却可能一直 Pending。驱动发现设备、kubelet 登记设备和调度器分配资源是不同环节。显卡空闲也不能证明调度账本有余量，GPU Operator 的作用是维护这条组件链路，不能替任务消除资源竞争。

<!-- more -->

## Device Plugin 如何登记 GPU

kubelet 通过 Device Plugin 接口接收设备注册和健康状态，再把可分配数量写入 Node 的扩展资源。调度器按资源请求挑选节点；Pod 落地后，kubelet 调用插件的 Allocate 接口获取设备分配信息，由运行时完成容器可见设备配置。

扩展资源以整数计数，不能申请半张卡。只写 `limits` 时资源请求按该值处理，同时声明 `requests` 与 `limits` 时应相等。调度扣减依据 Pod 声明，不随 kernel 是否运行自动归还；一个不工作的进程也可能占据整卡配额。

### 从注册到运行分段排障

Pending 阶段检查 Node 的 capacity、allocatable、已分配请求、标签和污点。资源数量为零时查插件注册与设备健康；数量存在但已被申请时查工作负载。Pod 已落到节点但启动失败，再查 Allocate、驱动和容器运行时，不能把所有错误都归到调度器。

设备被标为不健康后，可分配数量可能减少，但已有任务不会因此自动恢复到别的设备。排障记录需要同时保留插件健康事件和工作负载启动时间，区分新申请受阻与运行中设备故障。自动恢复应由任务重建策略承担，不能仅等待资源数字回升。

驱动可见性与容器可见性也要分开验证。主机能枚举 GPU，容器缺少设备或运行时注入仍会失败；容器能运行设备查询，也不能证明业务所需的计算库兼容。每层验证使用独立结果，减少用一个健康检查代替整条执行链的误判。

GPU Operator 通过 ClusterPolicy 编排驱动、Container Toolkit、device plugin、GPU 特征发现、DCGM exporter、MIG Manager 和验证组件。宿主机预装驱动时应明确由哪一方维护，避免两套安装流程相互覆盖。Operator 就绪不等于每种 CUDA 工作负载都兼容。

安装组合需要固定 Operator、驱动、内核和容器运行时版本。升级先选隔离节点验证设备枚举、容器内可见性和真实任务启动，再扩大范围。验证失败时保留旧节点池承接任务，单纯回退控制器镜像未必能恢复已经替换的宿主机驱动。

## MIG 与时间片共享的资源语义

MIG 在支持的卡型上创建硬件实例，切分计算与显存资源。profile 对应固定容量，`mixed` 策略可以暴露不同名称的 MIG 资源，Pod 按对应资源申请。device plugin 负责呈现资源，MIG Manager 负责改变实例布局，两者职责不能混淆。

时间片共享把设备扩展成多个可调度副本。两张物理卡、每卡四个副本会登记八个共享资源，但物理显存和算力没有增加。副本之间没有显存与故障隔离，申请两个共享副本也不保证得到双倍算力，因此应让资源名称体现共享属性。

| 方式 | 调度账本 | 显存边界 | 变更代价 |
| --- | --- | --- | --- |
| 整卡独占 | 按物理设备计数 | 独占分配的设备 | 重建或迁移 Pod |
| MIG | 按指定 profile 实例计数 | 硬件实例隔离 | 排空、重配，部分环境需重启 |
| 时间片 | 按逻辑副本计数 | 同卡共享，没有硬隔离 | 更新配置并确认插件重新登记 |

以 GPU Operator 25.3.0 的配置方式为例，ConfigMap 放在 Operator 命名空间，随后由 ClusterPolicy 引用对应名称与配置项。代码只定义共享策略，不会单独完成 Operator 安装或激活。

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
        renameByDefault: true
        failRequestsGreaterThanOne: true
        resources:
          - name: nvidia.com/gpu
            replicas: 4
```

启用后工作负载申请 `nvidia.com/gpu.shared`。引用位置是 ClusterPolicy 的 `spec.devicePlugin.config`，配置名和默认项需要一致。此版本 Operator 不监控共享 ConfigMap 的内容变化，修改后要重启 device-plugin Pod 并核对重新登记的资源，不能只检查 ConfigMap 已保存。

MIG 布局变更要求停止目标 GPU 上的用户任务，部分环境还需重启节点。先保存旧 profile、停止接收新任务并确认检查点，再改变布局。回退同样需要排空重配，不能把还原一个标签理解成在线无损恢复。

共享资源改名后，旧工作负载仍按原来的资源名称声明需求。配置迁移要同时检查待调度和已经运行的 Pod，不能期待修改 ConfigMap 自动修改它们的清单。先将新请求路由到已验证节点池，保留旧池处理在途任务，再逐步统一资源名称。

共享副本只提供调度许可，无法对每个进程实施独立显存预算。服务层需要限制上下文、并发与输出长度，并在不足时排队或拒绝；不受信任的进程即使只申请一个副本，也可能耗尽同卡显存。这种负载不适合靠逻辑配额混部。

## 申请、亲和性与监控

GPU 请求还受 CPU、内存、节点选择和污点约束。普通工作负载应避免挤占 GPU 节点内存；选择卡型时核对实际标签，共享资源与独占资源使用不同节点池。扩展资源数量足够，只代表一个调度条件满足。

多卡任务还要核对同节点互联拓扑。跨节点任务需要共同启动时，部分 Pod 已占卡、其余 Pod Pending 会造成等待浪费；成组调度与队列准入需要单独设计，普通节点亲和不能承诺多 Pod 同时获配。

分配率来自资源账本，GPU 活跃度和显存占用来自设备遥测。DCGM exporter 可提供设备利用率、显存、功耗和错误信号；共享时间片时不能可靠地把设备指标归因到各容器。按设备记账，再结合服务排队、请求结果与延迟解释负载。

监控维度不应携带输入文本或租户秘密。日志记录节点、设备、分配阶段和错误分类即可，设备标识的可见范围也需控制。GPU 错误、容器 OOM 与业务超时分别报警，避免某个共享租户的错误让整节点服务重复重启。

## 无 GPU 的调度账本实验

将代码保存为 `gpu_ledger.py`，执行 `python3 -I gpu_ledger.py`。夹具只使用合成容量，模拟准入检查顺序，不访问 Kubernetes，也不测 CUDA。特意加入设备空闲但请求已占满、共享请求过大和 CPU 不足三条路径。

```python
def admit(node, request):
    if request["cpu"] > node["cpu_free"]:
        return "Pending:cpu"
    if node["shared"] and request["gpu"] > 1:
        return "Rejected:shared_request_gt_one"
    advertised = node["physical"] * node["replicas"]
    if request["gpu"] > advertised - node["allocated"]:
        return "Pending:gpu_capacity"
    return "Admitted"

exclusive = {"physical": 2, "replicas": 1, "allocated": 2,
             "shared": False, "cpu_free": 8, "gpu_util": 0}
shared = {"physical": 2, "replicas": 4, "allocated": 7,
          "shared": True, "cpu_free": 8, "gpu_util": 0}
cpu_full = dict(shared, cpu_free=0)
cases = [
    ("idle_but_reserved", exclusive, {"gpu": 1, "cpu": 1}),
    ("shared_single", shared, {"gpu": 1, "cpu": 1}),
    ("shared_double", shared, {"gpu": 2, "cpu": 1}),
    ("cpu_full", cpu_full, {"gpu": 1, "cpu": 1}),
]
expected = ["Pending:gpu_capacity", "Admitted",
            "Rejected:shared_request_gt_one", "Pending:cpu"]
for (name, node, request), result in zip(cases, expected):
    actual = admit(node, request)
    assert actual == result
    print(name + "=" + actual)
print("physical=2 advertised_shared=" + str(shared["physical"] * shared["replicas"]))
```

本地合成夹具实测输出，状态字符串由实验自定义，不是 Kubernetes 原始事件：

```text
idle_but_reserved=Pending:gpu_capacity
shared_single=Admitted
shared_double=Rejected:shared_request_gt_one
cpu_full=Pending:cpu
physical=2 advertised_shared=8
```

结果建立了调度数量与设备活跃度无关、逻辑副本不等于物理卡数这两个账本性质。它不覆盖设备健康、拓扑、插件 Allocate 或调度器实现；共享副本的吞吐、显存竞争和隔离效果仍需目标硬件上的实测。

## 隔离、预算与故障退出

共享节点适合可信团队的开发和可容忍抖动的批任务。不同信任域、敏感模型或严格尾延迟要求优先考虑 MIG 或整卡独占，并补上 Namespace、RBAC、网络与卷权限。硬件切片也不会自动隔离控制面权限和宿主机漏洞。

预算按物理设备和节点成本核算，不能用八个逻辑副本乘八份整卡价格。队列设置等待期限，空闲但长期占卡的任务设租约或回收流程。回收前区分交互会话与可检查点批任务，强制杀进程可能丢失未保存结果。

集群预算还包括等待启动的分布式任务。若一组任务只启动了一部分，已分配卡时仍在消耗；超时后需要统一释放这一组资源，再重新排队。统计中把运行、排队和检查点恢复分别列出，避免用低设备活跃度掩盖准入策略造成的浪费。

升级或共享策略失败时停止新增准入，保存受影响任务与旧配置，再排空指定节点恢复独占或旧 profile。未知设备错误需先定位原因，不能通过增加副本绕开；恢复前验证驱动恢复、任务重建和服务降级路径。

## 参考文档

- [Kubernetes Docs — Device Plugins](https://kubernetes.io/docs/concepts/extend-kubernetes/compute-storage-net/device-plugins/)
- [Kubernetes Docs — Schedule GPUs](https://kubernetes.io/docs/tasks/manage-gpus/scheduling-gpus/)
- [NVIDIA GPU Operator 25.3.0 — Time-Slicing GPUs in Kubernetes](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/25.3.0/gpu-sharing.html)
- [NVIDIA GPU Operator 25.3.0 — GPU Operator with MIG](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/25.3.0/gpu-operator-mig.html)
- [NVIDIA DCGM Exporter Documentation](https://docs.nvidia.com/datacenter/cloud-native/gpu-telemetry/latest/dcgm-exporter.html)
- [Improving GPU Utilization in Kubernetes — NVIDIA Technical Blog](https://developer.nvidia.com/blog/improving-gpu-utilization-in-kubernetes/)
