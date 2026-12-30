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

将参数量乘以量化位宽，只能得到权重存储的粗略下界。服务还需要 KV Cache、激活、临时工作区和运行时空间。短输入能够启动，不代表长上下文与并发请求能够同时容纳；容量评估应从逐项账本开始，再用目标硬件验证峰值。

<!-- more -->

## 权重与 KV Cache 的计算口径

FP16、BF16 权重通常按每参数两字节计算，八位格式按一字节，四位打包按半字节。实际量化文件还包含 scale、zero point、分组元数据和未量化层，加载后的布局也可能不同。磁盘文件大小不能直接当成运行时显存占用。

元数据系数由格式和分组配置决定，不能给所有 INT4 模型套同一个比例。估算时把系数作为输入参数，标记来源是导出文件、加载测量还是预算假设。权重常驻并不意味着其余空间都可交给请求，预填充峰值需要独立余量。

KV 保存每层每个 token 的 Key 和 Value。在 GQA 架构里读取 KV 头数，不能用查询头数替代；有些模型还具有不同注意力结构，通用公式只适用于明确符合该布局的架构。输入和生成部分都进入缓存长度账本。

```text
每 token KV 字节 = 2 × 层数 × KV 头数 × 头维度 × 每元素字节
序列 KV 字节 = 每 token KV 字节 × 实际保留 token 数
权重字节 = 参数数 × 权重位宽 / 8 × 元数据系数
```

以合成架构的三十二层、八个 KV 头、头维度一百二十八为例，FP16 KV 每 token 为一百二十八 KiB。八千一百九十二个 token 占一 GiB，这只是单序列 KV 算术，不包含权重和激活，也不说明该模型能在某张卡上运行。

分页 KV 按块分配，长度向上取整；共享前缀、滑动窗口和不同缓存格式会改变实际占用。没有确认引擎行为时按不共享、完整保留估算。释放时间也需检查，请求取消后尚未回收的块不能立即用于新准入。

## 量化格式与质量边界

权重位宽、KV 位宽和计算精度是不同参数。权重量化不等于激活同时量化，文件声明四位也不保证运行时所有 kernel 都以四位执行。加载器、格式、设备和注意力后端需要共同匹配，单看显存节省比例无法选型。

| 方案 | 容量方向 | 需要核验 | 不能直接推断 |
| --- | --- | --- | --- |
| FP16/BF16 | 权重与 KV 作为基线 | 设备、模型和后端支持 | 所有任务质量相同 |
| INT8 权重 | 减少权重存储 | 校准与实际计算路径 | 比基线一定更快 |
| INT4 权重 | 进一步缩小权重 | AWQ/GPTQ 格式及分组配置 | 长上下文没有退化 |
| FP8 KV | 减少 KV 元素字节 | scale、后端和硬件支持 | 同比例降低单请求延迟 |

AWQ 和 GPTQ 是不同量化方法，导出配置与加载参数不能混用。GGUF 是文件容器与量化类型体系的一部分，也不能只凭“四位”把它与 GPU 上的某种格式互换。格式错误可能在加载时暴露，也可能在输出质量上才显现。

校准样本应覆盖业务长度、语言和领域，但不能把未经授权的私有资料交给外部量化服务。量化前后使用同一组数学、代码、检索和严格格式用例，分别记录切片退化；通用榜单的改善不能替代目标任务验收。

vLLM 0.8.3 的 FP8 KV 配置提供相关缓存类型选择，但对应实现的容量收益不能等同于延迟收益。scale、设备与注意力后端需要核验。未进行质量对照时，优先保持 KV 基线，只单独评估权重量化，减少同时变化的因素。

量化回退要保存基线权重、聊天模板、模型配置和 tokenizer 版本。只换回权重而保留新模板，可能继续出现格式错误。产物需要校验摘要与许可，来源可信也不意味着可以允许加载任意远程代码。

## 离线计算容量与并发上界

### 使用 GiB 和明确的预算假设

保存为 `vram_budget.py`，执行 `python3 -I vram_budget.py`。脚本仅使用 Python 算术，不下载模型、不调用 GPU。预算统一以 GiB 表示；设备标称容量若按十进制 GB 给出，实际规划需先换算，不能混用两个单位。

三百二十亿和七百亿参数都是合成输入，元数据系数一点零八、运行时余量两或三 GiB、四十八 GiB 总预算和九成可用比例也都是假设。它们用于验证公式，不对应任何具体模型或显卡的实测数值。

