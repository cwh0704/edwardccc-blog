---
title: "LLM 应用架构：网关、编排、缓存与评测"
date: 2024-02-08 21:16:00
description: "从模型网关、编排层、语义缓存、可观测性和离线评测几个层面，梳理生产级大模型应用的分层架构，并给出路由降级配置与缓存、评测中的关键取舍。"
categories:
  - AI 工程
tags:
  - LLM
  - 架构
cover: /img/covers/llm-app-architecture-gateway-orchestration.svg
---

一个 RAG 问答 Demo 接上真实流量后，先出问题的通常是超时、限流和账单，而不是答案质量；答错了没人说得清原因，也会很快变成投诉。普通微服务同样会遇到这些，但大模型应用有三点不同：外部模型调用慢且不稳定，输出是非确定性的，成本直接和输入输出 token 数挂钩。所以只在业务里包一层 SDK 不够，需要把入口、模型网关、编排、缓存、可观测性和评测分开看。

按一次请求的流向拆开，会更容易判断每一层该放在哪里、什么时候还不该引入。

<!-- more -->

## 分层结构：网关与编排各管什么

一次请求大致经过：客户端 → API 网关（鉴权、按用户限流、配额、审计）→ 模型网关（统一模型接口、路由、降级、key 管理、超时重试、token 记账、敏感信息过滤）→ 编排层（提示词组装、检索、工具调用循环、流式输出、会话状态）→ 模型或本地推理服务。旁边还有两个支撑系统：可观测性负责 trace、prompt 版本和成本，评测系统负责离线回归和线上反馈。

这里最容易混淆的是 API 网关和模型网关。前者保护你的系统不被滥用，后者解决“怎么安全、稳定、便宜地调用多个模型”。内部最好约定一个 OpenAI 兼容的请求格式作为契约，业务代码只认这个格式，网关后面接哪家模型、是否走自建推理服务都不影响上层；切换供应商时只需要改路由配置。网关要自己完成供应商适配，包括系统消息和角色映射、停止符、JSON 输出模式差异、流式事件格式转换，不能把某家 SDK 的类型泄漏到业务层。模型名也建议用别名而不是直接写供应商型号，方便灰度切换和回滚。

多模型路由的典型策略包括按任务分级：分类、抽取、改写用便宜的小模型，复杂推理用大模型；按租户分层；按模型健康度熔断切备用。一份示意配置：

```yaml
routes:
  - name: classify
    when: { task: classify }
    primary:
      provider: local
      model: mistral-7b-instruct
      timeout_ms: 2500
    fallback:
      provider: cloud-a
      model: gpt-3.5-turbo
      timeout_ms: 5000
    max_output_tokens: 128
  - name: answer
    when: { task: answer }
    primary:
      provider: cloud-a
      model: gpt-4-turbo-preview
      connect_timeout_ms: 2000
      first_token_timeout_ms: 8000
      total_timeout_ms: 45000
    fallback:
      provider: cloud-b
      model: claude-2.1
    retry:
      max_attempts: 2
      on: [timeout, rate_limited]
```

配了备用模型不代表切换时没有代价：不同模型的上下文窗口、System Prompt 敏感度、JSON 约束和工具调用格式都有差异，Prompt 和评测集必须在备用模型上也跑一遍，否则降级只保证了接口可用，答案质量可能直接塌掉。

流式场景有个特殊问题：SSE 已经向客户端吐出部分内容后才发现超时或错误，无法静默重试，只能在协议层发送错误事件让前端提示“重新生成”，并且要在客户端断开时主动取消上游请求，避免继续计费。重试策略要区分阶段：连接失败、限流和首 token 之前的 5xx 可以退避重试，已经输出 token 之后的失败不能重放；400、401 这类请求或配置错误重试多少次都没用：

```python
RETRYABLE = {408, 429, 500, 502, 503, 504}

def should_retry(status_code: int, attempt: int, first_token_sent: bool,
                 max_attempts: int = 2) -> bool:
    # 已经向客户端吐过 token，重放会导致内容重复
    if first_token_sent or attempt + 1 >= max_attempts:
        return False
    # 4xx 多是请求格式、鉴权或额度问题，重试只会浪费配额
    return status_code in RETRYABLE
```

配额按租户和模型分别统计 token 消耗，比单纯限制请求数更贴近真实成本。还要给整次请求设一个总 deadline，重试和降级共享这个预算，否则一次请求把多层超时叠起来，用户早就关页面了后端还在重试。

## 编排层：显式流水线优于黑盒链

LangChain、LlamaIndex 这类框架在 2023 年迭代很快，适合快速验证，但上线后更稳妥的做法是把关键链路写成显式的、可单步测试的流水线：改写问题 → 权限过滤 → 检索 → 重排 → 组装上下文 → 调模型 → 校验引用 → 返回。每一步输入输出都有类型和 trace，可以单独评测和缓存。上下文组装时先按 tokenizer 算预算，为输出留出 `max_tokens`，再按相关性截断或摘要旧历史，比直接把所有召回片段拼进去可靠得多。

