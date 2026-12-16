---
title: "推理模型初探：Reasoning Model 的调用与成本"
date: 2026-04-19 21:07:00
description: "拆解推理模型思考 token 的计费方式、延迟结构与上下文占用，给出按任务难度设置推理强度、输出上限和预算告警的方法，并总结工具调用循环等常见坑点。"
categories:
  - AI 工程
tags:
  - 推理模型
  - LLM
cover: /img/covers/reasoning-model-calling-cost.svg
---

拿一条示例请求对账：输入约两百多 token，最终答案不到两百 token，账单却按九百多输出 token 计费，差额几乎都来自 reasoning token。推理模型把「想」的过程也当成输出计费，于是调用方式、延迟预算和错误处理都跟普通对话模型不一样。如果只是把原来的模型名换掉，费用和超时大概率会一起失控。

<!-- more -->

## reasoning token 计在哪里

在 OpenAI 风格的响应里，`usage.completion_tokens` 已经把思考过程算进去，`completion_tokens_details.reasoning_tokens` 只是单独报出来；大部分供应商不返回完整思考文本，偶尔给一段摘要，但计费照算，而且通常按输出单价。`max_completion_tokens` 限制的也是「思考 + 可见输出」的总和，不是只限制最终答案。

这带来两个直接后果。第一，上下文窗口消耗比看起来大，多轮对话里如果服务端保留 reasoning item，下一轮输入也会变长。第二，结构化输出要留足余量：设了很小的输出上限，模型可能在思考阶段就用完预算，最终 JSON 被截断。

```python
response = client.chat.completions.create(
    model=REASONING_MODEL,
    messages=[{"role": "user", "content": prompt}],
    reasoning_effort=effort,            # low / medium / high，按任务配置
    max_completion_tokens=max_budget,   # 包含 reasoning token
)
u = response.usage
reasoning = getattr(u.completion_tokens_details, "reasoning_tokens", 0)
record(
    total_out=u.completion_tokens,
    reasoning_out=reasoning,
    cost_usd=estimate_cost(u.prompt_tokens, u.completion_tokens),
)
```

不同厂商的字段名和行为不完全一致，网关层最好把它归一化成自己的 usage 结构，否则统计口径很容易各说各话。

## 延迟结构：思考阶段没有可见输出

推理模型的耗时主要集中在首 token 之前。流式接口也一样：要么先推送思考摘要，要么很长时间没有任何可见内容，最后才连续吐出答案。很多团队照搬普通模型的十秒首包超时，结果高难度请求全死在网关，而模型其实还在正常计算。

实践里我会把超时拆成四段：连接与排队超时、首事件超时（比普通模型放大几倍）、流式块间空闲超时、总截止时间。总截止时间还要覆盖重试，不能让一次重试把预算翻倍。另外，推理强度不是无级旋钮，多数只提供 low/medium/high 几档，高强度的收益在简单任务上几乎为零，却让延迟和费用明显上升。

## 按难度选择强度与预算

最简单有效的办法是在入口做一次轻量分类：分类、抽取、改写、固定格式转换走普通模型或低强度；需要多步约束、数学推理、复杂代码修复的再走中高强度。不要把选择权直接交给调用方默认拉满，否则大家都会选最高档。

预算控制要同时设三道闸：单请求 `max_completion_tokens`、租户或任务级每日 token 预算、以及 reasoning 占比告警。下面是一个常见的路由配置思路：

```yaml
routes:
  - match: ["intent.classify", "text.rewrite"]
    model: small-chat-model
    reasoning_effort: none
    max_completion_tokens: 512
  - match: ["code.review", "ticket.triage"]
    model: reasoning-model
    reasoning_effort: medium
    max_completion_tokens: 2048
    timeout_ms: 90000
    max_reasoning_ratio: 0.85   # 超过则告警并抽样排查
  - match: ["sql.diagnose"]
    model: reasoning-model
    reasoning_effort: high
    max_completion_tokens: 4096
    timeout_ms: 180000
```

告警阈值别拍脑袋，先跑一批代表性样本，看不同任务的 reasoning token 分布，再定 P95 附近的值。线上如果某个提示词修改后 reasoning 占比突然升高，往往说明指令变模糊或示例变多了。

## 几个容易踩的坑

- **工具调用循环放大成本**：每多一轮工具调用，模型都可能重新思考一遍，多轮循环的 token 可能是单次的数倍。必须限制最大轮数、每轮输出上限和整条轨迹的总预算。
- **不要解析思考链做业务判断**：思考内容可能被省略、加密或格式变化，业务逻辑只能依赖最终结构化输出；需要审计时存摘要即可，并注意隐私过滤。
- **推理模型与缓存**：前缀缓存主要省输入 token，思考部分不会跨请求复用；共享系统提示词仍有价值，但别指望缓存显著降低高强度推理请求的费用。
- **采样参数受限**：部分推理模型不支持或忽略 temperature、top_p，老代码里依赖随机性做多样本投票的逻辑要单独适配。
- **超时后的重复计费**：客户端超时断开不一定代表服务端停止计费；服务端最好传入 deadline，网关侧记录请求是否完成结算。

## 小结

推理模型不是「更聪明的聊天模型」，而是一类延迟靠前、按思考量计费的新接口。把 reasoning token 纳入监控，按任务难度路由强度，设好总预算与分段超时，再专门处理工具调用循环，比单纯换一个更强模型更能控制成本。
