---
title: "vLLM 推理服务入门：PagedAttention 与吞吐"
date: 2024-05-23 22:30:00
description: "从缓存碎片讲起，解释分页注意力、连续批处理与张量并行，给出 vLLM 部署参数、首字延迟和吞吐压测方法，并总结显存与长上下文的常见坑。"
categories:
  - AI 工程
tags:
  - vLLM
  - 推理
cover: /img/covers/vllm-pagedattention-throughput.svg
---

第一次压测 vLLM 时，我用 4 个并发请求打一个 13B 模型，`nvidia-smi` 里的 GPU 利用率看着不低，但每路输出速度只有单请求时的三分之一。翻启动日志才发现 GPU blocks 早已占满，新请求在等待队列里排队，运行中的序列还会被抢占。要解释这个现象，得从 KV Cache 的分配方式和连续批处理说起，光记几个启动参数是不够的。

<!-- more -->

## KV Cache 为什么是瓶颈

自回归生成每产出一个 token，每层注意力都要把当前 token 的 Key 和 Value 缓存下来，供后续 token 计算注意力。它的体积和上下文长度成正比：`2 × 层数 × KV 头数 × head_dim × 序列长度 × 元素字节数`。以 Llama-2-13B 为例，40 层、40 个注意力头、head_dim 为 128、FP16 存储，每个 token 约 800 KiB；一条 4096 token 的序列就要 3.2 GiB。7B 模型单 token 约 512 KiB；采用 GQA 的 Llama-3-8B 只有 8 个 KV 头，单 token 降到 128 KiB 左右。模型权重可以多请求共享，KV Cache 却每条序列独享，所以高并发时它才是真正的容量瓶颈。

早期的推理服务按每条请求的最大长度一次性预留连续显存，比如最大支持 4096，就先划走 3.2 GiB，哪怕用户只问了一句话，剩下的空间也暂时无法给别的请求用。vLLM 的论文里提到，这类做法会浪费 60% 到 80% 的 KV 显存，还会产生外部碎片。PagedAttention 借用了操作系统虚拟内存分页的思路：把 KV Cache 切成固定大小的 block，默认每个 block 存 16 个 token，每条序列维护一张 block table，把逻辑块映射到物理块。块按需分配，只有最后一块可能不满；不同序列共享同一段前缀时，还可以用写时复制共享物理块。碎片被压到最后一个块以内，省下来的显存直接变成更大的并发批次。

## 连续批处理与张量并行

把显存省出来只是第一步，调度方式决定了吞吐能跑到多高。静态批处理把一组请求凑齐后一起跑，必须等批次里最长的序列结束才能换下一组，短请求会早早空转。连续批处理按每次解码迭代调度：某条序列生成完就立刻退出批次，等待队列里的新请求可以在下一个迭代加入，prefill 和 decode 交替进行。Prefill 阶段一次处理整个 prompt，是计算密集型；decode 阶段每步只生成一个 token，却要把全部权重读一遍，受显存带宽限制。把多个 decode 序列放进同一批，就能摊薄权重读取成本，这也是 vLLM 吞吐明显高于朴素实现的原因。代价是延迟：并发越高、prompt 越长，单条请求的 TPOT（相邻输出 token 间隔）和首 token 延迟都会上升，较长的 prefill 还可能打断同批 decode。vLLM 0.4 的后期版本提供了实验性的 chunked prefill 选项，可以把长 prompt 拆开与 decode 混合调度，默认并不开启，评估长上下文场景时要留意版本对应关系。

单张卡装不下模型或吞吐不够时，可以用 `--tensor-parallel-size` 做张量并行。它按注意力头切分权重到多张 GPU，每层前向结束做一次 all-reduce；注意力头数必须能被并行数整除，节点内依赖 NVLink 或高速 PCIe，跨机通信开销通常不划算。并行数不是越大越好，4 卡 PCIe 机器的通信开销可能把收益吃掉，优先在两卡之间切。

## 参数怎么配

下面是一个 14B 模型双卡部署的示例，参数名以 vLLM 0.4 阶段的 OpenAI 兼容服务入口为准：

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

