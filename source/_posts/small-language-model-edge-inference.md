---
title: "小模型与端侧推理：SLM 在业务中的位置"
date: 2026-04-09 12:45:00
description: "小模型有自己的适用区间，不能简单当成便宜的大模型。梳理 SLM 在分类、抽取、路由和草稿生成中的分工，讨论量化、KV Cache、端侧隐私与更新回退，以及评测和失效模式。"
categories:
  - AI 工程
tags:
  - SLM
  - 端侧推理
cover: /img/covers/small-language-model-edge-inference.svg
---

工单处理、客服分流这类链路里，大部分模型调用只做意图分类、字段抽取和路由，真正需要长链推理的占比不高。每次都走同一个大模型，延迟和账单都不好看；把其中几类任务换到 1B 到 8B 的小模型后，效果未必掉很多，延迟、隐私和离线可用性反而多出选择。

小模型有自己的适用区间、部署约束和失效模式，不能简单当成便宜的大模型来用。放在业务链路的哪个位置，要看任务类型、内存预算和部署环境分别判断。

<!-- more -->

## 小模型承担的任务类型

划分标准是任务对开放推理的依赖程度。意图分类、实体与字段抽取、查询路由、文本改写与压缩、给人工看的草稿生成、前置安全分类，这些任务目标明确、输出格式可控，小模型配合结构化输出约束往往已经够用。常见候选包括 Qwen3 的 0.6B/1.7B/4B/8B、Llama 3.2 的 1B/3B、Gemma 3 的 1B/4B 以及更小的 270M 版本；最终选型要跑自己的任务测试集，排行榜只能当初筛。要注意有些模型默认带思考模式，比如 Qwen3 系列可以通过模板参数或运行时选项关闭思考，分类和抽取任务应显式关掉，否则延迟、token 和格式稳定性都难控制。

不适合直接交给小模型的，是多步规划、长工具调用链、需要广博世界知识的问答和复杂代码修改。更实用的架构是“小模型分流 + 大模型兜底”：小模型做低成本的第一轮分类或抽取，置信度不足、Schema 校验失败或任务类型不匹配时升级到云端大模型。这样既控制了平均成本，也保留了能力上限，但升级路径要有预算上限，否则回退率一高，成本会悄悄回到原点。

通用小模型在垂直任务上仍差一口气时，蒸馏往往比继续换模型有效。用大模型批量生成或标注数据，过滤掉低置信度和互相矛盾的样本，再用 LoRA 微调小模型；关键是留出与线上分布一致的验证集，避免只在自己构造的干净样本上好看。数据量不大时，提示词加少量示例配合严格输出格式也能解决大半问题，微调反而是更重的维护负担。

## 量化、内存与延迟

部署前先算两笔账。权重占用大致是参数量乘以每个权重的比特数，再留出运行时和激活值的余量。以 4B 模型为例，FP16 原始权重约 8GB，Q4_K_M 量化通常在 2.5GB 左右，这只是估算，具体看量化方案和实现；如果模型带视觉编码器，投影器和视觉塔还要额外算几百 MB。第二笔是 KV Cache，它随上下文长度线性增长，公式可以近似写成：

`KV 字节数 ≈ 2 × 层数 × KV 头数 × 头维度 × 序列长度 × 每元素字节数`

前面的 2 是 Key 和 Value 两份缓存。采用分组查询注意力（GQA）的模型 KV 头数少于查询头数，能明显减小缓存；这也是长上下文在端侧吃内存的主要原因，开 32K 上下文的 KV 占用可能是 4K 的八倍。

推理性能方面，预填充阶段更偏计算密集，解码阶段通常受内存带宽限制，生成每个 token 都要把权重读一遍。量化不仅省内存，也常常直接降低解码延迟，但低位宽可能让模型在长上下文、少见领域词和严格格式任务上退化更明显，Q4 与 Q8 之间最好用任务集实测。Gemma 3 这类模型提供 QAT 版本，对低比特更友好，值得放进候选。还要确认提示模板与分词器随模型版本一致，聊天模板配错会让小模型的表现莫名下降。

小模型对输出格式的控制最好借助引擎能力，而不是反复在提示词里强调“只输出 JSON”。llama.cpp 可以用 GBNF 语法在解码阶段约束输出结构：

```bash
# 本地示例：4B 量化模型，用 GBNF 语法约束输出字段（单流推理更适合用 llama-cli 验证）
llama-cli -m models/qwen3-4b-q4_k_m.gguf \
  --ctx-size 8192 --threads 4 --temp 0 --n-predict 256 \
  --grammar-file json_extract.gbnf \
  -p "从工单文本中抽取设备编号、故障类型和是否紧急。工单：示例文本……"
```

