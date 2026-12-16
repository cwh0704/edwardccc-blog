---
title: "KubeRay 与分布式推理：弹性扩缩容"
date: 2026-06-04 21:37:00
description: "介绍 KubeRay 中 RayService 与 Serve 的弹性扩缩机制，讨论常见排队指标、节点池扩容、冷启动优化和缩容升级边界，并给出具体配置示例。"
categories:
  - 云原生
tags:
  - KubeRay
  - 推理
cover: /img/covers/kuberay-distributed-inference-autoscaling.svg
---

把推理服务放到 Kubernetes 上后，常见两个现象：白天请求在排队，GPU 利用率看起来却不高；夜里缩容过头，早上第一波流量让首 token 延迟飙升。KubeRay 负责把 Ray 集群和 Ray Serve 跑在 Kubernetes 上，但要做好弹性扩缩容，得把「Serve 的副本数」和「GPU 节点池」当成两层分别处理。

<!-- more -->

## KubeRay 的对象关系

KubeRay Operator 主要管理几类自定义资源：RayCluster 定义一个 head 节点和若干 workerGroup；RayJob 适合一次性批任务；RayService 则是「RayCluster + Ray Serve 应用」，支持用新集群蓝绿切换升级。Serve 里的每个 deployment 有自己的副本数，这些副本是 Ray actor，不是 Kubernetes Pod。因此自动扩缩容有三层：Serve 调整副本、Ray 集群调整 worker 数量、K8s 集群调整 GPU 节点数量，任何一层脱节都会出问题。

```yaml
apiVersion: ray.io/v1
kind: RayService
metadata:
  name: llm-serving
spec:
  serveConfigV2: |
    applications:
      - name: chat
        route_prefix: /
        import_path: app:chat_app
        deployments:
          - name: VLLMDeployment
            num_replicas: 2
            max_replicas: 6
            min_replicas: 1
            ray_actor_options:
              num_gpus: 1
            autoscaling_config:
              target_ongoing_requests: 8
              lookback_window_s: 30
  rayClusterConfig:
    headGroupSpec:
      rayStartParams: {}
      template:
        spec:
          containers:
            - name: ray-head
              image: example.com/inference:2026.05
              resources:
                limits: {cpu: "4", memory: 16Gi}
    workerGroupSpecs:
      - groupName: gpu-workers
        replicas: 2
        minReplicas: 1
        maxReplicas: 6
        rayStartParams: {}
        template:
          spec:
            containers:
              - name: ray-worker
                image: example.com/inference:2026.05
                resources:
                  limits: {cpu: "8", memory: 32Gi, nvidia.com/gpu: "1"}
```

上面片段只保留关键字段，真实部署还要补启动探针、资源请求、容忍度和模型缓存卷。注意 RayService 的 `max_replicas` 与集群 worker 上限要对齐，否则 Serve 想扩副本却没有可用 Ray 资源，只能一直排队。

## 扩容指标：排队比利用率更直接

GPU 利用率是滞后且容易误导的指标：预填充阶段算力忙但吞吐受显存带宽限制，解码阶段小批量运行时利用率又上不去。更贴近用户体验的是 Serve 请求队列长度、排队等待时间、每副本进行中请求数、KV cache 利用率和 TTFT 的 P95。Serve 自带 autoscaling 可以按 ongoing requests 扩副本，但它只调度 Ray 内部资源，不会替你创建节点。

节点层通常用 KEDA 或 HPA 消费 Prometheus 中的排队时间、队列长度指标，扩容 NodePool 或触发 Cluster Autoscaler。指标窗口要短到能跟上突发，又不能短到抖动。实践中给扩容加一个预测项：高峰前定时把最小副本抬上去，比纯反应式扩容更稳。

```python
from ray import serve

@serve.deployment(
    ray_actor_options={"num_gpus": 1},
    autoscaling_config={
        "min_replicas": 1,
        "max_replicas": 6,
        "target_ongoing_requests": 8,
        "upscale_delay_s": 10,
        "downscale_delay_s": 120,
        "metrics_interval_s": 10,
    },
)
class ChatDeployment:
    async def __call__(self, request):
        ...
```

缩容延迟要明显大于扩容，避免流量波动时来回抖动；长时间运行的流式请求还需要优雅停机，等完成或在超时后断开。

## 扩容快不快，取决于冷启动

GPU 推理扩容最慢的环节往往不是调度，而是镜像拉取、模型权重下载和加载、CUDA 图捕获与预热。几十 GB 的权重即使在内网也要拉很久。可做的优化包括：把权重放到节点本地缓存或共享只读卷、按模型拆分镜像、节点池预热保留少量空闲 GPU 节点、启动探针给足 `initialDelaySeconds` 和失败阈值。

还要区分单卡部署和多机张量并行。多机并行需要 gang scheduling 和高速互联，扩缩容粒度变成整组，不能简单按单副本伸缩；这类服务更适合固定资源加队列削峰。缩容时要确认没有进行中的长请求：给 Serve deployment 设合适的 `graceful_shutdown_wait_loop_s`，同时 Pod 终止宽限期要覆盖最长流式响应，否则用户会看到连接被重置。

## 容易踩的协调问题

- Ray 自动扩缩与 Cluster Autoscaler 同时操作节点，可能重复扩缩或互相抵消，明确只让一层负责节点增减。
- 缩容释放节点时，Ray worker 上可能仍有 Serve actor 在跑，要先确保 Serve 缩副本完成。
- HPA 拿 CPU 给推理服务扩容基本无效，模型推理主要看 GPU 与队列指标。
- 镜像和配置里不要写死 head 地址，使用 Operator 生成的 Service；head 节点故障会导致整个 Ray 集群不可用，关键服务要考虑 RayService 级重建与多集群容灾。
- 版本升级用 RayService 新建集群切换，注意镜像内 Ray 与 Serve 版本一致，并预留双倍资源完成蓝绿。

弹性扩缩容的目标不是把 GPU 吃满，而是在延迟 SLO 和资源成本之间找平衡。先保证最小副本能撑住日常流量，再用排队指标驱动突发扩容，最后用节点预热解决冷启动，这套顺序比一上来就调 HPA 参数靠谱得多。
