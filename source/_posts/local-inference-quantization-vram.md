---
title: "本地推理与私有化部署：模型量化与显存估算"
date: 2025-04-14 23:33:00
description: "按参数量、量化位宽与键值缓存逐项拆解显存占用，给出单卡批量部署的容量估算及不同精度量化方案的取舍与注意点。"
categories:
  - AI 工程
tags:
  - 推理
  - 量化
cover: /img/covers/local-inference-quantization-vram.svg
---

私有化部署里一个常见的误判是：看到 70B 模型的 INT4 权重只有三十多 GB，就觉得一张 48GB 显卡绰绰有余。服务刚起来时单条短问题确实能跑，并发到三四个、上下文一长就开始显存不足，进程反复重启。问题不在权重，而在 KV Cache 和运行时开销被漏算了。

<!-- more -->

## 显存由哪几部分组成

部署推理服务时，显存大致分成四块：模型权重、KV Cache、激活与临时工作区、以及框架和 CUDA 上下文自身的开销。权重最容易算，参数量乘以每个参数的字节数即可：FP16 或 BF16 是 2 字节，FP8 和 INT8 约 1 字节，INT4 约 0.5 字节，但量化还会额外存 scale、zero point 等元数据，按分组大小不同通常再多出几个百分点到十几个百分点，所以实际估算时给 INT4 权重乘以 1.08 左右的系数比较稳妥。

KV Cache 才是私有化部署里最容易翻车的地方。每生成一个 token，每一层都要缓存该 token 的 Key 和 Value 向量。在启用分组查询注意力（GQA）的模型中，KV 头数远少于查询头数，要读的是模型配置里的 `num_key_value_heads`，而不是 `num_attention_heads`。单个 token 的 KV 字节数可以用这个公式估算：

```text
KV 每 token 字节数 = 2(K 和 V) × 层数 × KV 头数 × 头维度 × 每元素字节数
```

以常见的 8B 级模型为例，假设 32 层、8 个 KV 头、头维度 128，FP16 缓存时每个 token 约占 128 KiB，8K 上下文的一条序列就要 1 GiB。70B 级模型假设 80 层、8 个 KV 头、头维度 128，每 token 约 320 KiB，4K 上下文就是 1.25 GiB。这还只是单条请求，并发十条、二十条时，KV Cache 很快就能吃掉几十 GB。除了这些，CUDA context、临时激活、CUDA Graph 捕获和显存分配器碎片通常还要预留 1 到 3 GB，长 prompt 的 prefill 阶段峰值更高；vLLM 默认按 16 token 一个块分配 KV，估算总量时按块向上取整也会多出一点。

一段 Python 脚本可以把这几项算在一起，参数是示例假设，实际部署前要替换成目标模型的 config：

```python
def estimate_vram_gb(params_b, weight_bits, layers, kv_heads, head_dim,
                     kv_bits=16, ctx_tokens=8192, seqs=1,
                     runtime_overhead_gb=2.0):
    quant_overhead = 1.08 if weight_bits < 16 else 1.0
    weight_gb = params_b * 1e9 * (weight_bits / 8) / 1024**3 * quant_overhead
    kv_per_token = 2 * layers * kv_heads * head_dim * (kv_bits / 8)
    kv_gb = kv_per_token * ctx_tokens * seqs / 1024**3
    return {
        "weights_gb": round(weight_gb, 1),
        "kv_cache_gb": round(kv_gb, 1),
        "total_gb": round(weight_gb + kv_gb + runtime_overhead_gb, 1),
    }

# 示例：32B 级架构，INT4 权重，8K 上下文并发 4 条
print(estimate_vram_gb(32, 4, layers=64, kv_heads=8, head_dim=128,
                       ctx_tokens=8192, seqs=4))
```

多卡张量并行时，权重和 KV 头数会按卡数切分，单卡权重看起来轻松很多，但通信缓冲、激活副本和多卡同步开销也要算进去，不能简单用总显存除以卡数得出可用 KV 容量。

## 量化格式怎么选

量化不能只盯着位宽，越低不一定越好，要在显存、吞吐和效果之间找平衡。FP16/BF16 是基线，效果最稳但显存翻倍。FP8 在支持它的 Hopper、Ada 一代显卡上比较成熟，权重和激活都能压到 1 字节，配合 FP8 KV Cache，精度损失通常较小，是当前 GPU 生产环境里比较省心的选择。INT8 权重配合合适的校准，效果介于 FP16 和 INT4 之间，适合显存预算中等、对稳定性要求高的场景。

