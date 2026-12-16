---
title: "推理模型初探：Reasoning Model 的调用与成本"
date: 2026-04-19 21:07:00
description: "推理模型的思考 token 按输出计费，还占用上下文和延迟预算。拆解 usage 字段、分段超时与按难度路由推理强度的方法，并总结工具调用循环、缓存和重复计费几个坑。"
categories:
  - AI 工程
tags:
  - 推理模型
  - LLM
cover: /img/covers/reasoning-model-calling-cost.svg
---

拿一条示例请求对账：输入约两百多 token，最终答案不到两百 token，账单却按九百多输出 token 计费，差额几乎都来自 reasoning token。推理模型把“想”的过程也当成输出计费，于是调用方式、延迟预算和错误处理都跟普通对话模型不一样。如果只是把原来的模型名换掉，费用和超时大概率会一起失控。

<!-- more -->

## reasoning token 计在哪里

在 OpenAI 风格的响应里，`usage.completion_tokens` 已经把思考过程算进去，`completion_tokens_details.reasoning_tokens` 只是单独报出来；思考文本通常不直接返回，偶尔给一段摘要，但计费照算，而且按输出单价。`max_completion_tokens`（Responses API 里对应 `max_output_tokens`）限制的是思考、可见输出和格式 token 的总和，不是只限制最终答案。思考 token 虽然看不见，仍会占用上下文窗口。

不同厂商的接口形态不完全一样。Anthropic 的扩展思考通过 `thinking: {"type": "enabled", "budget_tokens": N}` 开启，`budget_tokens` 至少 1024，并且必须小于 `max_tokens`；思考内容以摘要加签名的形式返回，同样按输出 token 计费，多轮工具调用时还要把带签名的思考块原样传回。Gemini 这类接口则提供 `thinkingBudget` 一类的预算参数。网关层最好把这些字段归一化成自己的 usage 结构，否则统计口径很容易各说各话。

```python
from openai import OpenAI

client = OpenAI()

response = client.chat.completions.create(
    model=REASONING_MODEL,
    messages=[{"role": "user", "content": prompt}],
    reasoning_effort=effort,             # 取值随模型而变，常见 none / low / medium / high
    max_completion_tokens=max_budget,    # 同时限制思考、可见输出和格式 token
)
u = response.usage
details = u.completion_tokens_details
reasoning_tokens = getattr(details, "reasoning_tokens", 0) or 0
cached_input = getattr(getattr(u, "prompt_tokens_details", None), "cached_tokens", 0) or 0

if response.choices[0].finish_reason == "length":
    metrics.increment("llm.truncated", model=REASONING_MODEL)

record(
    input_tokens=u.prompt_tokens,
    cached_input_tokens=cached_input,
    output_tokens=u.completion_tokens,
    reasoning_tokens=reasoning_tokens,
    visible_output_tokens=u.completion_tokens - reasoning_tokens,
    cost_usd=estimate_cost(u.prompt_tokens, u.completion_tokens, cached_input),
)
```

这带来两个直接后果。上下文窗口消耗比看起来大，多轮对话里如果服务端保留并回传 reasoning item，下一轮输入也会变长；同时结构化输出要留足余量，设了很小的输出上限，模型可能在思考阶段就用完预算，最终 JSON 被截断甚至完全没有可见内容。

## 延迟结构：思考阶段没有可见输出

推理模型的耗时主要集中在首 token 之前。流式接口也一样：要么先推送思考摘要事件，要么很长时间没有任何可见内容，最后才连续吐出答案。很多团队照搬普通模型的十秒首包超时，结果高难度请求全死在网关，而模型其实还在正常计算。启用交错思考后，模型可能在工具调用之间穿插可见输出，但这不改变高推理强度下长尾延迟很重的事实。

超时最好拆成四段：连接与排队超时、首事件超时、流式块间空闲超时、包含重试的总截止时间。首事件超时要比普通模型放宽，但总截止时间必须卡死，否则一次重试就把预算翻倍。推理强度也不是无级旋钮，多数模型只提供有限档位，例如 none、minimal、low、medium、high 或更高档，具体支持哪些值取决于模型；高强度的收益在简单任务上几乎为零，却让延迟和费用明显上升。

## 按难度选择强度与预算

