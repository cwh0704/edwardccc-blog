---
title: "KubeRay 与分布式推理：弹性扩缩容"
date: 2026-06-04 21:37:00
description: "KubeRay 把 Ray 集群和 Ray Serve 跑在 Kubernetes 上。梳理 RayService 两层扩缩容、排队指标、节点池与冷启动优化，以及升级和缩容时的协调问题。"
categories:
  - 云原生
tags:
  - KubeRay
  - 推理
cover: /img/covers/kuberay-distributed-inference-autoscaling.svg
---

把推理服务放到 Kubernetes 上后，常见两个现象：白天请求在排队，GPU 利用率看起来却不高；夜里缩容过头，早上第一波流量让首 token 延迟飙升。KubeRay 负责把 Ray 集群和 Ray Serve 跑在 Kubernetes 上，但要做好弹性扩缩容，得把“Serve 的副本数”和“GPU 节点池”当成两层分别处理。

<!-- more -->

## KubeRay 的对象关系

KubeRay Operator 主要管理几类自定义资源：RayCluster 定义一个 head 节点和若干 workerGroup；RayJob 适合一次性批任务；RayService 则是“RayCluster + Ray Serve 应用”，支持用新集群蓝绿切换升级。Serve 里的每个 deployment 有自己的副本数，这些副本是 Ray actor，不是 Kubernetes Pod。因此自动扩缩容有三层：Serve 调整副本、Ray 集群调整 worker 数量、K8s 集群调整 GPU 节点数量，任何一层脱节都会出问题。

```yaml
apiVersion: ray.io/v1
kind: RayService
metadata:
  name: llm-serving
spec:
  upgradeStrategy:
    type: NewCluster        # 默认值：rayClusterConfig 变化时新建集群并切换
  serveConfigV2: |
    applications:
      - name: chat
        route_prefix: /
        import_path: app:chat_app
        deployments:
          - name: VLLMDeployment
            num_replicas: 2
            ray_actor_options:
              num_gpus: 1
            max_ongoing_requests: 16
            autoscaling_config:
              min_replicas: 1
              max_replicas: 6
              target_ongoing_requests: 8
              lookback_window_s: 30
  rayClusterConfig:
    rayVersion: "2.51.0"
    enableInTreeAutoscaling: true
    headGroupSpec:
      rayStartParams:
        num-cpus: "0"       # head 只做控制面，不调度业务负载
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

上面片段只保留关键字段，真实部署还要补请求值、探针、容忍度和模型缓存卷。注意 `min_replicas`、`max_replicas` 属于 `autoscaling_config`，与 deployment 上的 `num_replicas` 是两套语义；Serve 的副本上限还要与 Ray 集群 worker 上限对齐，否则 Serve 想扩副本却没有可用 Ray 资源，只能一直排队。`enableInTreeAutoscaling: true` 会启用 Ray 自带的 autoscaler，由它根据 Ray 任务和 actor 的资源需求增减 workerGroup 的 replicas，再由集群层的 Cluster Autoscaler 或 Karpenter 为 Pending Pod 拉起节点。

## 扩容指标：排队比利用率更直接

GPU 利用率是滞后且容易误导的指标：预填充阶段算力忙但吞吐受显存带宽限制，解码阶段小批量运行时利用率又上不去。更贴近用户体验的是 Serve 请求队列长度、排队等待时间、每副本进行中请求数、KV Cache 利用率和 TTFT 的 P95。Ray Serve 自带 autoscaling 可以按 `target_ongoing_requests` 扩副本，但它只调度 Ray 内部资源，不会替你创建节点。节点层可以由 Ray autoscaler 修改 replicas 后交给集群自动扩缩容，也可以走 KEDA 或 HPA 消费外部指标，但同一组 worker 只能有一个扩缩容负责人，别让两套控制器同时改副本数。

指标窗口要短到能跟上突发，又不能短到抖动，`lookback_window_s`、`metrics_interval_s` 和上下扩延迟要一起调。实践中给扩容加一个预测项：高峰前定时把最小副本抬上去，比纯反应式扩容更稳。

```python
from ray import serve

@serve.deployment(
    ray_actor_options={"num_gpus": 1},
    max_ongoing_requests=16,
    autoscaling_config={
        "min_replicas": 1,
        "max_replicas": 6,
        "target_ongoing_requests": 8,
        "lookback_window_s": 30,
        "upscale_delay_s": 10,
        "downscale_delay_s": 120,
        "metrics_interval_s": 10,
    },
)
class ChatDeployment:
    async def __call__(self, request):
        ...
