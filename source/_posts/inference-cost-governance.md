---
title: "推理成本治理：批处理、缓存与模型分级"
date: 2025-05-23 20:40:00
description: "从账单归因、模型分级路由、前缀与语义缓存到离线批处理和预算止损，梳理大模型推理成本治理的可落地做法与常见边界。"
categories:
  - AI 工程
tags:
  - 推理成本
  - LLM
cover: /img/covers/inference-cost-governance.svg
---

推理账单失控，往往不只是用户增长一个原因。更常见的是几类问题叠在一起：失败重试把同一段长提示重复跑了很多遍，每天只做意图分类的小功能一直调用最贵的模型，检索增强场景把整份文档原样塞进提示词。单个请求看起来不贵，量上去之后成本结构就完全变形了。把成本治理拆成归因、路由、缓存、批处理和预算五件事，通常比单纯等模型降价更有效。

<!-- more -->

## 成本归因：先知道钱花在哪

没有归因的优化都是盲猜。第一步是在模型调用链路上记录足够细的日志：请求 ID、租户、功能模块、模型名、输入与输出 token 数、缓存命中 token 数、缓存写入 token 数、重试次数、耗时、状态和折算费用。最怕的是有部分代码绕过统一网关直连模型 SDK，账面上看不到，所以最好在网络出口或客户端封装层统一收口，至少做到每条调用都有归属。

有了明细，再看两层指标。一层是单价视角：每次调用的费用、每千 token 成本；另一层是业务视角：每个成功解决的任务成本、每个活跃用户成本、缓存命中率、升级到更贵模型的比例。只盯第一层容易误伤体验，比如为了省钱把模型换成小模型，解决率下降、用户反复追问，总成本反而更高。费用计算可以用一张可配置的价目表完成，注意区分普通输入、缓存写入、缓存读取和输出 token：

```python
PRICE = {  # 示例单价，单位：元 / 百万 token，仅作计算演示
    "small": {"input": 0.5, "cache_write": 0.625, "cache_read": 0.05, "output": 1.5},
    "large": {"input": 8.0, "cache_write": 10.0, "cache_read": 0.8, "output": 24.0},
}

def calc_cost(tier, input_tokens, output_tokens,
              cache_read_tokens=0, cache_write_tokens=0):
    p = PRICE[tier]
    normal_in = max(input_tokens - cache_read_tokens - cache_write_tokens, 0)
    total = (normal_in * p["input"]
             + cache_write_tokens * p["cache_write"]
             + cache_read_tokens * p["cache_read"]
             + output_tokens * p["output"])
    return total / 1_000_000
```

不同平台的计价方式并不一样：有的对缓存读取打折但不额外收写入费，有的写入按 1.25 倍收费、读取按 0.1 倍收费，示例表里的系数只是演示。还有一种费用容易漏记：推理模型的思考 token 通常计入输出计费，流式响应被用户中途取消时，已经生成的 token 依然可能产生费用，日志里不要把失败或中断的请求直接丢掉。

## 请求分级与模型路由

不是所有请求都值得用最强模型。可以把任务先分几档：分类、抽取、改写、简短问答这类高频且判定标准明确的任务，优先用经过评测的小模型，必要时结合规则或本地量化模型；摘要、草拟回复用中等模型；需要多步推理、复杂工具规划、长文档综合的任务再路由到大模型。路由策略可以先用规则（意图、输入长度、租户套餐），再用一个小分类器判断复杂度，并记录每次路由选择的原因，方便事后按档位对账。

“小模型先答、置信度低再升级”是常见做法，但要算总账：如果升级率是三成，就意味着三成请求既付了小模型的钱又付了大模型的钱，还要多等一次延迟。因此要先在评测集上量出升级率和对最终质量的提升，再决定阈值。低置信度可以来自结构化输出的校验失败、检索证据不足，或者让模型在回答前给出 0 到 1 的自评分数，但自评分数需要校准，不能盲信。如果自建推理，多模型共享同一底座配合多 LoRA 是降低成本的有效方式，能避免为每个小任务占一整张卡。模型上下线要跟着评测走，路由规则本身也要有回归用例，否则一次 Prompt 调整可能让流量悄悄流向最贵的模型。

## 前缀缓存、结果缓存与语义缓存

缓存分几类，收益和风险各不相同。第一类是模型服务或推理框架提供的前缀缓存：把固定不变的 System Prompt、工具定义、长期参考资料放在消息最前面，把动态的用户输入放在最后。这段静态内容越长、复用越多，节省越明显。需要注意的是，很多平台对可缓存前缀有最小长度要求，常见门槛是 1024 token，有些模型更高；缓存也有有效期，通常是几分钟，也有更长 TTL 但写入价格更高。缓存写入通常比普通输入贵，读取便宜很多，所以只有在前缀会被反复命中时才划算；如果开头拼了时间戳、请求 ID 或每次变化的检索片段，缓存会直接失效。不同平台触发方式也不同，有的自动对长前缀缓存，有的需要显式标记缓存断点，接入前要看清楚计费和命中字段。