工具调用（function calling）本质是一个循环：模型要求调用工具，框架校验参数、执行、把结果回填给模型，直到产出最终回答。这个循环必须设置最大轮数、单次工具超时、参数白名单和结果截断，写操作类工具要幂等或要求人工确认，防住模型死循环或误操作。工具返回内容同样要当作不可信数据处理，文档、网页和用户输入里都可能藏着指令，代码层的权限检查比系统提示里的约束可靠。

## 语义缓存能复用到什么程度

缓存分两层。精确缓存把规范化后的请求做 hash，命中直接返回，键里至少要包含模型及版本、采样参数、系统提示和模板版本、工具 schema 版本、租户以及知识库版本，漏掉任何一项都可能把不适用的答案返回给下一个人。语义缓存则把问题向量化，在相似度超过阈值时复用旧答案，能覆盖同义改写，但用错地方代价很大。实现时至少要带上租户、模型、embedding 模型版本、提示词版本和文档版本等过滤条件，阈值必须用真实问题对校准，并且只对答案稳定、与权限无关的知识类问题启用：

```python
def lookup_semantic_cache(question: str, tenant: str, threshold: float = 0.94):
    q_vec = embed(question)
    hits = vector_store.search(
        q_vec, top_k=1,
        filter={
            "tenant": tenant,
            "model": MODEL_NAME,
            "embedding_model": EMBEDDING_VERSION,
            "prompt_version": PROMPT_VERSION,
            "doc_version": KB_VERSION,
        },
    )
    if hits and hits[0].score >= threshold:
        return hits[0].payload["answer"]
    return None
```

这里的 0.94 只是示意值，不同 embedding 模型的相似度分布差别很大，同一个阈值在某个模型上可能过严、换一个模型就过松。阈值用得不对，常见几种后果：阈值偏低会把“退款政策”和“退款流程”混成同一个答案，否定句和带数字的条件尤其容易误命中；知识库更新后旧答案必须失效，可以在缓存键里带文档版本或按租户批量清空；带工具调用、实时查询和个性化数据的回答不能缓存；多租户系统如果过滤条件写漏，会把 A 租户的答案发给 B 租户。语义缓存要暴露命中率、误命中抽检和平均相似度，不能只看命中率。

## 可观测性与评测：回答“为什么答错”

生产 LLM 应用通常不缺日志，缺的是把一次回答拆开看的能力。每个请求至少记录：trace_id、租户、prompt 版本、模型和参数、检索命中的文档 id 与分数、输入输出 token、各阶段耗时（排队、检索、重排、首 token、解码）、finish_reason、是否命中缓存、工具调用记录。trace 最好按请求、检索、模型调用、工具调用分层，完整 prompt 和回答可以采样落盘到独立存储，但要做脱敏和访问控制，保留期按合规要求设置，不要把大段提示词塞进指标标签造成高基数。

有了这些记录，用户投诉时才能判断是检索没召回、上下文被截断、提示词改坏了、模型本身出错，还是缓存返回了过期答案。成本也要按租户、模型和功能拆开看，否则月底只知道总账单涨了，不知道是哪条链路造成的。

评测要分两层。离线层维护一套带标准答案和证据文档的评测集，每次改提示词、换模型、调检索参数都跑回归：检索看 recall@k 和 MRR，生成看正确性、引用是否真的支持结论、格式合规，拒答类问题单独统计，并按单跳事实、多跳、汇总、不可答等类型分桶。用 LLM 当裁判能省人力，但它有位置偏差、偏爱更长回答和偏爱自家模型的倾向；需要先用人工标注校准，固定裁判模型版本和评分提示词，比较两个版本时随机交换 A/B 顺序或两边各判一次，否则分数没有可比性。线上层收集用户点赞点踩、转人工率、追问率、无答案率和抽样人工复核，作为真实分布的信号。评测集本身也要防止过拟合，留一部分不参与日常调参的 holdout 样本，定期补充新问题。

## 什么时候不要上全套

整套架构不是一开始都要建。比较务实的起点是：统一模型网关 + 全链路 trace 与 token 记账 + 一个几十到上百条问题的离线评测集。先把这三件事做扎实，再根据实际痛点加语义缓存、多模型路由和复杂编排。过早引入多个框架、缓存和自动路由，会让系统难以调试；在连答案为什么错都说不清的时候，增加层级只会增加排障成本。

## 参考文档

- [Cloudflare AI Gateway Docs — Features](https://developers.cloudflare.com/ai-gateway/features/)
- [OpenAI API — Evaluation Best Practices](https://developers.openai.com/api/docs/guides/evaluation-best-practices)
- [Chip Huyen — Building LLM Applications for Production](https://huyenchip.com/2023/04/11/llm-engineering.html)
- [Eugene Yan — Patterns for Building LLM-based Systems & Products](https://eugeneyan.com/writing/llm-patterns/)
- [Azure Architecture Center — Baseline Chat Reference Architecture](https://learn.microsoft.com/en-us/azure/architecture/ai-ml/architecture/baseline-microsoft-foundry-chat)