```python
GIB = 1024 ** 3

def estimate(params, bits, metadata, layers, kv_heads, head_dim,
             tokens, seqs, block, runtime_gib):
    padded = ((tokens + block - 1) // block) * block
    weights = params * bits / 8 * metadata / GIB
    kv_per_token = 2 * layers * kv_heads * head_dim * 2
    kv = padded * seqs * kv_per_token / GIB
    return weights, kv, weights + kv + runtime_gib, padded, kv_per_token

w, kv, total, padded, _ = estimate(
    32_000_000_000, 4, 1.08, 64, 8, 128, 8192, 4, 16, 2)
assert kv == 8
print(f"weights_gib={w:.2f} kv_gib={kv:.2f} total_gib={total:.2f}")
_, _, _, padded, _ = estimate(
    32_000_000_000, 4, 1.08, 64, 8, 128, 8193, 4, 16, 2)
assert padded == 8208
print(f"input_tokens=8193 padded_tokens={padded} blocks={padded // 16}")
w70, kv70, total70, _, kv_token = estimate(
    70_000_000_000, 4, 1.08, 80, 8, 128, 8192, 4, 16, 3)
available = 48 * 0.9
per_seq = kv_token * 8192 / GIB
max_seqs = max(0, int((available - w70 - 3) // per_seq))
assert max_seqs == 1 and total70 > available
print(f"budget_gib={available:.2f} demand4_gib={total70:.2f}")
print(f"memory_only_max_seqs={max_seqs} request4_fits={total70 <= available}")
```

本地显存预算算术实测输出：

```text
weights_gib=16.09 kv_gib=8.00 total_gib=26.09
input_tokens=8193 padded_tokens=8208 blocks=513
budget_gib=43.20 demand4_gib=48.20
memory_only_max_seqs=1 request4_fits=False
```

输出建立了给定架构下的 KV 字节数、块取整和预算扣减关系。单条可容纳是内存条件下的上界，不能证明吞吐或尾延迟达标；运行时余量若低估，连这个上界也不能成立。容量不足时应降低长度或并发，不能把负预算截断后继续接请求。

多卡张量并行不能简单将总量除以卡数。KV 头的切分或复制、激活、通信缓冲与各卡可用空间都可能不同；某张卡先触顶就会限制整体。估算需要每卡账本，最终以真实加载和压力测试验证。

## 私有化部署的准入与隔离

服务准入按输入长度加允许的最大输出预留空间，同时限制并发、队列长度和等待期限。长 prompt 的预填充峰值单独测量，不能用几条短问答推断容量。超限请求明确拒绝或排队，避免通过反复重启掩盖显存超卖。

vLLM 的 `max-model-len`、`max-num-seqs` 与显存利用比例属于不同限制。长度限制还需与模型配置及模板一致，不能因为引擎允许填写更大数字就认定模型具备相应能力。默认值可能因版本和运行模式不同而变化，部署清单应显式记录。

私有化只改变部署位置，不自动保证数据不出网。关闭不需要的外部访问，检查模型加载、遥测和插件是否有额外网络行为。提示、KV、缓存文件和崩溃转储都可能包含敏感内容，应设置访问权限与清理期限。

不同租户分别授权并限制请求预算，缓存键也必须尊重数据边界。共享模型进程不等于共享业务上下文，结果不能在批次内串请求。强隔离需求还需独立进程或设备及网络、卷权限，显存配额本身不能提供这些保证。

## 质量、性能与回滚的验收范围

基线测试固定权重、模板、tokenizer、引擎与设备版本，分别覆盖冷启动、长输入、长输出、并发和取消请求。记录显存峰值、TTFT、TPOT、完成率与错误类型，不将初始化阶段和稳态吞吐混为一个平均值。

性能测试的输入长度按实际 tokenizer 计数，字符数不能直接当 token 数。重复输入可能触发缓存，使结果过于乐观；分别测试缓存关闭和受控复用场景。输出变短或质量下降带来的速度变化不能记作同等任务的性能提升。

灰度保留基线服务池，量化质量下降、OOM 或延迟恶化时停止新流量，排空当前请求再回退。无法加载基线产物时应提供受限功能或明确失败，不能悄悄切到外部付费模型。已经返回的错误结果需要业务侧纠正，镜像回滚不会撤回它们。

离线账本用于排除容量不足的组合，并明确权重、KV、运行时余量和设备空间的测量需求。服务容量验收同时检查目标硬件上的峰值与任务质量；缺少任一项时，预算仍只作为规划假设。

## 参考文档

- [vLLM Docs — Quantized KV Cache](https://docs.vllm.ai/en/v0.8.3/features/quantization/quantized_kvcache.html)
- [vLLM Docs — AutoAWQ](https://docs.vllm.ai/en/v0.8.3/features/quantization/auto_awq.html)
- [AWQ: Activation-aware Weight Quantization for LLM Compression and Acceleration](https://arxiv.org/abs/2306.00978)
- [GPTQ: Accurate Post-Training Quantization for Generative Pretrained Transformers](https://arxiv.org/abs/2210.17323)
- [Hugging Face Blog — Making LLMs even more accessible with bitsandbytes, 4-bit quantization and QLoRA](https://huggingface.co/blog/4bit-transformers-bitsandbytes)
