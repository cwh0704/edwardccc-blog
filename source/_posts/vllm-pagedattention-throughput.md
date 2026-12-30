---
title: "vLLM 推理服务入门：PagedAttention 与吞吐"
date: 2024-05-23 22:30:00
description: "从缓存碎片讲起，解释分页注意力、连续批处理与张量并行，给出 vLLM 部署参数、首字延迟和吞吐压测方法，并总结显存与长上下文的常见问题。"
categories:
  - AI 工程
tags:
  - vLLM
  - 推理
cover: /img/covers/vllm-pagedattention-throughput.svg
---

压测 vLLM 时常见的一个现象是：并发刚开几个，`nvidia-smi` 里的 GPU 利用率看着不低，但每路输出速度只有单请求时的三分之一；启动日志里 GPU blocks 早已占满，新请求在等待队列里排队，运行中的序列还会被抢占。要解释这个现象，得从 KV Cache 的分配方式和连续批处理说起，光记几个启动参数不够。

<!-- more -->

## KV Cache 为什么是瓶颈

自回归生成每产出一个 token，每层注意力都要把当前 token 的 Key 和 Value 缓存下来，供后续 token 计算注意力。它的体积和上下文长度成正比：`2 × 层数 × KV 头数 × head_dim × 序列长度 × 元素字节数`。以 Llama-2-13B 为例，40 层、40 个注意力头、head_dim 为 128、FP16 存储，每个 token 约 800 KiB；一条 4096 token 的序列就要约 3.1 GiB。

7B 模型单 token 约 512 KiB；采用 GQA 的 Llama-3-8B 只有 8 个 KV 头，单 token 降到 128 KiB 左右。模型权重可以多请求共享，KV Cache 却每条序列独享，所以高并发时它才是真正的容量瓶颈。

早期的推理服务按每条请求的最大长度一次性预留连续显存，比如最大支持 4096，就先划走约 3.1 GiB，哪怕用户只问了一两句，剩下的空间也暂时无法给别的请求用。这类做法下真正存放 token 状态的 KV 显存往往只占两三成，六到八成被内部碎片、超额预留和外部碎片浪费掉。

PagedAttention 借用了操作系统虚拟内存分页的思路：把 KV Cache 切成固定大小的 block，默认每个 block 存 16 个 token，可通过 `--block-size` 在 8、16、32 中调整，每条序列维护一张 block table，把逻辑块映射到物理块。块按需分配，只有最后一块可能不满；不同序列共享同一段前缀时，还可以用写时复制共享物理块。按需分块将内部碎片限制在最后一个块内，剩余显存可用于更多序列；实际批次大小仍需结合调度与请求长度评估。

block 大小是个取舍：小块内部碎片少，但 block table 和调度开销更大、GPU 并行度利用稍差；大块读写更高效，但短序列浪费明显，16 是多数负载下的平衡点。

vLLM 0.4 还提供了实验性的自动前缀缓存，用 `--enable-prefix-caching` 开启。它按整块哈希判断多个请求的前缀是否一致，命中后直接复用已有物理块，适合 system prompt 很长、多轮对话共享同一段前缀的场景。如果每次请求的前缀都在变，或者改动落在块中间，命中率会很低，反而增加哈希和查找开销，是否开启要看实际流量的前缀复用率。

## 连续批处理与张量并行

把显存省出来只是第一步，调度方式决定了吞吐能跑到多高。静态批处理把一组请求凑齐后一起跑，必须等批次里最长的序列结束才能换下一组，短请求会早早空转。连续批处理按每次解码迭代调度：某条序列生成完就立刻退出批次，等待队列里的新请求可以在下一个迭代加入，prefill 和 decode 交替进行。Prefill 阶段一次处理整个 prompt，是计算密集型；decode 阶段每步只生成一个 token，却要把全部权重读一遍，受显存带宽限制。

把多个 decode 序列放进同一批，就能摊薄权重读取成本，这也是 vLLM 吞吐明显高于朴素实现的原因。

并发与 prompt 长度增加时，单请求 TPOT（相邻输出 token 间隔）和首 token 延迟都可能上升。vLLM 0.4 默认优先安排 prefill，可缩短部分请求的首 token 等待，但长 prompt 会打断 decode，需要同时观察解码间隔与 GPU 调度。

