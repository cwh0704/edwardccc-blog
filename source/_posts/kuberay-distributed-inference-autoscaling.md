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

把大语言模型推理服务迁上 Kubernetes 后，经常碰到两类看似矛盾的现象：白天高峰期客户端请求持续排队，监控面板上的 GPU 利用率却始终徘徊在中等区间；夜间为了省钱缩容过狠，清晨第一波流量打进来时，首 token 延迟直接飙升到几十秒。

KubeRay 负责在 Kubernetes 上编排 Ray 集群与 Ray Serve 应用，但想把推理扩缩容做稳，必须拆清 Serve 副本、Ray Worker 与 GPU 节点池这三层之间的级联延迟与控制边界，同时把探针周期、优雅停机时间和冷启动耗时算成一套彼此对齐的数字。

<!-- more -->

## 三层扩缩架构与对象协作边界

KubeRay Operator 围绕三类核心自定义资源运转：`RayCluster` 管一个 head 节点和若干 `workerGroup`；`RayJob` 跑一次性离线任务；`RayService` 则把 `RayCluster` 和 Ray Serve 在线推理应用打包管理，并提供蓝绿集群升级能力。

Ray Serve 里的每个 Deployment 副本对应的是一个 Ray Actor，并非直接等价于 Kubernetes Pod。流量突增时，整个弹性扩容链路要依次穿过三层控制器，每一层有不同的观测信号和响应量级：

```text
Client Traffic Spike
        |
        v
+----------------------------------------------------------------------+
| Layer 1: Ray Serve 副本层 (响应量级: 5s - 30s)                        |
|   观测信号: 每副本 ongoing_requests / 请求队列深度                     |
|   触发动作: 调大 Deployment 副本数 -> 向 Ray 申请新的 GPU Actor        |
+----------------------------------------------------------------------+
        |  集群内空闲 GPU 不足，出现 Pending Actors
        v
+----------------------------------------------------------------------+
| Layer 2: RayCluster Worker 层 (响应量级: 10s - 30s)                   |
|   观测信号: Ray Autoscaler 感知 Pending Resource Demands (GPU: 1.0)   |
|   触发动作: 调大对应 workerGroup.replicas -> 创建新的 GPU Worker Pod   |
+----------------------------------------------------------------------+
        |  K8s 现有节点无空闲 GPU，Worker Pod 进入 Pending
        v
+----------------------------------------------------------------------+
| Layer 3: Kubernetes 节点池层 (响应量级: 2min - 6min)                  |
|   观测信号: Karpenter / Cluster Autoscaler 监测 Unschedulable Pod     |
|   触发动作: 拉起 GPU 云主机 -> 拉取推理镜像 -> 加载模型权重 -> 就绪     |
+----------------------------------------------------------------------+
```

三层之间属于严格的上下游接力关系，任何一层出现权限重叠或配额断层都会让弹性失效。最常见的配置错误有两种：一是 Serve 的 `max_replicas` 高于对应 `workerGroup` 的 `maxReplicas`，Serve 拼命申请新 Actor 却永远拿不到物理 GPU；二是同时在 `workerGroup` 上启用了 `enableInTreeAutoscaling: true` 又外挂了一个 HPA，两套控制器互相覆写副本数导致集群震荡。

### RayService 核心声明与副本对齐

这段 `RayService` 配置展示了三层边界对齐的最小骨架。开启 `autoscaling_config` 后不能同时声明固定的 `num_replicas`，初始副本由 `initial_replicas` 指定，且弹性上限与 GPU Worker 组保持一致：

```yaml
apiVersion: ray.io/v1
kind: RayService
metadata:
  name: llm-serving
spec:
  upgradeStrategy:
    type: NewCluster        # rayClusterConfig 变更时新建集群并切换流量
  serveConfigV2: |
    applications:
      - name: chat
        route_prefix: /
        import_path: app:chat_app
        deployments:
          - name: VLLMDeployment
            ray_actor_options:
              num_gpus: 1
            max_ongoing_requests: 16
            graceful_shutdown_wait_loop_s: 5.0
            graceful_shutdown_timeout_s: 90.0
            autoscaling_config:
              min_replicas: 1
              initial_replicas: 2
              max_replicas: 6
              target_ongoing_requests: 8
              lookback_window_s: 30
              upscale_delay_s: 10
              downscale_delay_s: 180
  rayClusterConfig:
    rayVersion: "2.51.0"
    enableInTreeAutoscaling: true
    headGroupSpec:
      rayStartParams:
        num-cpus: "0"       # head 仅承担控制面职责，不调度推理 Actor
      template:
        spec:
          containers:
            - name: ray-head
              image: example.com/inference:2026.05
              resources:
                requests: {cpu: "4", memory: 16Gi}
                limits: {cpu: "4", memory: 16Gi}
    workerGroupSpecs:
      - groupName: gpu-workers
        replicas: 2
        minReplicas: 1
        maxReplicas: 6
        rayStartParams: {}
        template:
          spec:
            terminationGracePeriodSeconds: 120
            containers:
              - name: ray-worker
                image: example.com/inference:2026.05
                resources:
                  requests: {cpu: "8", memory: 32Gi, nvidia.com/gpu: "1"}
                  limits: {cpu: "8", memory: 32Gi, nvidia.com/gpu: "1"}
```

