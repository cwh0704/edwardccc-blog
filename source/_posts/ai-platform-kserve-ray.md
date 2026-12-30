---
title: "Kubernetes 上的 AI 平台：KServe 与 Ray"
date: 2025-06-04 22:33:00
description: "对比声明式模型服务与分布式 Python 编排两种方案，梳理各自常见的部署模式、扩缩容机制、流量治理和选型边界。"
categories:
  - 云原生
tags:
  - KServe
  - Ray
  - Kubernetes
cover: /img/covers/ai-platform-kserve-ray.svg
---

KServe 与 Ray Serve 的职责有交集，但侧重点不同：前者提供标准化模型部署接口与灰度流量管理，后者用于 Python 流水线、批推理和分布式算力调度。选型需先界定模型服务与分布式计算的边界，再评估单独采用或组合部署。

<!-- more -->

## KServe：面向模型服务的声明式接口

KServe 的核心是一个 Kubernetes CRD：InferenceService。用户声明模型格式、存储位置、资源需求和副本范围，控制器负责拉起底层工作负载并暴露统一的推理接口。它支持 V1 和 V2（Open Inference Protocol）两种推理协议，内置或社区维护了常见框架的 serving runtime，比如 sklearn、PyTorch、Triton，以及在大模型场景下常用的 HuggingFace 与 vLLM 运行时。

一个 InferenceService 可以组合 predictor、transformer 和 explainer：predictor 加载模型做推理，transformer 做前后处理，explainer 做解释。对大模型场景，transformer 不是必选项，多一跳就多一次延迟和一份资源。

部署模式主要分两类。Serverless 模式基于 Knative 和 Istio，支持缩容到零，并按请求并发或每秒请求数自动扩缩容，适合流量稀疏的 CPU 小模型；代价是冷启动和网络链路的复杂性，大模型从存储拉权重动辄几十秒，缩到零几乎不可接受。

RawDeployment 模式直接创建 Deployment、Service、Ingress 或 Gateway API 路由以及 HPA，不依赖 Knative，排障直观，GPU 模型和长连接流式推理一般选这个模式，并设置最小副本数大于零。RawDeployment 下 HPA 原生支持的指标是 CPU 和内存，对 GPU 推理不太够用，社区通常通过 KEDA 接入自定义指标；KServe 较新的版本已经支持用 KEDA 按 vLLM 的排队请求数、运行中请求数等指标扩缩容。

RawDeployment 模式的配置大致是这样：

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

流量治理方面需要区分模式。Serverless 模式下可以用 `canaryTrafficPercent` 在 Knative 修订版本之间按比例切流；RawDeployment 下这个字段不会自动拆分流量，常见的做法是用 InferenceGraph 的 Splitter 节点按权重分发到两个 InferenceService，权重之和为 100，或者在前置网关做分流。

InferenceGraph 还能把 Sequence、Switch、Ensemble 等路由组成多模型流水线，适合检索、分类、生成这样的组合场景。配合存储里的不可变版本路径，回滚只需要改存储版本或镜像。

`storageUri` 由存储初始化容器在 Pod 启动时拉取，大模型每次重建都重新下载既慢又浪费带宽，生产里更稳妥的是节点本地缓存、共享 PVC 或提前预热，较新版本的 KServe 提供了 LocalModelCache 一类机制配合节点代理做本地缓存，再配合节点亲和性让副本落到已有权重的节点。

大模型还把 KServe 推向了一些新能力：v0.15 开始支持跨节点多 GPU 推理，通过 predictor 的 `workerSpec` 配置张量并行和流水线并行；也支持把 KV Cache 卸载到共享缓存层，以及用 KEDA 根据推理服务的自定义指标扩缩容。这些能力仍在快速演进，升级前要核对 CRD 版本和运行时镜像。

## Ray：把 Python 流水线和分布式算力放在一起

Ray 解决的是另一类问题：把一堆 Python 任务和 Actor 分布到多台机器上执行。KubeRay 把 Ray 带进 Kubernetes，提供 RayCluster、RayJob 和 RayService 三种资源：RayCluster 管节点组成和自动伸缩，RayJob 提交一次性批任务，RayService 用于在线服务，把 Ray Serve 应用和集群一起管理。

Ray Serve 的 Deployment 用 Python 类描述，直接声明副本数、GPU 需求和请求路由；多个 Deployment 可以通过 DeploymentHandle 组合成多阶段流水线，比如预处理、检索、重排、生成、后处理都放在同一个应用内，中间数据走对象存储而不是多次 HTTP 跳转。它还支持 `@serve.batch` 做请求合批，对 embedding、重排这类能批处理的小模型很有效，使用时要把函数写成异步并设置最大批大小与等待时间。

自动扩缩容按副本的 ongoing requests 指标调整，可以配置最小副本数为 0 实现缩容到零，但冷启动延迟会明显上升；队列超过 `max_queued_requests` 时会触发背压，HTTP 入口默认返回 503。Ray Serve 侧的部署定义很直接：

