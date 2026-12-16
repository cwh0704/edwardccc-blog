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

监控面板上某推理服务的 GPU 利用率长期只有个位数到二十几，第一反应是请求太少。但点开细节，显存已经占了七八成，显存带宽接近饱和。利用率这个指标本身就有歧义：常见导出值 `DCGM_FI_DEV_GPU_UTIL` 只是采样周期内 GPU 有 kernel 在运行的时间比例，不代表算力被有效使用。做 GPU 成本优化，第一步是把瓶颈定位在算力、显存、带宽、调度还是批处理策略上。

<!-- more -->

## 先换指标，再看优化

DCGM 里几组指标口径不同，混着看很容易误判。`DCGM_FI_DEV_GPU_UTIL` 类似引擎活跃时间占比；`DCGM_FI_DEV_MEM_COPY_UTIL` 反映的是拷贝引擎的利用率，不一定覆盖所有显存读写，在 MIG 实例上还可能拿不到值。判断显存带宽更可靠的是 profiling 指标 `DCGM_FI_PROF_DRAM_ACTIVE`，它表示显存接口在收发数据的时间比例；显存分配则看 `DCGM_FI_DEV_FB_USED` 和 `DCGM_FI_DEV_FB_FREE`。要看算力是否用满，可以补充 `DCGM_FI_PROF_SM_ACTIVE`、`DCGM_FI_PROF_SM_OCCUPANCY` 和 `DCGM_FI_PROF_PIPE_TENSOR_ACTIVE`。这些 `DCGM_FI_PROF_*` 字段在 dcgm-exporter 默认采集表里常是注释掉的，需要显式开启，部分卡型和 MIG 组合也不支持 profiling 字段，上线前要在目标机器验证。

一个每次只跑极小 kernel 但一直占着显存的进程，可能让利用率看起来很高而有效吞吐很低；反过来，解码阶段做 memory-bound 的小矩阵乘时，SM 利用率不高但显存带宽已经满了。所以更愿意看业务指标：每卡每秒生成 token 数、单位成本 token、TTFT/TPOT、排队等待、有效请求占比，再结合显存占用、DRAM 活跃度、Tensor Core 利用率和批大小判断瓶颈。批大小长期是一且 DRAM 活跃度高，优化方向是增加并发和拼批；显存接近上限且频繁触发抢占或重算，方向是量化、缩短上下文或加副本；SM 和 DRAM 都低，要查调度空档、CPU 预处理或请求队列。

## MIG：用硬件切分换取隔离

MIG（Multi-Instance GPU）把一张卡切成若干独立实例，每个实例有隔离的 SM、L2 切片、显存和显存带宽，故障域也分开。大卡通常能切出从 1g 到 7g 不等的规格，具体组合和显存容量取决于卡型，例如 A100 有 1g.5gb 到 7g.40gb，H100 有 1g.10gb 到 7g.80gb。它主要出现在数据中心 GPU 上，消费级显卡一般不支持；同一张卡最多切出 7 个计算切片，切片规格创建后不能动态调整，要改只能驱逐重配。

Kubernetes 里通过 NVIDIA device plugin 的 MIG 策略把实例暴露为资源。`mixed` 策略把 MIG 设备暴露为 `nvidia.com/mig-1g.10gb` 这类资源，同时把未启用 MIG 的整卡暴露为 `nvidia.com/gpu`；`single` 策略则把每个 MIG 设备都当成 `nvidia.com/gpu` 暴露，要求节点上所有 GPU 都启用 MIG 且 profile 一致。设备插件配置只负责暴露方式，MIG 模式本身还要由 GPU Operator 的 MIG Manager 或 `nvidia-smi mig` 预先配置好。

```yaml
# device plugin 配置：mixed 策略同时暴露整卡和 MIG 实例
apiVersion: v1
kind: ConfigMap
metadata:
  name: device-plugin-config
data:
  config.yaml: |
    version: v1
    flags:
      migStrategy: mixed
```

MIG 适合小模型推理、多团队隔离、开发和测试环境，以及希望有稳定性能边界的在线服务，调度时 Pod 直接申请对应 profile 的资源名。它的限制也很明显：小切片跑不了大模型，跨切片做张量并行也不合适；切分固定后弹性变差，突发流量只能靠多副本或额外整卡吸收。因此它更适合“小模型多实例”，而不是“把大模型拆到多片上跑”。

## 时间片共享与 MPS：省资源但别赌延迟

