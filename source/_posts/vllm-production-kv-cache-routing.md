---
title: "vLLM 生产化：多副本、KV Cache 与路由"
date: 2025-04-23 23:13:00
description: "结合分页注意力、前缀缓存与排队指标，讨论多副本推理服务中的路由策略、限流方法和首令牌延迟的排查思路。"
categories:
  - AI 工程
tags:
  - vLLM
  - 推理
cover: /img/covers/vllm-production-kv-cache-routing.svg
---

单副本跑 vLLM 做演示很顺，扩成多个副本挂到负载均衡后面之后，P95 首 Token 延迟有时反而比单副本更差。常见原因有两个：轮询把共享长系统提示的请求分散到不同副本，前缀缓存几乎全失效；大请求随机落到某个副本上排队，其他副本却在空闲。推理服务的路由和普通无状态 Web 服务差别很大。

<!-- more -->

## PagedAttention 与启动参数

vLLM 的核心是 PagedAttention：把 KV Cache 切成固定大小的块，用类似操作系统页表的方式给每条序列映射物理块，不再要求连续大块显存。这让显存利用率大幅提高，也支撑了连续批处理：调度器每一步检查队列，把新请求的 prefill 和已有请求的 decode 拼进同一个批次，完成的序列立即释放块并让出位置。

理解机制之后，启动参数的含义就清楚了。`gpu_memory_utilization` 决定 vLLM 可以占用多少显卡显存来做权重加载和 KV 块池，默认在 0.9 左右，留得太满会让 CUDA 运行时和临时缓冲没有余地，一般设 0.85 到 0.92；`max_model_len` 限定单条请求最大长度；`max_num_seqs` 控制同时在跑的序列数；`max_num_batched_tokens` 影响单步处理的 token 预算。前缀缓存对共享前缀的请求复用已经算好的 KV 块，在 V0 引擎里要通过 `--enable-prefix-caching` 打开。

版本差异值得留意：从 v0.8.0 起，vLLM 默认启用 V1 引擎，V1 里 chunked prefill 始终开启、前缀缓存默认打开，原生支持 `--enable-chunked-prefill`；如果显式关闭它（`--no-enable-chunked-prefill`），或传入 `--num-scheduler-steps > 1` 这类 V0 专有参数，才会触发回退到旧引擎。还有一个明显区别是抢占后的处理：V0 可以把被抢占请求的 KV 换出到 CPU 内存再换入，V1 已弃用这条路径，显存不足时被抢占的请求通常需要重新 prefill。无论哪个版本，KV 块池耗尽都会在指标上表现为等待请求数上升、P95 延迟尖刺。所以扩容决策不能只看 GPU 利用率，那个指标在负载上来后经常长期接近 100%，但实际早就开始在排队了。

## 多副本路由：别再用纯轮询

多副本部署时，路由至少要回答两个问题：请求应该发给哪个模型副本组，以及组内选哪个实例。第一个问题按模型名、LoRA 适配器或租户版本路由即可；第二个问题才是推理服务特有的部分。

最差的策略是纯轮询。它既不感知副本当前队列长度，也会破坏前缀缓存。更好的做法是给每个副本维护两个实时状态：等待队列长度和 KV 使用率，同时计算请求的“前缀指纹”：对系统提示、工具 schema 和前若干轮历史做分词后的 token 序列哈希，或者直接使用会话 ID。注意哈希要基于 tokenizer 输出的 token id，而不是原始字符串，否则空格、模板差异会让相同语义的前缀算出不同指纹。路由时优先把相同前缀的请求送往同一副本，但必须加一条保护：如果目标副本排队数超过阈值，就顺延到当前最空闲的副本，接受一次缓存未命中，避免热点副本被钉死。缩容或副本重启时，一致性哈希环会自动把流量移走，不会出现粘性会话指向已下线实例的问题。

一段简化的路由器逻辑说明了取舍：

```python
import hashlib

def pick_replica(replicas, prefix_key, queue_limit=8):
    ring_pos = int(hashlib.md5(prefix_key.encode()).hexdigest(), 16)
    ordered = sorted(
        replicas,
        key=lambda r: (r.ring_point - ring_pos) % (1 << 128),
    )
    for r in ordered:
        # 先在前缀命中的副本里找；排队过长就放弃局部性
        if r.healthy and r.waiting < queue_limit:
            return r
    healthy = [r for r in replicas if r.healthy]
    return min(healthy, key=lambda r: r.waiting)
```