```python
from ray import serve
from ray.serve.handle import DeploymentHandle
from starlette.requests import Request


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

    async def __call__(self, request: Request) -> str:
        payload = await request.json()
        prompt = payload["prompt"].strip()
        return await self.generator.generate.remote(prompt)


app = Pipeline.bind(Generator.bind("/models/demo"))
```

离线批推理是 Ray 的另一强项。Ray Data 可以从 Parquet、对象存储读取数据，用 `map_batches` 把数据分批送给 GPU Actor 池做推理，自动跨节点分布并施加背压，适合向量化重建、大规模标注、离线评测这类任务。

代价是运维复杂度：Ray 集群的 head 节点是控制面，需要稳定部署并做好监控；多机 GPU 训练或张量推理通常需要 placement group 做成组调度，避免资源碎片导致任务永远起不来；集群启动和自动扩容有分钟级延迟，不适合作为毫秒级弹性伸缩的唯一手段。Ray 版本与 KubeRay operator 版本也有兼容矩阵，升级前要对齐，Ray Serve 的配置一般通过 `serve build` 生成 `serveConfigV2` 嵌入 RayService。

## 两者的分工与组合

两者的接口、扩缩容方式与运维依赖可按同一维度对照：

| 维度 | KServe | Ray Serve |
| --- | --- | --- |
| 使用方式 | Kubernetes CRD 声明式 | Python 代码式 |
| 强项 | 标准推理协议、多框架运行时、版本与流量拆分 | 多阶段流水线、请求合批、分布式批处理 |
| 扩缩容 | Serverless 用 Knative KPA；RawDeployment 用 HPA/KEDA | 按 ongoing requests 扩缩，可配 min_replicas=0 |
| 缩容到零 | 仅 Serverless 模式支持，冷启动明显 | 可配但冷启动更慢 |
| 离线批处理 | 不是核心场景 | Ray Data / RayJob 很成熟 |
| 运维负担 | 依赖 Knative/Istio 时会变重 | 需维护 Ray 集群、head 与版本兼容 |

若需为若干模型提供统一推理入口、标准协议和灰度发布，可选择 KServe 的声明式模型；若业务包含多步 Python 编排，或同一套逻辑同时用于在线服务和离线批处理，可选择 Ray Serve。两者也可以组合：以 KServe 或统一的模型网关作为对外推理入口，Ray 负责复杂流水线和离线作业；模型仓库统一放在对象存储，路径带模型名和版本号，推理网关负责按模型名路由、鉴权和配额。

2025 年社区也在 Gateway API 之上探索推理网关扩展，用来做模型感知的路由和限流，但还在早期，接入时不必等标准化，先把内部网关的模型路由和租户配额做扎实。另外，KServe 的多机推理、KV Cache 卸载和 Ray Serve 的编排能力有重叠，做架构图时要明确谁是请求入口、谁负责模型副本生命周期、谁做队列和批处理，避免两套调度系统同时管同一批 GPU。

## 缩容、扩缩容指标与基础设施开销

把 Serverless 缩容到零用在 GPU 大模型上是最常见的错误：冷启动期间请求超时，重试又把刚起来的副本压垮，这类服务应当保留最小副本并做好预热。扩缩容指标也容易选错，直接用 CPU 利用率扩缩 GPU 模型副本基本测不准真实压力，应该以并发请求数、队列长度或首 token 延迟为目标，RawDeployment 下通过 KEDA 接入这些外部指标。

Knative 与 Istio 的 sidecar 会增加内存和网络开销，小模型部署应分别记录业务与基础设施的资源用量。KServe transformer 增加处理与转发阶段；延迟和 GPU 用量取决于部署位置、是否使用 GPU 及处理逻辑，不能由多一跳直接推导倍数。前后处理是否拆分，应比较隔离需求、扩容方式和实测开销。

Ray 一侧的问题集中在集群和资源管理：dashboard 和 head 端口如果暴露过宽会有安全风险，必须做网络隔离；对象存储用量和 worker OOM 要有监控，避免节点被驱逐拖垮整个应用；大量小对象在 Ray 的 object store 里可能触发 spilling，批推理时尽量按大块数据传递。模型版本管理和扩缩容策略也要配套，旧版本权重不能一直占着盘和显存，灰度期间两个版本的副本数要分别计入容量规划，回滚路径要提前演练。

## 参考文档

- [Inference Graph — KServe Documentation](https://kserve.github.io/website/docs/concepts/resources/inferencegraph)
- [Autoscaling with KEDA — KServe Documentation](https://kserve.github.io/website/docs/model-serving/predictive-inference/autoscaling/keda-autoscaler)
- [Advanced Ray Serve Autoscaling — Ray Documentation](https://docs.ray.io/en/latest/serve/advanced-guides/advanced-autoscaling.html)
- [Ray Serve Fault Tolerance — Ray Documentation](https://docs.ray.io/en/latest/serve/production-guide/fault-tolerance.html)
- [Announcing Native LLM APIs in Ray Data and Ray Serve — Anyscale Blog](https://www.anyscale.com/blog/llm-apis-ray-data-serve)