在线服务更常用带并发能力的推理服务，比如 Ollama 或 llama-server。Ollama 的 `/api/chat` 可以直接接收 JSON Schema 作为 `format`，把约束交给底层解码器：

```python
import json
import requests

SCHEMA = {
    "type": "object",
    "properties": {
        "intent": {"type": "string", "enum": ["查询", "变更", "投诉"]},
        "confidence": {"type": "number"},
    },
    "required": ["intent", "confidence"],
}

def classify(text: str) -> dict:
    resp = requests.post("http://127.0.0.1:11434/api/chat", json={
        "model": "qwen3:4b",
        "messages": [{"role": "user", "content": f"判断意图：{text}"}],
        "format": SCHEMA,          # 结构化输出约束，解析失败率会低很多
        "think": False,            # 带思考开关的模型在分类任务里关掉
        "stream": False,
        "options": {"temperature": 0, "num_ctx": 4096},
    }, timeout=30)
    resp.raise_for_status()
    data = json.loads(resp.json()["message"]["content"])
    if data.get("intent") not in SCHEMA["properties"]["intent"]["enum"]:
        raise ValueError("invalid intent")
    return data
```

结构化输出把格式合法率提上去，但字段语义仍可能错，置信度也要校准过才能当回退阈值用。

## 端侧部署：隐私、更新与回退

端侧最常被提到的优势是数据不出设备，但“本地运行”不等于自动满足隐私要求：仍要检查模型下载源、崩溃上报和遥测日志，确认输入不会被悄悄发往外部；涉及敏感数据时，用系统级权限隔离本地存储，并明确保留和删除策略。如果不承诺完全离线，就要在界面上讲清楚哪些请求会回退到云端，并在需要时取得用户授权，避免隐私承诺和实际行为不一致。

更新策略要像发布客户端功能一样谨慎：模型文件使用版本化命名并校验完整性，按设备内存和算力分档下发不同量化版本，先小流量灰度并对比核心指标，保留一键回滚到上一版本的能力。端侧还要考虑电量、发热降频、系统对应用内存的上限和应用包体积；移动端在后台容易被系统回收，长任务要支持取消、断点续跑与进度反馈，输入端也要限制上下文长度，别让一段长日志把设备拖进内存交换。

回退机制同样重要。小模型输出不符合 Schema、置信度低于阈值、请求超出支持任务类型时，应升级到大模型或转人工，并统计回退率；回退率突然升高往往意味着线上输入分布变了或某个模型版本有问题。安全上，小模型更容易被诱导偏离指令，不要因为它小就给它宽泛的工具权限，输出仍要经过格式校验和权限控制。

## 评测指标与线上回退

评测要从业务任务出发：准备一批来自真实分布的样本，分别测准确率或字段级指标、Schema 合法率、P50/P95 延迟、峰值内存和回退率，量化前后各跑一遍，长上下文和短输入分开看。公开榜单分数和业务表现相关性有限，尤其是分类体系、术语和输出格式高度定制的场景。

常见的失效大多来自这几处：把量化后的模型直接换上去却不重跑评测；不同量化文件的分词器和聊天模板不一致；提示词在少数样例上过拟合，换一批工单就失效；为了省成本把隐私敏感任务静默改成云端回退；带思考开关的模型忘了关闭，延迟和费用翻倍；只监控模型输出，不监控回退率、延迟和用户修改率。小模型在链路里要有明确的输入输出契约和降级路径，评测集跟着线上分布走，成本、延迟和隐私之间的取舍才算得清楚。

## 参考文档

- [ONNX Runtime Documentation — Quantize ONNX models](https://onnxruntime.ai/docs/performance/model-optimizations/quantization.html)
- [Apple Developer Documentation — Integrating a Core ML Model into Your App](https://developer.apple.com/documentation/coreml/integrating-a-core-ml-model-into-your-app)
- [Microsoft Azure Blog — Introducing Phi-3: Redefining what's possible with SLMs](https://azure.microsoft.com/en-us/blog/introducing-phi-3-redefining-whats-possible-with-slms/)
- [Hugging Face Blog — LLM Inference on Edge: A Fun and Easy Guide to run LLMs via React Native on your Phone](https://huggingface.co/blog/llm-inference-on-edge)
- [Phi-3 Technical Report: A Highly Capable Language Model Locally on Your Phone (arXiv)](https://arxiv.org/abs/2404.14219)