第二类是精确结果缓存。对完全相同的模型、提示词、参数和上下文，用哈希做键保存响应，适合幂等查询、文档翻译、批量分类等场景。键里必须包含模型版本、Prompt 版本、温度和 top_p 等采样参数以及租户，涉及权限或个性化数据时不能跨租户复用，有副作用的工具调用也不能缓存。缓存值要记录创建时间，模型或 Prompt 一升级就让旧键自然失效，不要手工清理完事。

第三类是语义缓存：把用户问题向量化，在历史问答里找相似度超过阈值的结果。它能覆盖措辞不同但意图相同的问题，适合 FAQ 类低风险问答。风险在于阈值设低了会答非所问，而且知识库更新、Prompt 升级后旧答案可能已经错误。实践里要按租户和 Prompt 版本隔离缓存，设置较短 TTL，保留审计抽样，不要把它用在需要实时数据或涉及个人权益的请求上。下面是一个基于 PostgreSQL 和 pgvector 的简化查询：

```python
def lookup_semantic_cache(cur, query_vec, tenant_id, prompt_version,
                          threshold=0.92):
    cur.execute(
        """
        SELECT answer, 1 - (embedding <=> %s::vector) AS sim
        FROM answer_cache
        WHERE tenant_id = %s
          AND prompt_version = %s
          AND expires_at > now()
        ORDER BY embedding <=> %s::vector
        LIMIT 1
        """,
        (query_vec, tenant_id, prompt_version, query_vec),
    )
    row = cur.fetchone()
    if row and row[1] >= threshold:
        return row[0]
    return None
```

这段 SQL 依赖 pgvector 的余弦距离操作符 `<=>`，返回的 `sim` 越大越相似。生产里要留意近似索引和租户过滤的配合：如果直接用 HNSW 索引搜索再按 `tenant_id` 过滤，可能因为候选集被其他租户占满而返回空结果，需要按租户分区、调整迭代扫描参数，或者接受先粗召回再过滤的额外开销。阈值本身也依赖 Embedding 模型和归一化方式，最好用一批标注过的相似、不相似问题对校准，而不是拍一个 0.9。

## 离线批处理与预算止损

离线任务优先走批处理接口：夜间生成摘要、历史数据回填、批量打标这类不要求实时响应的作业，提交异步批处理通常比在线接口便宜不少，常见价格大约是五折，代价是等待时间长、结果需要轮询或回调，部分平台承诺最长 24 小时完成。把这类任务从在线流量里拆出去，既能省钱，也能减少在线模型的排队压力。要注意批处理里的缓存命中通常是尽力而为，顺序不保证，别把成本模型建立在“批任务一定能吃满前缀缓存”的假设上。批任务还需要幂等提交和对账，避免超时后重复提交产生双份费用。

控制成本还要有硬边界。给租户和功能模块设置 token 预算与每日上限，单请求限制 `max_tokens`、工具调用最大轮数和总超时，重试必须带退避和上限。监控上按功能看单请求成本的分位数和趋势，出现异常突增时告警，比如同一请求哈希在短时间内被重复重试，往往就是死循环或下游故障。提示词本身也是成本来源：检索结果要去重、重排、控制 top-k，少放无关示例，长对话做摘要压缩，输出要求简洁明确，但任何压缩都要用评测集校验质量，不能为了省 token 悄悄把回答变差。

另外提醒几个常见误区：只在网关统计费用会漏掉直连调用；自建 GPU 看起来没有 per-token 账单，但闲置显卡同样在花钱；缓存键漏掉模型或 Prompt 版本，升级后会继续返回旧答案；缓存写入按溢价计费，如果前缀命中率很低，开缓存反而更贵。成本治理不是一次性的省钱活动，而是和稳定性一样需要持续看指标、做归因和回归的日常工作。先把归因和预算做扎实，再逐步上路由和缓存，改动时把成本指标和任务解决率放在同一张看板上对比，才不会省了钱却丢了质量。

## 参考文档

- [Prompt caching — Claude Platform Docs](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)
- [Batch processing — Claude Platform Docs](https://platform.claude.com/docs/en/build-with-claude/batch-processing)
- [Prompt caching — OpenAI API Docs](https://developers.openai.com/api/docs/guides/prompt-caching)
- [Batch API — OpenAI API Docs](https://developers.openai.com/api/docs/guides/batch)
- [Building a Cost-Optimized Chatbot with Semantic Caching — Databricks Blog](https://www.databricks.com/blog/building-cost-optimized-chatbot-semantic-caching)
