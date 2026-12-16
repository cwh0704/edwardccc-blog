---
title: "GPU 利用率优化：MIG、共享与批处理"
date: 2026-06-16 20:18:00
description: "分析 GPU 利用率指标的误导性，比较 MIG 切分、时间片共享、MPS 与连续批处理的适用场景和限制，并给出 Kubernetes 配置与监控调度建议。"
categories:
  - 云原生
tags:
  - GPU
  - Kubernetes
cover: /img/covers/gpu-utilization-mig-sharing-batching.svg
---

监控面板上某推理服务的 GPU 利用率长期只有个位数到二十几，第一反应是请求太少。但点开细节，显存已经占了七八成，显存带宽接近饱和。利用率这个指标本身就有歧义：它通常只是采样周期内 GPU 有 kernel 在运行的时间比例，不代表算力被有效使用。做 GPU 成本优化，第一步是把瓶颈定位在算力、显存、带宽、调度还是批处理策略上。

<!-- more -->

## 先换指标，再看优化

常用的 DCGM 指标里，`DCGM_FI_DEV_GPU_UTIL` 表示有 kernel 活跃的时间占比，`DCGM_FI_DEV_SM_ACTIVE` 更接近 SM 活跃度，`DCGM_FI_DEV_MEM_COPY_UTIL` 反映显存拷贝活动。一个每次只跑极小 kernel 但一直占用显存的进程，可能让利用率看起来很高而有效吞吐很低；反过来，解码阶段做 memory-bound 的小矩阵乘时，SM 利用率不高但显存带宽已经满了。

我更愿意看业务指标：每卡每秒生成 token 数、单位成本 token、TTFT/TPOT、排队等待、有效请求占比，再结合显存占用、显存带宽、Tensor Core 利用率和批大小判断瓶颈。如果批大小长期是一且显存带宽高，优化方向是增加并发和 batching；如果显存已满且频繁触发抢占或换出，方向是量化和缩短上下文。

## MIG：用硬件切分换取隔离

MIG（Multi-Instance GPU）把一张卡切成若干独立实例，每个实例有隔离的 SM、L2、显存和带宽，故障域也分开。大卡通常能切出从 1g 到 7g 不等的规格，具体组合取决于卡型和显存。Kubernetes 里通过 NVIDIA device plugin 的 MIG 策略把实例暴露为 `nvidia.com/mig-1g.10gb` 这类资源，Pod 直接申请对应 profile。

```yaml
# device-plugin 配置片段：按卡上的 MIG 实例暴露资源
apiVersion: v1
kind: ConfigMap
metadata:
  name: device-plugin-config
data:
  config.yaml: |
    version: v1
    flags:
      migStrategy: mixed
    sharing:
      timeSlicing:
        resources: []   # 启用 MIG 时不叠加时间片，避免延迟抖动
```

MIG 适合小模型推理、多团队隔离、开发和测试环境，以及希望稳定性能边界的在线服务。它的限制也很明显：切分规格在实例创建后不能动态调整，要改只能驱逐重配；小切片跑不了大模型，跨切片做张量并行也不合适；某些型号或驱动组合下可用 profile 有限。因此它更适合「小模型多实例」，而不是「把大模型拆到多片上跑」。

## 时间片共享与 MPS：省资源但别赌延迟

时间片共享通过 device plugin 把一张卡虚拟成多个可调度副本，多个容器轮流使用 GPU。它最容易落地，能提高开发测试和低优先级任务的利用率，但上下文切换和显存争抢会带来明显抖动，显存也没有隔离，一个容器爆显存会影响同卡其他容器。对延迟敏感的在线推理不建议用时间片超卖。

MPS（Multi-Process Service）允许多个进程并发执行 kernel，并可用线程百分比限制占用 SM 的比例，减少了时间片轮转的开销。但它同样没有完整的显存和故障隔离，配置和排障成本也不低。我的经验是：MPS 适合允许互相干扰的批处理或同一团队的多个小服务；只要需要可预期的 P99 或强隔离，就回到 MIG 或独立卡。

## 批处理与调度：收益最大的部分

很多「GPU 利用率低」其实是批处理没开好。推理引擎的 continuous batching 会把到达时间相近的请求动态拼批，区分预填充和解码阶段，配合分块预填充避免长 prompt 阻塞短请求。需要调的典型参数有最大并发序列数、最大 batched token 数，以及 KV cache 的显存占比。批越大吞吐越高，但单请求 TTFT 和 TPOT 会上升，所以生产上要按 SLO 找拐点，而不是一味拉高 batch。

```promql
# 示例：按服务统计显存拷贝活跃度与 GPU 活跃度，辅助判断瓶颈
avg by (service, gpu) (
  DCGM_FI_DEV_MEM_COPY_UTIL{job="dcgm-exporter"}
)
/
avg by (service, gpu) (
  DCGM_FI_DEV_GPU_UTIL{job="dcgm-exporter"}
)
```

如果多个请求共享很长的系统提示词，开启前缀缓存能显著减少重复预填充；显存带宽受限时，FP8/INT8 量化或权重压缩能降低带宽压力并容纳更大批。调度层面可以做 binpack：把小副本集中到少数卡上，把整卡留给大模型；对延迟不敏感的离线任务用可抢占的 spot 节点，并配置优先级和配额。不要只看单卡利用率，集群级的碎片率、Pending Pod 数量和单请求成本才是最终账本。