将 head 节点的 `num-cpus` 设为 `"0"` 非常关键，可以防止推理任务误调度到控制面把 head 打挂。如果集群内还有轻量的前处理或分词服务，应拆分单独的 CPU workerGroup 承接，避免抢占昂贵的 GPU 节点资源。

## 扩容指标选择：排队深度优于 GPU 利用率

用传统 GPU 利用率驱动推理扩容很容易踩空。大模型推理分为 prefill 与 decode 两个截然不同的阶段：prefill 吃满计算单元，而 decode 受显存带宽制约，小批量并发下算力利用率往往偏低；等到利用率指标告警时，请求队列早已被打穿。

直接反映客户端体验的指标是每副本进行中请求数（`ongoing_requests`）、请求排队等待时长、KV Cache 占用率以及 TTFT 的 P95 分位。Ray Serve 原生扩缩器通过 `target_ongoing_requests` 与 `max_ongoing_requests` 联动，既能控制单副本的动态批处理规模，又能防止显存 KV Cache 溢出引发抢占重算：

```python
from ray import serve

@serve.deployment(
    ray_actor_options={"num_gpus": 1},
    max_ongoing_requests=16,
    graceful_shutdown_wait_loop_s=5.0,
    graceful_shutdown_timeout_s=90.0,
    autoscaling_config={
        "min_replicas": 1,
        "initial_replicas": 2,
        "max_replicas": 6,
        "target_ongoing_requests": 8,
        "lookback_window_s": 30,
        "upscale_delay_s": 10,
        "downscale_delay_s": 180,
        "metrics_interval_s": 10,
    },
)
class ChatDeployment:
    def __init__(self, engine):
        self.engine = engine

    async def __call__(self, request):
        payload = await request.json()
        prompt = payload["prompt"]
        max_tokens = min(int(payload.get("max_tokens", 512)), 2048)
        return await self.engine.generate(prompt, max_tokens=max_tokens)
```

缩容冷却期 `downscale_delay_s` 应当显著大于扩容延迟 `upscale_delay_s`。GPU 节点冷启动动辄数分钟，短时流量回落就立刻把节点退还云厂商，几分钟后流量反弹又得重新拉镜像加载权重，不仅延迟抖动剧烈，还会白白支付重复初始化开销。对于存在明确早晚高峰的线上服务，结合定时任务在高峰前 10 分钟主动抬升 `min_replicas`，比纯被动反应式扩容稳得多。

切忌直接拿 Kubernetes 原生 CPU HPA 去扩推理服务。分词和请求反序列化只产生零星 CPU 波动，显存 KV Cache 逼近上限时 CPU 占用反而可能很低，用 CPU 指标扩缩要么在队列积压时毫无反应，要么把请求分散到一堆未吃满批处理的副本上。

`target_ongoing_requests` 的合理取值要结合单副本连续批处理（continuous batching）压测曲线确定：设得过低会导致过早扩容拉高成本，设得过高则会拉长单副本内部等待并击穿 TTFT 的 P95 指标。当并发继续攀升触及 `max_ongoing_requests` 时，Ray Serve 路由器会暂缓向该副本派发新请求，避免显存换出（swapping）引发所有在途请求集体雪崩。

## 探针周期、优雅停机对齐与冷启动优化

GPU 推理节点扩容最慢的环节往往集中在数十 GB 模型权重的拉取加载、显存分配与 CUDA Graph 编译预热，Kubernetes 调度本身只占几秒。如果探针与停机宽限期没有按真实耗时严丝合缝地对齐，扩缩容过程会不断出现启动循环重启或流式回答被拦腰截断。

### 探针与停机宽限期的计算公式

给 GPU Worker 和 Serve Proxy 配置探针时，应当把启动阶段、流量接入阶段与缩容排空阶段分别用三条不等式锁死：

