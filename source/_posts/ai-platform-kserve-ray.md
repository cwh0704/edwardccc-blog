---
title: "Kubernetes 上的 AI 平台：KServe 与 Ray"
date: 2025-06-04 22:33:00
description: "对比声明式模型服务与分布式编程编排两种方案，梳理各自常见的部署模式、扩缩容机制、流量治理和选型边界。"
categories:
  - 云原生
tags:
  - KServe
  - Ray
  - Kubernetes
cover: /img/covers/ai-platform-kserve-ray.svg
---

平台组在讨论 AI 推理底座时，两拨人分别提议 KServe 和 Ray Serve：一拨看重标准化的模型部署接口和灰度流量管理，另一拨看重 Python 灵活编排、批推理和分布式算力调度。争论了一阵之后我们发现，这俩并不是同一层的东西，把它们当成二选一本身就有问题。合适的做法是先分清“模型服务”和“分布式计算”各自的职责，再决定哪些场景用哪个。

<!-- more -->

## KServe：面向模型服务的声明式接口

KServe 的核心是一个 Kubernetes CRD：InferenceService。用户声明模型格式、存储位置、资源需求和副本范围，控制器负责拉起底层工作负载并暴露统一的推理接口。它支持 V1 和 V2 两种推理协议，内置或社区提供了常见框架的 serving runtime，比如 sklearn、PyTorch、Triton 以及面向大模型的 vLLM 运行时。一个 InferenceService 还可以组合 predictor、transformer 和 explainer：predictor 负责加载模型做推理，transformer 做前后处理，explainer 做解释；对大模型场景，transformer 不是必选项，多一跳就多一次延迟和一份资源。

部署模式主要分两类。Serverless 模式基于 Knative 和 Istio，支持缩容到零，并按请求并发自动扩缩容，适合流量稀疏的 CPU 小模型；代价是冷启动和网络链路的复杂性，大模型从存储拉权重动辄几十秒，缩到零几乎不可接受。RawDeployment 模式直接创建 Deployment，用 HPA 或 KEDA 扩缩容，依赖少、排障直观，GPU 模型和长连接流式推理一般选这个模式，并设置最小副本数大于零。下面是一个 RawDeployment 的配置示例：

```yaml
apiVersion: serving.kserve.io/v1beta1
kind: InferenceService
metadata:
  name: intent-classifier
  namespace: ai-serving
  annotations:
    serving.kserve.io/deploymentMode: RawDeployment
spec:
  predictor:
    minReplicas: 1
    maxReplicas: 4
    model:
      modelFormat:
        name: sklearn
      storageUri: s3://models/intent-classifier/v3
      resources:
        requests:
          cpu: "500m"
          memory: 1Gi
        limits:
          cpu: "2"
          memory: 2Gi
```

流量治理方面，KServe 能通过模型版本或 InferenceGraph 做权重拆分，实现灰度发布和 A/B 对比；配合存储里的不可变版本路径，回滚只需要改镜像或存储版本。需要注意的是，`storageUri` 由存储初始化容器在 Pod 启动时拉取，大模型每次重建都重新下载既慢又浪费带宽，生产里更稳妥的是节点本地缓存、共享 PVC 或提前预热，再配合节点亲和性让副本落到已有权重的节点。

## Ray：把 Python 流水线和分布式算力放在一起

Ray 解决的是另一类问题：把一堆 Python 任务和 Actor 分布到多台机器上执行。KubeRay 把 Ray 带进 Kubernetes，提供 RayCluster、RayJob 和 RayService 三种资源：RayCluster 管节点组成和自动伸缩，RayJob 提交一次性批任务，RayService 用于在线服务，把 Ray Serve 应用和集群一起管理。

Ray Serve 的 Deployment 用 Python 类描述，直接声明副本数、GPU 需求和请求路由；多个 Deployment 可以通过 DeploymentHandle 组合成多阶段流水线，比如预处理、检索、重排、生成、后处理都放在同一个应用内，中间数据走对象存储而不是多次 HTTP 跳转。它还支持 `@serve.batch` 做请求合批，对 embedding、重排这类能批处理的小模型很有效。示例代码如下：

