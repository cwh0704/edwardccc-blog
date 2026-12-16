---
title: "SGLang 与推理加速：前缀缓存与结构化输出"
date: 2025-05-05 21:13:00
description: "剖析基数注意力树的前缀复用与约束解码机制，说明多轮智能体场景下稳定前缀的设计要点和结构化输出的取舍。"
categories:
  - AI 工程
tags:
  - SGLang
  - 推理
cover: /img/covers/sglang-prefix-cache-structured-output.svg
---

多轮工具调用的 Agent，每次请求都要带上固定的系统提示、十几个工具的 JSON Schema 和不断追加的对话历史，首轮 prefill 动辄五六千 token，业务还要求模型返回严格 JSON。静态前缀复用和约束解码正好对应这两个痛点，这篇整理 RadixAttention 和结构化输出的原理与边界。

<!-- more -->

## RadixAttention：按 token 前缀复用 KV

传统按请求分配的推理引擎，每个请求算完就释放 KV，下一轮对话即便前面几千 token 完全相同，也要从头重算。SGLang 的 RadixAttention 把 KV Cache 组织成一棵基数树（radix tree）：每条请求的 token 序列按最长公共前缀挂在树上，节点保存对应的 KV 块；新请求到来时从根开始匹配，能复用的前缀直接跳过计算，只 prefill 新增的部分。当显存不足时，按 LRU 淘汰叶子节点。

这种结构对 Agent 场景很自然。多轮对话天然是追加式的，第二轮的前缀就是第一轮完整内容再加上助手回复和新的工具结果，只要序列化结果稳定，轮次越多，命中率越高。树结构还支持分叉，同一个问题并行采样多个分支，或者 Agent 在某个节点尝试不同工具调用，共享的前半段 KV 不需要复制。相比按固定块哈希匹配的缓存，基数树能精确匹配到 token 级的最长前缀，不会卡在块边界上；不过在生产上，真正决定收益的往往不是数据结构，而是把请求前缀整理得“可复用”。

最容易破坏命中率的是把动态内容放在最前面：系统提示里拼了当前时间戳，用户 ID 写在开头，工具列表每次从无序的 Map 遍历出来导致字段顺序变化，或者每轮都把历史重新截断成不同长度。原则是静态内容在最前、只追加不重写、易变字段放最后。如果必须压缩历史，最好在轮次边界统一触发，并接受从压缩点开始缓存失效的代价。另外，分词器和聊天模板升级会让 token 序列整体变化，缓存虽然只存在内存里、重启即空，但灰度期间不同副本模板不一致同样会导致命中率参差。

启动参数上，下面的命令是本地示例环境里的配置，重点是显存比例和调度策略：

```bash
python -m sglang.launch_server \
  --model-path /models/agent-7b-instruct \
  --host 0.0.0.0 --port 30000 \
  --tp 2 \
  --context-length 16384 \
  --mem-fraction-static 0.85 \
  --schedule-policy lpm
```

其中 `mem-fraction-static` 控制静态分配的显存比例（权重加 KV 池），留太少会频繁驱逐缓存，留太多又会挤压并发和运行时余量；`--schedule-policy lpm` 让调度更偏向最长前缀匹配，在长短请求混跑时提高复用率。需要注意，SGLang 0.3.x 的默认策略是 lpm，0.4.x 较新版本改成了 fcfs，所以显式写出 lpm 更稳妥。不同版本的参数名和默认值可能有变化，上线前以对应版本 `--help` 和启动日志为准；怀疑缓存失效又找不到原因时，可以用 `--disable-radix-cache` 跑一次对照基线。

## 约束解码：语法正确不等于答案正确

结构化输出解决的是“模型偶尔多写一句解释、少个引号”的问题。做法是约束解码：把 JSON Schema、正则或 EBNF 文法编译成有限状态机（SGLang 默认集成 xgrammar，也支持 outlines 后端），解码每一步根据当前状态把不符合文法的 token 概率屏蔽掉，只允许合法 token 进入采样。这样生成的文本在语法层面必然符合 Schema，不需要写复杂的后处理去截取 JSON。