```yaml
spec:
  terminationGracePeriodSeconds: 120
  containers:
    - name: ray-worker
      startupProbe:
        httpGet:
          path: /-/healthz
          port: 8000
        periodSeconds: 10
        failureThreshold: 36     # 36 * 10s = 360s，覆盖冷启动镜像与权重加载
      readinessProbe:
        httpGet:
          path: /-/healthz
          port: 8000
        periodSeconds: 5
        failureThreshold: 3
      livenessProbe:
        httpGet:
          path: /api/local_raylet_healthz
          port: 52365
        periodSeconds: 15
        failureThreshold: 4
```

两条核心计算公式决定了上线后会不会无故杀进程。启动窗口必须满足 `startupProbe.failureThreshold × startupProbe.periodSeconds >= 最长镜像加载 + 权重初始化 + CUDA 预热耗时`；在 `startupProbe` 通过前，kubelet 不会触发 `livenessProbe` 和 `readinessProbe`，从而避免 40GB 模型刚加载到一半就被存活探针判定超时重启。

停机排空窗口要满足 `terminationGracePeriodSeconds >= graceful_shutdown_wait_loop_s + graceful_shutdown_timeout_s + 20s 缓冲`。缩容时 Serve Proxy 先摘除路由并等 `graceful_shutdown_wait_loop_s`（5 秒），再等最长 90 秒排空在途 SSE 流；若 Pod 沿用默认 30 秒，kubelet 会直接发 `SIGKILL` 打断流式响应。

探针路径的分工不能混用。Ray Serve 在 `8000` 端口暴露的 `/-/healthz` 与 `/-/routes` 共用同一套流量就绪与排空检查逻辑：模型尚未就绪、节点上暂未调度副本，或 Proxy 进入优雅排空阶段时都会返回 503，因此只适合放到 `startupProbe` 与 `readinessProbe` 里控制流量接入与摘除。`livenessProbe` 则应指向 `52365` 端口的本地 raylet 健康检查 `/api/local_raylet_healthz`，只判断 Ray Worker 节点进程是否存活，避免缩容排空或无副本时因 503 导致 kubelet 误杀重启。

冷启动提速要从镜像与权重解耦下手：基础镜像只保留固定版本的 CUDA、Ray 与推理引擎，模型文件放到节点本地 NVMe 缓存盘、高速只读共享卷或通过带哈希校验的 initContainer 从同可用区对象存储并发拉取；节点池侧则保留少量低配或预热镜像的缓冲 GPU 节点，能把三层扩容总耗时从五六分钟压到一分钟以内。

此外要区分单卡副本与多机张量并行部署。跨机张量并行需要 gang scheduling 与高速 RDMA 互联，最小伸缩粒度变成整组节点，不能按单副本细粒度增减；这类大参数模型通常更适合保留固定常驻资源并配合前置队列削峰，不宜做频繁细粒度扩缩。

### 缩容顺序协调与节点驱逐保护

三层缩容必须严格沿着“先 Serve 副本、再 Ray Worker、最后物理 GPU 节点”的顺序逐级回收。当流量下降超过 `downscale_delay_s`，Ray Serve 先把多余 Actor 排空并销毁；随后 Ray Autoscaler 观察到某个 GPU Worker 空闲时长超过 `idleTimeoutSeconds`，主动缩减 `workerGroup` 副本删除对应 Pod；待节点上不再运行业务 Pod，节点池控制器才将空闲 GPU 云主机退还。

如果集群启用了 Karpenter 激进碎片整理（consolidation）或 Cluster Autoscaler 自动重平衡，底层节点控制器有可能绕过 Ray 直接驱逐仍在处理流式请求的 Worker Pod。对此需要给运行中的 GPU Worker 加上 `karpenter.sh/do-not-disrupt: "true"` 注解或配置合理的 PodDisruptionBudget，确保节点回收只发生在 Ray 主动释放空闲 Worker 之后。

## 真实排障路径与升级协调

三层链路中任意一环卡住，在外部看来都只是请求排队变慢。排查时按“先看 Ray 内部资源诉求，再看 K8s 资源对象事件”的顺序能最快定位卡点。

### ray status 与 kubectl describe 输出解读

进入 head Pod 执行 `ray status` 可以直接看到 Ray Autoscaler 当前是否识别到了挂起的 GPU 需求（本地集群压测故障演练示例输出）：

```text
$ HEAD_POD=$(kubectl get pod -l ray.io/node-type=head -o jsonpath='{.items[0].metadata.name}')
$ kubectl exec -it "$HEAD_POD" -- ray status
======== Autoscaler status: 2026-06-04 14:12:08 ========
Node status
--------------------------------------------------------
Active:
 1 head-node
 2 gpu-workers
Pending:
 192.168.42.18, Type: gpu-workers, Status: updating / creating pod

Resources
--------------------------------------------------------
Usage:
 16.0/16.0 CPU
 2.0/2.0 GPU
Demands:
 {'GPU': 1.0}: 2+ pending placement
```