0.4.2 起 chunked prefill 已经进入可测试阶段，通过 `--enable-chunked-prefill` 开启；开启后调度器优先安排 decode，再把 pending prefill 按 `--max-num-batched-tokens` 切成小块与 decode 混合执行。这个参数默认是 512，追求吞吐时一般要调到 2048 以上，调小会降低 TPOT 但拉高首 token 延迟，需要按业务更在意哪一头来权衡。

KV 显存不足时会发生抢占：正在运行的序列被换出到 CPU 内存（`--swap-space`，默认每卡 4 GiB），或者直接丢弃 KV、等显存空出来再重算 prefill。被抢占的序列延迟会突然拉高，重算还要额外消耗计算资源；如果监控里频繁出现抢占，先减并发、缩上下文或加显卡，继续调大队列解决不了问题。

单张卡装不下模型或吞吐不够时，可以用 `--tensor-parallel-size` 做张量并行。它按注意力头等维度把每层权重切分到多张 GPU，每层前向结束做一次 all-reduce；注意力头数必须能被并行数整除，采用 GQA 的模型还要留意 KV 头数较少，并行数过大时可能不适用或退化成复制。节点内依赖 NVLink 或高速 PCIe，跨机通信开销通常不划算，并行数不是越大越好，4 卡 PCIe 机器的通信开销可能把收益吃掉，优先在两卡之间切。

模型能放进单卡时，多部署几个副本往往比张量并行更划算，只有单卡装不下或单请求延迟不满足要求时才考虑切分。

## 参数怎么配

一个 14B 模型双卡部署的示例，参数名以 vLLM 0.4 阶段的 OpenAI 兼容服务入口为准：

```bash
python -m vllm.entrypoints.openai.api_server \
  --model /models/qwen1.5-14b-chat \
  --served-model-name qwen-chat \
  --tensor-parallel-size 2 \
  --dtype half \
  --max-model-len 8192 \
  --gpu-memory-utilization 0.90 \
  --max-num-seqs 64 \
  --swap-space 8 \
  --host 127.0.0.1 --port 8000
```

`--gpu-memory-utilization` 控制预留给权重、KV Cache 和激活的比例，默认 0.9。启动时 vLLM 会先做一次显存分析再分配固定数量的 block。调得太高容易在运行期被长 prompt 的激活峰值打爆，调得太低会浪费显存、减少并发，0.85 到 0.90 是常见起点。

`--max-model-len` 直接决定单条序列的 KV 上限和 block 需求，如果业务最长只需要 4K，就没必要设到模型支持的最大值；超过它的请求会被拒绝，它也会影响显存分析后能留出多少 KV 空间。`--max-num-seqs` 限制同时调度的序列数，默认 256，设太大会增加调度压力和 KV 碎片；`--swap-space` 是每张卡可用于换出 KV 的 CPU 内存，默认 4 GiB。

开启 chunked prefill 后，`--max-num-batched-tokens` 决定了每次迭代处理的 token 预算，在首 token 延迟和吞吐之间做取舍。

启动日志会打印 `# GPU blocks`，乘上每个 block 的 token 数，就能估算这份显存最多同时容纳多少 KV token。例如可用 block 有 4000 个、block 大小 16，总容量就是 64000 个 token；如果平均每条请求占 2000 个 token，理论上最多同时跑三十条左右。拿这个数和业务上下文长度一对照，就能预先判断该调 `max-model-len`、上张量并行还是加副本。

`--enforce-eager` 会关闭 CUDA Graph，显存紧张时能减少 Graph 占用，代价是部分场景解码速度变慢。

## 指标与压测

评估推理服务至少要看三个延迟口径：TTFT（请求发出到第一个 token，反映排队加 prefill）、TPOT（首 token 之后每个输出 token 的平均间隔，反映 decode 速度）和端到端延迟。吞吐则要区分总输出 token/s、总输入输出 token/s 与满足 SLO 的 goodput，即每秒有多少请求能在 TTFT 和 TPOT 阈值内完成。吞吐需要与尾延迟共同评估：超过显存容量后，排队、抢占和重算会增加 p99，新增并发未必转化为满足 SLO 的请求量。

压测一般做两轮。一轮固定并发，看不同并发下的延迟和吞吐曲线，找到吞吐不再明显增长的饱和点；另一轮按固定到达率发请求，更接近真实流量，能暴露排队导致的尾延迟。vLLM 仓库里的 `benchmark_serving.py` 走的是按请求到达率发压的模式，`--request-rate` 控制每秒请求数，设为 `inf` 时会尽快把请求发出去，参数和行为随版本有调整，跑之前先看 `--help`：