```

缩容延迟要明显大于扩容，避免流量波动时来回抖动；长时间运行的流式请求还需要优雅停机，等请求完成或在超时后断开。`target_ongoing_requests` 设得过低会让单副本很快被打满，设得过高则单副本排队变长、GPU 批不够大，通常要结合单副本批处理能力和 TTFT SLO 实测。

## 扩容快不快，取决于冷启动

GPU 推理扩容最慢的环节往往不是调度，而是镜像拉取、模型权重下载和加载、CUDA 图捕获与预热。几十 GB 的权重即使在内网也要拉很久。可做的优化包括：把权重放到节点本地缓存或共享只读卷、按模型拆分镜像、节点池预热保留少量空闲 GPU 节点、把启动探针和就绪探针分开并给足加载时间。加载期间不要让就绪探针过早放流量，也别让存活探针因为加载慢反复重启 Pod。镜像层面可以把推理运行时和模型文件解耦，模型目录通过 initContainer 拉取并校验哈希。

还要区分单卡部署和多机张量并行。多机并行需要 gang scheduling 和高速互联，扩缩容粒度变成整组，不能简单按单副本伸缩；这类服务更适合固定资源加队列削峰。缩容时要确认没有进行中的长请求：给 Serve deployment 设合适的 `graceful_shutdown_wait_loop_s`，同时 Pod 终止宽限期要覆盖最长流式响应，否则用户会看到连接被重置。缩容顺序也要注意，先让 Serve 副本退出，再释放 Ray worker，最后才允许节点池回收机器，否则正在生成的 trace 会被硬中断。

## 容易踩的协调问题

- **升级路径要分清**：只改 `serveConfigV2` 时，KubeRay 会直接原地更新运行中的应用，不会新建集群做零停机切换；改 `rayClusterConfig` 里的镜像或资源才会触发 `NewCluster` 蓝绿升级。新版本还支持基于 Gateway API 的 `NewClusterWithIncrementalUpgrade`，按比例逐步切流，但依赖对应的 GatewayClass 和特性开关。升级前要预留双倍资源，并确认镜像内 Ray 与 Serve 版本和 CRD 配置匹配。
- **扩缩容控制器冲突**：Ray autoscaler 与 Cluster Autoscaler 是上下游关系，不是互相替代；但如果再叠一个 HPA 去改同一组 worker replicas，或者同时启用两套节点池扩缩策略，就可能出现重复扩缩或互相抵消。
- **Head 是单点**：head 节点故障会导致整个 Ray 集群不可用，关键服务要考虑 RayService 级重建与多集群容灾；镜像和配置里不要写死 head 地址，使用 Operator 生成的 Service。
- **CPU 指标不适合扩推理**：HPA 拿 CPU 给推理服务扩容基本无效，模型推理主要看 GPU 队列和显存指标；CPU 扩容可能把请求堆到一堆 GPU 利用率很低的副本上。
- **监控要覆盖两层**：只盯 Pod 数量和 GPU 利用率不够，还要看 Serve 队列时间、TTFT、每副本进行中请求数、Ray worker 驱逐次数和缩容导致的请求中断率。

弹性扩缩容的目标不是把 GPU 吃满，而是在延迟 SLO 和资源成本之间找平衡。先保证最小副本能撑住日常流量，再用排队指标驱动 Serve 和 Ray 层扩副本，最后用节点预热和镜像缓存解决冷启动；每一步都验证端到端 TTFT 和单位 token 成本，比一上来就调 HPA 参数靠谱得多。

## 参考文档

- [Ray Documentation — KubeRay Autoscaling](https://docs.ray.io/en/latest/kuberay/user-guides/configuring-autoscaling.html)
- [Ray Documentation — Deploy Ray Serve Applications](https://docs.ray.io/en/latest/kuberay/user-guides/rayservice.html)
- [Ray Documentation — Ray Serve Autoscaling](https://docs.ray.io/en/latest/serve/autoscaling-guide.html)
- [Kubernetes Documentation — Horizontal Pod Autoscaling](https://kubernetes.io/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/)
- [Anyscale Blog — Introducing KubeRay v1.4](https://www.anyscale.com/blog/kuberay-v1-4)
