---
title: "GPU 利用率优化：MIG、共享与批处理"
date: 2026-06-16 20:18:00
description: "GPU 利用率低不等于请求少。解释 DCGM 指标口径，比较 MIG、时间片共享、MPS 与连续批处理的适用边界，并给出 Kubernetes 配置、监控查询和调度建议。"
categories:
  - 云原生
tags:
  - GPU
  - Kubernetes
cover: /img/covers/gpu-utilization-mig-sharing-batching.svg
---

GPU 活跃度低、显存占用高可以同时出现。权重常驻显存，解码阶段每轮处理少量 token，CPU 预处理或排队又可能留下空档。单个利用率指标无法判断是哪种瓶颈，更不能直接推导“多开几个副本就能降低成本”。优化需要同时约束有效工作、等待时间与隔离范围。

<!-- more -->

## 先分清指标与业务账本

`DCGM_FI_DEV_GPU_UTIL` 描述采样周期内设备执行工作的活跃程度，不能当成有效 FLOPs 利用率。`DCGM_FI_DEV_FB_USED` 和 `DCGM_FI_DEV_FB_FREE` 描述显存分配；profiling 字段里的 DRAM、SM 和 Tensor 管线活跃度回答不同问题，也不能互相替代。

采集字段是否可用受卡型、驱动、MIG 模式和配置影响。缺失值应标成不可观测，不能填零后解释成设备空闲。多进程共享同卡时，设备遥测不能可靠分解到每个 Pod，按 Pod 求和还可能把同一物理设备算多次。

### 用请求指标约束优化方向

业务账本记录排队等待、TTFT、TPOT、成功请求数和有效输出 token。重试、取消后丢弃的输出单独计数，避免把无用计算当吞吐。成本按物理卡时和节点开销核算，再除以符合质量与延迟要求的请求或 token。

显存紧张优先查权重、KV、激活与碎片；DRAM 活跃且批次小，检查是否能在延迟预算内增加并发；SM 与 DRAM 都低，查 CPU 预处理、数据搬运和调度间隙。任何方向都需对照真实请求长度分布，不能由一张平均曲线直接决定配置。

监控按设备聚合已用和空闲显存，分子分母必须来自同一组设备。MIG profile 分别看容量，不把小切片空闲显存当成整卡连续空间。业务指标只用低基数的版本、路由和结果维度，输入内容与租户标识留在受控审计中。

## MIG 用固定切片换取资源边界

MIG 将支持的 GPU 划分成独立实例，为实例提供计算、显存和相关硬件资源隔离。以 A100、H100 为例，profile 的可选组合与显存容量依卡型而异。不能把某张卡的 `1g.10gb` 名称套到所有设备上，配置前先确认型号与支持的布局。

Kubernetes 的 `mixed` 策略以 profile 名称呈现实例，`single` 策略要求满足统一 MIG 布局约束。设备插件呈现资源，不负责创建实例。布局由 MIG Manager 等组件维护，切分完成后应检查实际资源登记和应用内设备可见性。

小实例适合能放进对应容量的模型或任务。碎片也会从整卡转移到 profile：空着几个小切片，不代表一个大请求能获得足够连续显存。把模型权重、最长请求的 KV 和运行时余量一起校验，不能仅凭权重大小选切片。

重配要求停止目标 GPU 上的用户工作负载，部分环境还需重启。保存旧布局、停止新请求并迁移已有请求后再修改；回退也是同样的排空重配流程。MIG 隔离不覆盖宿主机、网络、卷和控制面权限，仍要管理租户信任域。

## 时间片、MPS 与批处理不能混为一谈

时间片让多个进程分享同一设备，逻辑副本没有增加显存，也没有显存与故障隔离。进程数量和行为会影响执行机会，申请两个副本不承诺双倍算力。共享资源采用独立名称，并限制单次申请，能减少把共享当独占使用的误解。

```yaml
version: v1
sharing:
  timeSlicing:
    renameByDefault: true
    failRequestsGreaterThanOne: true
    resources:
      - name: nvidia.com/gpu
        replicas: 4
```

此配置定义 device plugin 的共享策略，还需被 Operator 配置引用并核对登记结果。MPS 通过服务进程协调多个客户端，并提供相关资源限制手段；客户端、插件与框架的兼容性需要专项验证，不能把进程配额等同于 MIG 的硬件隔离。

| 手段 | 主要控制对象 | 适合条件 | 不能承诺 |
| --- | --- | --- | --- |
| MIG | 固定硬件实例 | 小模型、明确容量与隔离需求 | 在线无损改变切片 |
| 时间片 | 共享设备的进程执行机会 | 可信团队、容忍抖动的任务 | 显存隔离、固定延迟 |
| MPS | 多进程并发及相关配额 | 已验证兼容的小任务 | 跨信任域硬隔离 |
| 连续批处理 | 同一推理服务的请求调度 | 有并发请求且 KV 充足 | 自动提升所有负载的吞吐 |