INT4 权重-only 量化是私有化部署里最常见的选择，GPU 上常用 AWQ、GPTQ 这类格式，CPU 或消费级设备上常见 llama.cpp 的 GGUF，比如 Q4_K_M。它的收益很直接，70B 模型从约 140GB 压到 40GB 左右，才可能放进单卡或双卡。但代价分布并不均匀：通用对话的困惑度可能只下降一点，数学推理、代码生成、长上下文检索和严格 JSON 结构化输出却可能明显变差；校准数据集如果和业务领域不匹配，退化会更严重。不要只看发布方给的通用榜单，必须用自己的业务评测集跑一遍，尤其是长 prompt 和格式约束用例。

另外，KV Cache 也可以量化到 FP8 或 INT4，但 KV 量化对长上下文和检索类任务更敏感，而且会额外增加 kernel 开销。除非确实卡在显存上，否则优先量化权重、保留 KV 为 FP16/FP8，是更保守的策略。以 vLLM 为例，开启 FP8 KV Cache 需要显式指定 `--kv-cache-dtype fp8_e4m3`，并确认所用 attention 后端和显卡支持该类型。

## 私有化部署容量估算

算出显存账本后，容量评估就变成一道约束题：可用显存减去权重和运行时开销，得到 KV 预算，再除以每条请求的平均“输入加最大输出” token 数，得到理论上限并发。注意这里是理论上限，实际还要受调度批次、`max_num_seqs`、碎片和峰值影响，通常再留出 20% 到 30% 余量。

举例来说，按示例假设，一张 80GB 卡跑 32B INT4 模型：权重约 16GB，按 `gpu_memory_utilization` 设 0.90 计算可用约 72GB，扣掉权重和运行时开销后约剩 53GB 给 KV。若该模型每 token KV 约 256 KiB，单条请求按 2K 输入加 2K 输出估算需要 1 GiB，那么理论上能容纳五十条左右，但考虑到 prefill 峰值和解码吞吐，实际限制在十几到二十条并发更稳妥。`max_num_batched_tokens` 调大能提升 prefill 吞吐，但峰值激活也会跟着涨，反而挤占 KV 空间。部署命令里把关键旋钮显式写出来：

```bash
vllm serve /models/qwen-32b-awq \
  --quantization awq \
  --max-model-len 8192 \
  --gpu-memory-utilization 0.90 \
  --max-num-seqs 16 \
  --enable-prefix-caching
```

其中 `max-model-len` 直接决定单条请求的 KV 上限，设得过大意味着显存紧张时更容易触发抢占；`gpu-memory-utilization` 控制 vLLM 预分配的显存比例，默认在 0.9 左右，一般留 10% 左右给其他组件，开到 0.98 反而容易在峰值时 OOM；`max-num-seqs` 是并发上限，宁可先在网关层排队，也不要让显存超卖。

## 上线前的压测与核对

- 别用短 prompt 的压测结果推断真实容量。RAG 场景经常是 6K 到 8K 的长输入，prefill 阶段对显存和延迟的压力远高于 512 token 的问答，压测样本要覆盖真实的长度分布和输出长度上限。
- 量化格式和加载参数必须匹配。AWQ 的 group size、GPTQ 的 act-order 配置、bitsandbytes 动态量化的选择如果和导出时不符，轻则变慢，重则输出乱码或加载失败。
- 检查模型的上下文配置。`max_position_embeddings` 和 RoPE scaling 是否真的支持目标长度，聊天模板是否和目标版本一致，否则会出现格式怪、答非所问的情况。
- 记录 TTFT（首 token 延迟）和 TPOT（每输出 token 延迟）的 P95，而不只是平均值，长请求的尾部延迟才是用户体验的决定因素。
- 量化前后用同一套评测集对比，确认业务可接受的退化边界，再决定是降一档量化还是加一张卡。

## 参考文档

- [vLLM Docs — Quantized KV Cache](https://docs.vllm.ai/en/v0.8.3/features/quantization/quantized_kvcache.html)
- [vLLM Docs — AutoAWQ](https://docs.vllm.ai/en/v0.8.3/features/quantization/auto_awq.html)
- [AWQ: Activation-aware Weight Quantization for LLM Compression and Acceleration](https://arxiv.org/abs/2306.00978)
- [GPTQ: Accurate Post-Training Quantization for Generative Pretrained Transformers](https://arxiv.org/abs/2210.17323)
- [Hugging Face Blog — Making LLMs even more accessible with bitsandbytes, 4-bit quantization and QLoRA](https://huggingface.co/blog/4bit-transformers-bitsandbytes)