`--gpu-memory-utilization` 控制预留给权重、KV Cache 和激活的比例，启动时 vLLM 会先做一次显存分析再分配固定数量的 block。调得太高容易在运行期被激活峰值打爆，调得太低会浪费显存、减少并发，0.85 到 0.90 是常见起点。`--max-model-len` 直接决定单条序列的 KV 上限和 block 需求，如果业务最长只需要 4K，就没必要设到模型支持的最大值；它也会影响单条长 prompt 能不能放得下。`--max-num-seqs` 限制同时调度的序列数，避免线程和调度开销过大；`--swap-space` 是每张卡可用于换出 KV 的 CPU 内存，被抢占的序列优先换出，空间不足就只能丢弃重算，表现为延迟尖峰。启动日志会打印 `# GPU blocks`，乘上每个 block 的 token 数，就能估算这份显存最多同时容纳多少 KV，和压测现象对得上。

## 指标与压测

评估推理服务至少要看三个延迟口径：TTFT（请求发出到第一个 token，反映排队加 prefill）、TPOT（首 token 之后每个输出 token 的平均间隔，反映 decode 速度）和端到端延迟。吞吐则要区分总输出 token/s 与满足 SLO 的 goodput，即每秒有多少请求能在 TTFT 和 TPOT 阈值内完成。只看吞吐不看尾延迟会得出“并发开大就赚”的错觉，因为超出显存容量后排队、抢占和重算会把 p99 拖得很高。

压测时我一般做开环和闭环两轮。闭环固定并发，看不同并发下的延迟和吞吐曲线，找到吞吐不再明显增长的饱和点；开环按固定到达率发请求，更接近真实流量，能暴露排队导致的尾延迟。仓库里的 `benchmark_serving.py` 可以直接做开环测试，参数名随版本略有调整，跑之前先看 `--help`：

```bash
python benchmarks/benchmark_serving.py \
  --backend openai \
  --base-url http://127.0.0.1:8000 \
  --model qwen-chat \
  --dataset sharegpt \
  --num-prompts 200 \
  --request-rate 8
```

数据集的输入输出长度分布最好换成自己业务的压测样本，公开对话数据往往偏短，测不出长 prompt 对 decode 的干扰。服务运行期间要看 Prometheus 指标，定位瓶颈在哪一段：

```promql
# 等待队列长度持续大于 0，说明并发或 KV 容量不足
vllm:num_requests_waiting

# KV Cache 使用率，长期贴近 1 会频繁触发抢占
vllm:gpu_cache_usage_perc

# 首 Token 延迟 P95；指标名在各版本间有调整，以 /metrics 实际输出为准
histogram_quantile(0.95, sum(rate(vllm:time_to_first_token_seconds_bucket[5m])) by (le))
```

本地示例环境里，双卡 24GB 跑 14B 半精度模型，并发从 1 提高到 32 的过程中，总输出吞吐会明显上升但增速逐渐递减，TTFT 则上升得很快；这些数字只能说明趋势，真正的容量上限还是要在自己的模型和请求长度分布上测。

## 几个常见的坑

- 启动就 OOM：先看是不是其他进程占了显存，再降低 `--gpu-memory-utilization` 或 `--max-model-len`。运行期才 OOM 往往和长 prompt 的激活峰值有关，可以适当降低最大批处理 token 数，或在显存紧张时使用 eager 模式减少 CUDA Graph 占用。
- 上下文设得比模型训练长度还大，不会报错，但输出质量可能下降；`max-model-len` 应该按业务需要和模型能力取小值。
- 量化模型不是换了权重文件就能跑，AWQ、GPTQ 依赖对应的 kernel 和 GPU 架构支持，换显卡或升级版本后要重新做精度和吞吐验证。
- 被抢占不一定是坏事，但日志里频繁出现换出、重算，说明 KV 容量不够。缩短上下文、减少并发、增加显卡或减小单序列长度，比单纯调大 `--max-num-seqs` 更有效。
- 反向代理默认会缓冲 SSE 响应，用户侧看到的 TTFT 可能凭空多出几秒，需要在代理上关闭 buffering；同理，客户端超时设得太短会导致重试叠加，把本来已经排队的请求再打一遍。
- 模型加载需要几十秒到几分钟，滚动升级和健康检查要留足时间，`/health` 通过之前别把流量切进来；推理服务对版本比较敏感，镜像和模型路径都应该固定版本。

理解 PagedAttention 是理解 vLLM 参数和指标的前提，但最终还是要落到压测：先算出 KV 预算，再用接近业务的请求分布找到饱和点，最后用等待队列、KV 使用率和首 token 延迟判断该扩副本还是该降上下文。