共享方式属于节点资源策略，连续批处理属于服务内部策略。两层可能叠加干扰：服务增加并发，邻居进程又争抢同卡资源，尾延迟难以解释。需要稳定服务指标时先在独占设备上找批处理参数，再评估共享方案。

## 连续批处理的 token 与等待预算

固定批次常需要等最慢序列结束才换下一批，已完成序列的槽位继续空占。连续批处理在迭代间移走完成请求并引入新请求，减少槽位浪费。真实实现还受 KV 分配、预填充、解码和抢占影响，不能由槽位减少推断等比例加速。

vLLM 的 `--max-num-seqs` 约束并发序列，`--max-num-batched-tokens` 约束调度 token，`--gpu-memory-utilization` 控制引擎显存预算，`--max-model-len` 限制序列长度。提高批次上限可能增加预填充峰值和等待，参数应由容量与 SLO 一起决定。

长输入可能占据预填充预算，让短请求等待。分块预填充可以限制单轮工作量，但仍需检查公平性和请求截止时间。队列有最大长度与等待期限，过期请求及时取消并释放 KV，重试请求重新计算预算，不能悄悄叠加并发。

准入时按输入长度加允许的最大输出预留 token 预算，不能只按当前已生成长度判断。请求之间可能共享前缀，但没有实际命中证据时仍按不共享估算。批内长短序列混合产生的块碎片和预填充峰值单独留余量，避免理论容量全部用于新请求。

测试区分冷启动、预热和稳定阶段，保存请求到达顺序与长度分布。增加批次后，吞吐改善和排队增长可能同时出现；将所有阶段混成平均值会隐藏初始化成本。服务端接受请求的数量与按期成功完成的数量分别统计，取消后的计算不能算收益。

### 离线比较槽位浪费

保存为 `batch_slots.py`，执行 `python3 -I batch_slots.py`。三个合成请求的输出长度为二、五、三，每个活跃序列每轮消耗一个槽位。这里没有 GPU、模型或时间单位，只比较固定批次与可替换槽位的调度记账。

```python
from collections import deque

lengths = [2, 5, 3]
fixed_slots = len(lengths) * max(lengths)
queue = deque(lengths)
active = []
used_slots = 0
rounds = 0
while queue or active:
    while queue and len(active) < 2:
        active.append(queue.popleft())
    used_slots += len(active)
    active = [remaining - 1 for remaining in active if remaining > 1]
    rounds += 1
assert fixed_slots == 15
assert used_slots == sum(lengths) == 10
assert rounds == 5
print("useful_tokens=" + str(sum(lengths)))
print("fixed_slots=" + str(fixed_slots) + " wasted=" + str(fixed_slots - sum(lengths)))
print("continuous_slots=" + str(used_slots) + " rounds=" + str(rounds))
kv_budget_tokens = 12
reserved = [6, 5, 4]
print("kv_budget=" + str(kv_budget_tokens) + " demand=" + str(sum(reserved)))
assert sum(reserved) > kv_budget_tokens
print("admit_all=False")
```

本地离散调度夹具实测输出：

```text
useful_tokens=10
fixed_slots=15 wasted=5
continuous_slots=10 rounds=5
kv_budget=12 demand=15
admit_all=False
```

实验建立了这个简化模型中的槽位浪费与 KV 超额准入关系。五轮不是五毫秒，固定批次和连续批处理使用的并发上限也不同，不能拿它们做速度对比。真实引擎需要测量预填充、解码、调度和释放内存的开销。

## 优化发布与回退门槛

每次只改变一组参数，固定输入输出长度分布、质量评测集和设备条件。先检查请求成功率、尾延迟与显存峰值，再看有效吞吐。量化可以减轻权重或 KV 压力，但没有业务准确率对照时不能记作无代价优化。

租户队列分别设置并发和 token 配额，批内数据不能跨请求回传。共享前缀需要确认数据本来允许共享，缓存命中不能越过授权。受限输出和异常日志也需脱敏，设备共享策略不会替服务完成数据隔离。

灰度保留旧参数的服务池，出现 OOM、质量回退或 SLO 恶化时停止新流量，排空当前请求后恢复配置。切换 MIG 另走节点排空流程，不能与应用批次参数一同热改。GPU 性能与成本收益应以目标设备上的请求实测结果评估。

## 参考文档

- [NVIDIA MIG User Guide — Introduction](https://docs.nvidia.com/datacenter/tesla/mig-user-guide/latest/introduction.html)
- [NVIDIA GPU Operator — GPU Operator with MIG](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/gpu-operator-mig.html)
- [NVIDIA GPU Operator — Time-Slicing GPUs in Kubernetes](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/gpu-sharing.html)
- [vLLM Documentation — Optimization and Tuning](https://docs.vllm.ai/en/latest/configuration/optimization/)
- [vLLM Blog — vLLM: Easy, Fast, and Cheap LLM Serving with PagedAttention](https://vllm.ai/blog/2023-06-20-vllm)