```bash
python benchmarks/benchmark_serving.py \
  --backend openai \
  --base-url http://127.0.0.1:8000 \
  --model qwen-chat \
  --dataset ./ShareGPT_V3_unfiltered_cleaned_split.json \
  --num-prompts 200 \
  --request-rate 8
```

数据集的输入输出长度分布最好换成自己业务的压测样本，公开对话数据往往偏短，测不出长 prompt 对 decode 的干扰，也测不出前缀复用带来的缓存收益。压测客户端本身别成为瓶颈，必要时开多个进程或放到另一台机器；每轮前先预热，让模型完成加载和 CUDA Graph 捕获。服务运行期间要看 Prometheus 指标，定位瓶颈在哪一段：

```promql
# 等待队列长度持续大于 0，说明并发或 KV 容量不足
vllm:num_requests_waiting

# KV Cache 使用率，长期贴近 1 会频繁触发抢占
vllm:gpu_cache_usage_perc

# 首 Token 延迟 P95；指标名在各版本间有调整，以 /metrics 实际输出为准
histogram_quantile(0.95, sum(rate(vllm:time_to_first_token_seconds_bucket[5m])) by (le))
```

除了上面几个指标，还可以看 `vllm:num_requests_running`、`vllm:num_requests_swapped`、`vllm:time_per_output_token_seconds` 和 `vllm:request_success_total`，并结合抢占日志判断是 KV 不足还是请求分布太偏。

在双卡 24GB 上跑 14B 半精度模型时，典型对话负载下并发从 1 提到几十，总输出吞吐通常上升但斜率递减，TTFT 很快抬升；拐点取决于模型、上下文长度、请求长度分布和是否开启前缀缓存，只能在自己的数据上测。

## 启动和运行中常见的问题

- 启动就 OOM：先看是不是其他进程占了显存，再降低 `--gpu-memory-utilization` 或 `--max-model-len`。运行期才 OOM 往往和长 prompt 的激活峰值有关，可以降低 `max-num-batched-tokens`，或者在显存紧张时使用 `--enforce-eager` 减少 CUDA Graph 占用。
- 上下文设得比模型训练长度还大，不会报错，但输出质量可能下降；`max-model-len` 应该按业务需要和模型能力取小值，不必直接拉满。
- 量化模型不是换了权重文件就能跑，AWQ、GPTQ 依赖对应的 kernel 和 GPU 架构支持，换显卡或升级版本后要重新做精度和吞吐验证。
- 被抢占不一定是坏事，但日志里频繁出现换出、重算，说明 KV 容量不够。缩短上下文、减少并发、增加显卡或减小单序列长度，比单纯调大 `--max-num-seqs` 更有效。
- 反向代理默认会缓冲 SSE 响应，用户侧看到的 TTFT 可能凭空多出几秒，需要在代理上关闭 buffering（例如 nginx 的 `proxy_buffering off`），并确认客户端超时和重试策略，别把已经排队的请求再打一遍。
- 模型加载需要几十秒到几分钟，滚动升级和健康检查要留足时间，`/health` 通过之前别把流量切进来；推理服务对版本比较敏感，镜像、模型路径和启动参数都应该固定版本，升级前用同一套压测样本回归。
- 长 prompt 较多的场景里，prefill 会周期性打断 decode，表现为 TPOT 抖动；要么开 chunked prefill 并把 `max-num-batched-tokens` 调到合适值，要么把长请求拆小或单独放到一组服务里。

理解 PagedAttention 是理解 vLLM 参数和指标的前提，但最终还是要落到压测：先根据启动日志算出 KV 预算，再用接近业务的请求分布找到饱和点，最后用等待队列、KV 使用率和首 token 延迟判断该扩副本、缩上下文还是换量化版本。

## 参考文档

- [vLLM v0.4.3 Docs — Engine Arguments](https://docs.vllm.ai/en/v0.4.3/models/engine_args.html)
- [vLLM v0.4.3 Docs — OpenAI Compatible Server](https://docs.vllm.ai/en/v0.4.3/serving/openai_compatible_server.html)
- [arXiv — Efficient Memory Management for LLM Serving with PagedAttention](https://arxiv.org/abs/2309.06180)
- [vLLM Blog — vLLM: Easy, Fast, and Cheap LLM Serving with PagedAttention](https://vllm.ai/blog/2023-06-20-vllm)
- [Anyscale Blog — Achieve 23x LLM Inference Throughput & Reduce p50 Latency](https://www.anyscale.com/blog/continuous-batching-llm-inference)