```python
from ray import serve
from ray.serve.handle import DeploymentHandle


@serve.deployment(num_replicas=2, ray_actor_options={"num_gpus": 1})
class Generator:
    def __init__(self, model_path: str):
        self.model_path = model_path

    async def generate(self, prompt: str) -> str:
        # 实际项目里在这里加载模型并调用推理引擎
        return f"generated: {prompt[:32]}"


@serve.deployment
class Pipeline:
    def __init__(self, generator: DeploymentHandle):
        self.generator = generator

    async def __call__(self, request: dict) -> str:
        prompt = request["prompt"].strip()
        return await self.generator.generate.remote(prompt)


app = Pipeline.bind(Generator.bind("/models/demo"))
```

离线批推理是 Ray 的另一强项。Ray Data 可以从 Parquet、对象存储读取数据，用 `map_batches` 把数据分批送给 GPU Actor 池做推理，自动跨节点分布和背压，适合向量化重建、大规模标注、离线评测这类任务。代价是运维复杂度：Ray 集群的 head 节点是控制面，需要稳定部署并做好监控；多机 GPU 训练或张量推理通常需要 placement group 做成组调度，避免资源碎片导致任务永远起不来；集群启动和自动扩容有分钟级延迟，不适合作为毫秒级弹性伸缩的唯一手段。Ray 版本与 KubeRay operator 版本也有兼容矩阵，升级前要对齐。

## 怎么选、怎么组合

把两者放在一张表里对比会更清楚：

| 维度 | KServe | Ray Serve |
| --- | --- | --- |
| 使用方式 | Kubernetes CRD 声明式 | Python 代码式 |
| 强项 | 标准推理协议、多框架运行时、版本与流量拆分 | 多阶段流水线、请求合批、分布式批处理 |
| 扩缩容 | Knative KPA 或 HPA/KEDA | Ray Serve 副本自动扩缩与集群自动伸缩 |
| 缩容到零 | Serverless 模式支持，冷启动明显 | 可配但冷启动更慢 |
| 离线批处理 | 不是核心场景 | Ray Data / RayJob 很成熟 |
| 运维负担 | 依赖 Knative/Istio 时会变重 | 需维护 Ray 集群、head 与版本兼容 |

我的落地建议是：如果只是给若干模型提供统一的推理入口、需要标准协议和灰度发布，KServe 的声明式模型很省心；如果业务逻辑是多步 Python 编排，或者同一套逻辑既要在线跑又要离线批量跑，Ray Serve 更顺手。两者也可以组合：以 KServe 或统一的模型网关作为对外推理入口，Ray 负责复杂流水线和离线作业；模型仓库统一放在对象存储，路径带模型名和版本号，推理网关负责按模型名路由、鉴权和配额。2025 年社区也在 Gateway API 之上探索推理网关扩展，用来做模型感知的路由和限流，但还在早期，落地时不必等标准化，先把内部网关的模型路由和租户配额做扎实。

## 常见坑点

第一，把 Serverless 缩容到零用在 GPU 大模型上，冷启动期间请求超时、重试又把冷启动副本压垮，这类服务应当保留最小副本并做好预热。第二，直接用 CPU 利用率扩缩容 GPU 模型副本，基本测不准真实压力，应该以并发请求数、队列长度或首 token 延迟为目标。第三，Knative 和 Istio 的 sidecar 会带来额外的内存和网络开销，小模型场景很容易被基础设施吃掉资源，评估时要把这部分算进去。第四，KServe 的 transformer 会把请求转发一次，延迟和 GPU 利用率都可能翻倍，能放进 predictor 的前后处理就别拆出去。第五，Ray 集群的 dashboard 和 head 端口如果暴露过宽会有安全风险，必须做网络隔离；同时监控对象存储用量和 worker OOM，避免节点被驱逐拖垮整个应用。最后，模型版本管理和扩缩容策略要配套，别让旧版本权重一直占着盘和显存。