用 OpenAI 兼容接口时，客户端只多一点声明：

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:30000/v1", api_key="EMPTY")
schema = {
    "type": "object",
    "properties": {
        "intent": {"type": "string",
                   "enum": ["refund", "shipping", "other"]},
        "order_id": {"type": ["string", "null"]},
        "need_human": {"type": "boolean"},
    },
    "required": ["intent", "need_human"],
    "additionalProperties": False,
}
resp = client.chat.completions.create(
    model="agent-7b-instruct",
    messages=[{"role": "user", "content": "订单一直没发货，帮我查一下"}],
    response_format={
        "type": "json_schema",
        "json_schema": {"name": "intent_router", "schema": schema},
    },
    temperature=0,
)
print(resp.choices[0].message.content)
```

边界要讲清楚。语法正确不等于语义正确，模型完全可能输出一个合法但不存在的订单号，所以拿到结果后仍要用 Pydantic 校验并做业务规则校验，需要时调用工具核实。约束太早也会伤害推理质量：如果任务本身需要多步分析，强迫它一上来就写 JSON，可能把推理过程压没了，或者把结论硬塞进错误字段。比较实用的经验是给 Schema 加一个排在前的 `reasoning` 字符串字段，或者拆成两步：先自由文本分析，再做结构化抽取。枚举值不宜过大，把几百个动态选项全塞进 enum 会拖慢文法编译，也让模型选择变差；动态集合更适合作为输入文本提供，输出用受控 ID 字段再校验。Schema 要尽量简单、`additionalProperties: false`、必填字段明确，深层嵌套和 `anyOf` 会让状态机变复杂。另外，文法编译本身有开销，xgrammar 会按 Schema 缓存编译结果，但首次请求的冷启动延迟和大量不同 Schema 带来的内存占用要留出余量。

## 多轮 Agent 的收益怎么评估

不要只看单个请求的绝对延迟，前缀复用的收益取决于三个因素：稳定前缀占总输入的比例、缓存命中率、以及单副本同时活跃的会话数。评估时可以用脱敏后的真实多轮会话回放，或者构造同一系统提示重复发送的本地负载，分别统计首 token 延迟、每输出 token 耗时、端到端延迟以及服务端报告的缓存命中 token 数。SGLang 提供 `--enable-cache-report` 开关，打开后响应里会带上缓存命中的 token 数，适合核对前缀是否真的被复用。把系统提示里的时间戳固定、工具顺序序列化固定前后做对比，往往能直接看出收益来源；反之，如果前缀本身每轮都大改，RadixAttention 也帮不上忙。

多副本部署时，路由要尽量让同一会话或同一前缀指纹落到同一副本，否则每个副本都要各自 prefill 一遍，缓存利用率被稀释；但同样需要负载兜底，避免热门副本排队过长。SGLang 的前端 DSL 还提供了 `gen`、`select`、`fork` 等原语，适合在 Python 里直接描述带分支的 Agent 流程，让运行时的调度和缓存与程序结构配合，而不是全靠手写循环拼 prompt。

至于和 vLLM 的取舍，2025 年两者都已经在生产里广泛使用，也都支持前缀缓存和约束解码，具体收益高度依赖模型、硬件和流量结构。更靠谱的做法是用自己的真实会话样本在目标机器上做 A/B 回放，同时看质量指标和延迟分布。小模型配严格 Schema 时还要留意“循环输出”问题：文法约束下如果模型概率分布失真，可能在同一字段反复尝试，必要时调低约束强度或换用更大的模型。

## 参考文档

- [LMSYS Blog — Fast and Expressive LLM Inference with RadixAttention and SGLang](https://www.lmsys.org/blog/2024-01-17-sglang/)
- [LMSYS Blog — SGLang v0.4: Cache-Aware Load Balancer and Faster Structured Outputs](https://www.lmsys.org/blog/2024-12-04-sglang-v0-4/)
- [SGLang Docs — Structured Outputs](https://docs.sglang.io/docs/advanced_features/structured_outputs)
- [SGLang Docs — Server Arguments](https://docs.sglang.io/docs/advanced_features/server_arguments)
- [SGLang: Efficient Execution of Structured Language Model Programs](https://arxiv.org/abs/2312.07104)