如果 `Demands` 里已经出现 `{'GPU': 1.0}: 2+ pending placement`，却迟迟没有新节点进入 `Active`，接着执行 `kubectl describe rayservice llm-serving` 和 `kubectl describe pod -l ray.io/group=gpu-workers` 追查 K8s 事件：

```text
Events:
  Type     Reason             Age   From                Message
  ----     ------             ----  ----                -------
  Warning  FailedScheduling   92s   default-scheduler   0/5 nodes are available: 5 Insufficient nvidia.com/gpu.
  Normal   TriggeredScaleUp   85s   cluster-autoscaler  pod triggered scale-up: [{gpu-nodegroup-a100 2->4 (max: 6)}]
  Warning  FailedMount        18s   kubelet             MountVolume.SetUp failed for volume "model-weights": timeout
```

把高频线上症状与对应的排障路径汇总成一张速查表，遇到告警时可以直接对号入座：

| 故障现象 | 常见根因 | 首选诊断命令 | 修复动作 |
| --- | --- | --- | --- |
| Serve 队列堆积但无新 Worker Pod | `workerGroup.maxReplicas` 低于 Serve `max_replicas` 或未开 `enableInTreeAutoscaling` | `ray status` 查看 `Demands` 与 `Pending` | 对齐两层上限并确认仅由 Ray Autoscaler 控制副本 |
| Worker Pod 启动 1 分钟后反复重启 | 缺少 `startupProbe` 或加载窗口小于权重加载耗时 | `kubectl describe pod` 查 `Liveness probe failed` | 调大 `startupProbe` 阈值并将权重切至本地/高速缓存 |
| 缩容时客户端频繁收到 `connection reset` | `terminationGracePeriodSeconds` 小于 Serve 优雅停机超时 | 查看 Proxy 日志与 Pod `Termination` 事件 | 按公式放大 Pod 宽限期并延长 `downscale_delay_s` |
| 副本数每隔一两分钟反复上下抖动 | `downscale_delay_s` 过短或外挂 HPA 与 Ray Autoscaler 冲突 | `kubectl get hpa` 与 `ray status` 对照 | 移除重复 HPA，拉长 `downscale_delay_s` 与观测窗口 |

### 升级策略与 head 高可用边界

修改 `RayService` 配置前必须分清两条升级路径。只改动 `serveConfigV2` 里的应用参数或副本阈值时，KubeRay 会原地滚动更新运行中的 Ray Serve Deployment，不重建底层集群；改动 `rayClusterConfig` 中的镜像、Ray 版本或 GPU 资源规格时，则按 `upgradeStrategy` 触发 `NewCluster` 蓝绿切换，先拉起整套新集群并待 Serve 路由全部就绪后再把 Service 流量切过去。

如果底层已经接入 Gateway API 且开启特性门控，还可以使用 `NewClusterWithIncrementalUpgrade` 按权重灰度切流。无论采用全量切换还是灰度放量，GPU 节点池都要提前预留出应对双倍临时副本的配额余量，并在发布前核对镜像内置 Ray 版本与 CRD 声明完全一致。

监控大盘不能只盯节点数和 GPU 利用率，必须把 Serve 队列等待时长、TTFT P95、单副本进行中请求数、Ray Worker 驱逐次数以及缩容中断率一并纳入告警。针对 head 节点单点故障，镜像和业务代码一律通过 Operator 生成的 Service 域名寻址，关键业务则在多集群网关层做好主备流量切换。先把基础常驻副本守住日常底盘，再用排队指标逐层联动扩缩容并压短冷启动耗时，才是推理服务在延迟 SLO 与 GPU 账单之间最稳健的平衡点。

## 参考文档

- [Ray Documentation — KubeRay Autoscaling](https://docs.ray.io/en/latest/kuberay/user-guides/configuring-autoscaling.html)
- [Ray Documentation — Deploy Ray Serve Applications](https://docs.ray.io/en/latest/kuberay/user-guides/rayservice.html)
- [Ray Documentation — Ray Serve Autoscaling](https://docs.ray.io/en/latest/serve/autoscaling-guide.html)
- [Kubernetes Documentation — Horizontal Pod Autoscaling](https://kubernetes.io/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/)
- [Anyscale Blog — Introducing KubeRay v1.4](https://www.anyscale.com/blog/kuberay-v1-4)