最简单有效的办法是在入口做一次轻量分类：分类、抽取、改写、固定格式转换走普通模型或低强度；需要多步约束、数学推理、复杂代码修复的再走中高强度。不要把选择权直接交给调用方默认拉满，否则所有业务都会选最高档。路由表要版本化，并记录每条路由对应的模型、强度和成本，模型供应商升级时重新评测。

预算控制要同时设三道闸：单请求 `max_completion_tokens`、租户或任务级周期 token 预算、reasoning 占比告警。上下文预算也要预留推理空间，长文档 RAG 别刚好塞满窗口，否则思考没地方展开，容易直接截断。下面是一个常见路由配置：

```yaml
routes:
  - match: ["intent.classify", "text.rewrite"]
    model: small-chat-model          # 普通模型，不传 reasoning 参数
    max_completion_tokens: 512
    timeout_ms: 15000
  - match: ["code.review", "ticket.triage"]
    model: reasoning-model
    reasoning_effort: medium
    max_completion_tokens: 2048
    timeout_ms: 90000
    max_reasoning_ratio: 0.85        # 超过则告警并抽样排查
  - match: ["sql.diagnose"]
    model: reasoning-model
    reasoning_effort: high
    max_completion_tokens: 4096
    timeout_ms: 180000
```

告警阈值先跑一批代表性样本，看各任务 reasoning token 的 P50 和 P95 再定。线上如果某个提示词修改后 reasoning 占比突然升高，往往说明指令变模糊、示例变多或输出 schema 变复杂；预算紧张时可以考虑降一档强度，前提是离线评测确认质量没有跌破下限。

## 几个容易踩的坑

- **工具调用循环放大成本**：每多一轮工具调用，模型都可能重新思考一遍，回传的 reasoning item、工具结果都会进入下一轮输入，整条轨迹的 token 可能是单次的数倍。必须限制最大轮数、每轮输出上限和整条轨迹的总预算，并裁剪冗长的工具输出。
- **不要解析思考链做业务判断**：思考内容可能被省略、加密或改成另一种摘要格式，业务逻辑只能依赖最终结构化输出；需要审计时存摘要即可，并做隐私过滤，带签名的思考块不要跨用户复用或写进普通日志。
- **推理模型与缓存**：前缀缓存主要省输入 token，思考阶段生成的 token 不会跨请求命中缓存；共享的系统提示词和工具定义仍有价值，但别指望缓存显著降低高强度推理请求的费用。如果供应商支持回传加密的 reasoning item，那部分会作为后续输入重新计费，缓存命中与否按各自规则计算。缓存键也要把模型、提示词版本和 reasoning 强度算进去。
- **采样参数受限**：部分推理模型不支持或忽略 temperature、top_p、top_k，老代码里依赖随机性做多样本投票的逻辑要单独适配，必要时换回普通模型。
- **超时后的重复计费**：客户端超时断开不一定代表服务端停止生成和计费；服务端最好把 deadline 传给上游或调用取消接口，并记录请求是否完成结算。重试时也要接受同一请求可能被计费两次的现实。
- **输出预算被思考吃光**：`finish_reason` 为长度限制时，可见答案可能是空的或半截 JSON，不要盲目解析，先区分是提高输出上限、降强度还是换模型更划算。

## 落地顺序：先测分布，再定路由

比较稳妥的顺序是先按任务采集 reasoning token 和延迟分布，算出每个任务在不同强度档位下的质量与成本；再据此定路由表、单请求上限和周期预算；最后把 reasoning 占比、截断率、每成功任务成本纳入看板。对高强度路线保留抽样复核，模型或提示词变更后重跑一遍评测。把推理模型当成一类延迟靠前、按思考量计费的接口来设计调用链，比单纯换一个更强模型更能控制成本。

## 参考文档

- [OpenAI API Docs — Reasoning models](https://developers.openai.com/api/docs/guides/reasoning)
- [Claude Platform Docs — Extended thinking](https://platform.claude.com/docs/en/build-with-claude/extended-thinking)
- [Gemini API Docs — Gemini thinking](https://aistudio.google.com/docs/thinking)
- [DeepSeek API Docs — Thinking Mode](https://api-docs.deepseek.com/guides/thinking_mode/)
- [OpenAI — Learning to reason with LLMs](https://openai.com/index/learning-to-reason-with-llms/)