哈希算法本身次要，要守住的是“局部性优先、负载兜底”的顺序，以及路由器定期从副本拉取队列状态，不能靠连接数近似。另一个容易忽略的细节是前缀指纹与副本配置的一致性：如果不同副本使用的聊天模板、分词器版本或工具序列化顺序不一致，同一段文本可能对应不同的 token 序列，命中率会莫名其妙地低，排查时先把模板和序列化固定并校验。

## 用指标拆解首 Token 延迟

vLLM 默认暴露 Prometheus 格式的 `/metrics`，不同版本的指标名可能有细微差异，这几个名称在 0.8.x 版本里可用。定位首 Token 延迟时，把 TTFT 拆成“排队时间 + prefill 时间 + 调度开销”三段来看：

```promql
# 按模型看 P95 首 Token 延迟
histogram_quantile(0.95,
  sum by (le, model_name)
  (rate(vllm:time_to_first_token_seconds_bucket[5m])))

# 等待队列和 KV 使用率，判断是容量问题还是排队问题
sum by (model_name) (vllm:num_requests_waiting)
avg by (model_name) (vllm:gpu_cache_usage_perc)
```

V1 引擎还暴露了 `vllm:gpu_prefix_cache_queries` 与 `vllm:gpu_prefix_cache_hits` 两个计数器，在 Prometheus 里通常以 `_total` 结尾，两者相除就是最近几分钟的前缀缓存命中率（按 token 数计）。几个典型组合：TTFT 高、等待队列持续增长、KV 使用率高，说明副本容量不足或长输出把批次占满了，需要扩容或限流；TTFT 高但队列不长，常常是新增了超长 prompt 或前缀缓存失效，观察 prefill 耗时和缓存命中率；TPOT（每输出 token 时间）突然变高而 TTFT 正常，可能是 decode 批次过大、显存碎片触发抢占，或者某个副本出现卡间通信问题。把 `vllm:request_prefill_time_seconds`、`vllm:request_decode_time_seconds` 和 `vllm:request_queue_time_seconds` 一起看，比只盯一个 P99 有用得多。

## 限流、排队与扩缩容

推理服务必须做准入控制。常见做法是在路由层限制每个租户的并发请求数和在途 token 预算，并设置最大排队等待时间；超过等待上限直接返回 429 或 503 并带 `Retry-After`，别让请求无限堆积。交互类请求和离线批处理最好分池或分配不同优先级，否则一个批量导入任务就能把在线对话拖垮。客户端重试要加抖动，并限制次数，防止雪崩时把队列彻底打满。

自动扩缩容也容易出问题。基于 GPU 利用率的 HPA 在推理场景基本失效：高负载时 Utilization 一直很高，低负载时一个请求也能让它看起来不低。更可靠的是基于自定义指标，比如每副本等待请求数或队列等待时间，用 KEDA 或 Prometheus Adapter 触发扩容。扩容慢也是现实，模型权重从对象存储加载可能要几十秒到几分钟，节点上提前缓存镜像和权重、设置足够的启动探针等待时间非常必要；缩容则要设置优雅退出时间，让长输出请求有机会完成，避免客户端流被硬切断。

客户端中断请求时，还要确认服务端能及时取消生成。部分客户端直接断开连接，在旧版本或某些代理配置下，服务端可能还会把剩余 token 跑完，白白占用批处理槽位。把请求取消、超时和日志关联打通，再配合每副本的 `max_num_seqs`，才能让 KV Cache 的显存花在有价值的请求上。

## 参考文档

- [vLLM Blog — vLLM V1: A Major Upgrade to vLLM's Core Architecture](https://vllm.ai/blog/2025-01-27-v1-alpha-release)
- [vLLM Docs — Automatic Prefix Caching](https://docs.vllm.ai/en/v0.8.4/features/automatic_prefix_caching.html)
- [vLLM Docs — Production Metrics](https://docs.vllm.ai/en/v0.8.4/serving/metrics.html)
- [Efficient Memory Management for Large Language Model Serving with PagedAttention](https://arxiv.org/abs/2309.06180)
- [Prometheus Docs — Query Functions (histogram_quantile)](https://prometheus.io/docs/prometheus/latest/querying/functions/#histogram_quantile)