时间片共享通过 device plugin 把一张卡虚拟成多个可调度副本，多个容器轮流使用 GPU。它最容易落地，能提高开发测试和低优先级任务的利用率，但显存、计算没有隔离，所有副本还在同一个故障域里，一个容器爆显存或崩溃可能影响同卡其他容器。硬件层面各进程按时间片大致均分执行时间，Pod 申请两个共享副本并不代表能拿到双倍算力。

```yaml
# 时间片共享示例：每张卡对外暴露 4 个共享副本
version: v1
sharing:
  timeSlicing:
    renameByDefault: true            # 暴露为 nvidia.com/gpu.shared，避免和独占资源混用
    failRequestsGreaterThanOne: true # 拒绝一次申请多个共享 GPU 的 Pod
    resources:
      - name: nvidia.com/gpu
        replicas: 4
```

时间片和 MPS 互斥，而且同一节点上所有 GPU 只能采用同一种共享方式，不能按卡单独配置。对延迟敏感的在线推理不建议用时间片超卖，它更适合 Notebook、CI、离线评测这类能容忍抖动的负载，并用节点选择器把共享节点和独占节点分开。

MPS（Multi-Process Service）允许多个进程并发执行 kernel，由 MPS 控制守护进程按客户端划分显存和算力上限，减少时间片轮转和上下文切换开销。和纯时间片相比，它在资源配额上更可控，但故障隔离仍不如 MIG。设备插件里的 MPS 支持目前仍标记为实验特性，只支持整卡资源，不能和 MIG 同时启用，配置和排障成本也更高。需要可预期的 P99 或强隔离时，还是回到 MIG 或独立卡；MPS 更适合允许互相干扰的批处理，或同一团队共享同一张卡的多个小服务。

## 批处理与调度：收益最大的部分

很多“GPU 利用率低”其实是批处理没开好。推理引擎的 continuous batching 会把到达时间相近的请求动态拼批，区分预填充和解码阶段，配合分块预填充避免长 prompt 阻塞短请求。需要调的典型参数包括最大并发序列数、最大 batched token 数、KV Cache 显存占比和最大上下文长度，例如 vLLM 里对应 `--max-num-seqs`、`--max-num-batched-tokens`、`--gpu-memory-utilization` 和 `--max-model-len`。批越大吞吐越高，但单请求 TTFT 和 TPOT 会上升，生产上要按 SLO 找拐点，而不是一味拉高 batch。

```promql
# 显存占用比例：接近 1 时考虑量化、缩短上下文或加副本
sum by (namespace, pod) (DCGM_FI_DEV_FB_USED{job="dcgm-exporter"})
/
(
  sum by (namespace, pod) (DCGM_FI_DEV_FB_USED{job="dcgm-exporter"})
  + sum by (namespace, pod) (DCGM_FI_DEV_FB_FREE{job="dcgm-exporter"})
)

# DRAM 活跃度长期接近 1，说明解码阶段受显存带宽限制
avg by (namespace, pod) (DCGM_FI_PROF_DRAM_ACTIVE{job="dcgm-exporter"})
```

如果多个请求共享很长的系统提示词，开启前缀缓存能显著减少重复预填充，不过不同引擎和版本的默认值不一样，需要显式确认配置。显存带宽受限时，在支持的硬件上使用 FP8/INT8 量化或权重压缩能降低带宽压力并容纳更大 batch，前提是跑过任务准确率评测。调度层面可以做 binpack：把小副本集中到少数卡上，把整卡留给大模型；对延迟不敏感的离线任务用可抢占的 spot 节点，并配置优先级和检查点。不要只看单卡利用率，集群级的碎片率、Pending Pod 数量、SLO 达成率和单请求成本才是最终账本；把利用率从 30% 拉到 80% 却让 P95 延迟翻倍，通常不是划算的优化。

## 参考文档

- [NVIDIA MIG User Guide — Introduction](https://docs.nvidia.com/datacenter/tesla/mig-user-guide/latest/introduction.html)
- [NVIDIA GPU Operator — GPU Operator with MIG](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/gpu-operator-mig.html)
- [NVIDIA GPU Operator — Time-Slicing GPUs in Kubernetes](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/gpu-sharing.html)
- [vLLM Documentation — Optimization and Tuning](https://docs.vllm.ai/en/latest/configuration/optimization/)
- [vLLM Blog — vLLM: Easy, Fast, and Cheap LLM Serving with PagedAttention](https://vllm.ai/blog/2023-06-20-vllm)
