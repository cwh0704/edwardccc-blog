---
title: "多模型路由与 Fallback：LLM Gateway 设计"
date: 2025-09-25 20:17:00
description: "围绕成本、延迟、能力与健康状态设计多模型路由和降级链，讨论流式响应的重试边界、幂等与配额、缓存粘性以及供应商锁定等 LLM Gateway 的关键取舍。"
categories:
  - AI 工程
tags:
  - LLM Gateway
  - 路由
cover: /img/covers/multi-model-routing-fallback-llm-gateway.svg
---

流式输出跑到一半，上游开始返回 429，网关切到备用模型，结果同一个回答前半段是主模型的口吻，后半段换成了备用模型的措辞；正在进行工具调用时，增量 JSON 还可能拼不完整导致解析失败。多模型路由真正难的地方，是把降级时机和边界定清楚：哪些错误能换目标重试，哪些一旦输出内容就不能再回头。

<!-- more -->

## 路由维度：能力、成本、延迟与健康

一个实用的路由策略至少要同时看四类因素。**能力**包括上下文长度、工具调用、结构化输出、视觉输入、推理模式等，不同供应商的参数名和限制差异很大，路由前必须过一遍能力矩阵，不能把带图片的请求发给纯文本模型。**成本**不只看输入输出单价，还要算缓存命中的折扣、推理 token 的计费方式，同一个任务可以按复杂度和风险分档，简单分类走小模型，复杂生成再走强模型。**延迟**要区分首 token 时间（TTFT）和总耗时，流式交互对 TTFT 更敏感，批量摘要更看总耗时，指标应按任务类型统计分位数，全局平均值容易掩盖长尾。**健康与配额**则包括供应商限流、单模型或单区域的抖动，以及租户自己的预算和并发上限。

这些维度经常互相冲突：最便宜的模型在长上下文下可能超时，备用供应商支持工具调用但价格更高，健康检查通过也不代表配额还没耗尽。工程上适合把策略写成可热更新的配置，把“模型别名”和具体模型解耦，业务只调用 `chat-default` 这类别名，别名下挂一组目标及优先级：

```yaml
routes:
  - alias: chat-default
    strategy: priority
    targets:
      - provider: openai
        model: gpt-4o-2024-11-20   # 固定快照版本，避免供应商更新别名
        priority: 1
        timeout_ms: 8000
      - provider: azure-openai
        deployment: order-gpt4o    # Azure 按部署名调用，配置里映射回同一快照
        model: gpt-4o-2024-11-20
        priority: 1
        timeout_ms: 8000
      - provider: anthropic
        model: claude-sonnet-4-20250514
        priority: 2
        timeout_ms: 15000
    fallback_on: [connect_error, timeout_ttft, rate_limited, upstream_5xx]
    no_fallback_on: [invalid_request, content_policy, context_length]
    budget_ms: 25000
    max_attempts_total: 3
```

## Fallback 的语义：已经输出就不能悄悄换

降级前先做错误分类。连接失败、TLS 握手失败、上游 5xx、429、等待首 token 超时，通常可以换一个目标重试；429 要结合 `Retry-After` 和剩余时间预算判断，预算不够就直接换备用。参数非法、上下文超长、内容策略拒绝不应重试，换供应商也不会成功；内容安全拒绝尤其不适合绕过一家去问另一家。鉴权失败要看原因：如果是某个目标的凭据失效，应把该目标标为不健康并切换到其他目标，同一目标重试没有意义。超时也要分层：连接超时、首 token 超时、流中 chunk 间隔超时和整次请求截止时间，网关的截止时间要给换目标留出余量，否则第一个目标耗完预算，后面想降级也没时间。

流式响应是最大的边界。在向客户端写出首个有效内容块之前，切换上游是透明的；注意不少供应商会先发角色声明、`message_start` 或空增量事件，这些事件还没有可见内容，不应过早提交响应。一旦首段文本或工具调用增量已经发出，再换供应商就会拼出混合输出，工具调用的索引和 ID 也可能对不上。因此网关要么把提交点放在首个有效内容块之后再向前转发，上游在此之前失败还能切换；要么在流中失败时直接中断，发送明确的错误事件，由调用方用同一个请求 ID 重新生成整段。把整段响应缓冲完再输出能规避拼接问题，但牺牲流式体验，只适合短输出；非流式请求只要总耗时没超预算就可以切换，同样要限制总尝试次数。

```python
class FatalUpstreamError(Exception):
    """换供应商也不会成功的错误：参数非法、上下文超限、内容策略拒绝等。"""

class RetryableTransportError(Exception):
    """连接失败、TLS 错误、断流等没有 HTTP 状态码的可重试错误。"""

RETRYABLE_STATUS = {429, 500, 502, 503, 504}

def can_failover(exc):
    if isinstance(exc, FatalUpstreamError):
        return False
    status = getattr(exc, "status_code", None)
    if status is not None:
        return status in RETRYABLE_STATUS
    return isinstance(exc, (RetryableTransportError, TimeoutError, OSError))

async def stream_with_fallback(route, req, client, deadline_ms):
    started = monotonic_ms()
    last_err = None
    for target in iter_targets(route, req):
        budget = deadline_ms - (monotonic_ms() - started)
        if budget <= 0 or not supports(target, req):
            continue
        committed = False
        try:
            first = await client.first_content(target, req,
                                               timeout_ms=min(target.timeout_ms, budget))
            committed = True            # 首个有效内容块；此前客户端没收到任何内容
            yield first
            async for chunk in client.rest(target, req):
                yield chunk
            return
        except Exception as exc:
            if committed:
                raise StreamInterrupted(target.provider, str(exc)) from exc
            if not can_failover(exc):
                raise
            last_err = exc
            record_fallback(route.alias, target.provider, exc)
    raise last_err or UpstreamUnavailable("no eligible target")
```

上面省略了目标选择、能力检查和事件缓冲等适配层辅助函数，重点在失败分类和提交点判断。重试还有成本问题：上游超时并不代表它没处理请求，重试可能产生两次计费。支持幂等键的供应商应透传请求 ID，日志里按每次尝试记录 token、耗时和是否计费，才能算出降级带来的额外成本比例。整体还要设最大尝试次数和带抖动的指数退避，避免供应商抖动时全量请求同时重试，把对方和自己都压垮。

## 配额、熔断与缓存粘性

熔断器适合按“供应商 + 模型 + 凭据”的粒度做滑窗统计，避免整个供应商一刀切：某个模型限流不代表其他模型不可用，429 比例高和连续 5xx 的处置也不同。打开后放少量探测请求，恢复后逐步放量。租户配额常用虚拟 key 绑定 RPM、TPM 和每日预算，网关多副本共享 Redis 计数：调用前按输入估算加 `max_tokens` 做预留，响应后用实际 usage 结算；Redis 故障时放行还是拒绝，要按路由的重要性和预算超支风险提前定好。

另一个容易被忽略的点是缓存粘性。主流供应商都提供前缀缓存，但生效条件不同：有的自动缓存超过 1024 token 的稳定前缀，命中后输入 token 大约五折；有的需要在内容块上显式标记 `cache_control`，默认缓存 5 分钟，写入按 1.25 倍计费，命中读取约为一成价格，而且 Sonnet 这类模型也要求前缀不少于 1024 token。同一租户、同一段系统提示词的请求被轮流分到不同供应商，缓存命中率会很难看。按租户或会话做粘性路由能省钱，但会牺牲负载均衡，需要按目标容量设权重，并在故障切换时接受缓存失效和成本上升。缓存键里也不要混入每轮变化的时间戳或随机示例，否则前缀永远命不中。

质量维度同样要关注：降级到弱模型后错误率可能下降了，答案质量却悄悄变差。响应里应带上实际使用的模型和是否发生过降级，配合离线评测集和降级率告警，避免自动恢复变成客服投诉的来源。

## 接口边界与供应商锁定

对外暴露统一的请求和响应结构是对的，但“兼容 OpenAI 格式”不等于抹平差异：工具调用细节、token 计数、内容过滤、限流语义、JSON Schema 支持范围和缓存行为都不相同。规范化时保留一个受控的透传字段，把各目标的能力与限制写进配置，避免散落在 `if provider == ...` 分支里。响应中的 usage、finish reason 和错误码也要归一，上层才能统一做预算和重试。

真正防锁定靠两件事：提示词、工具定义和评测集定期在至少两个供应商上回归，业务侧接受可配置的质量阈值；以及把路由、用量和成本数据留在自己手里，切换供应商时能算清楚迁移成本和效果差异。否则等到主供应商涨价、限流或调整模型退役时间，才发现只有一条路可走。

## 参考文档

- [LiteLLM Router — Load Balancing](https://docs.litellm.ai/docs/routing)
- [LiteLLM Fallbacks (Provider Failover)](https://docs.litellm.ai/docs/proxy/reliability)
- [Cloudflare AI Gateway — Fallbacks](https://developers.cloudflare.com/ai-gateway/configuration/fallbacks/)
- [Claude Docs — Prompt Caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)
- [Your LLM provider will go down, but you don’t have to](https://www.assembled.com/blog/your-llm-provider-will-go-down-but-you-dont-have-to)
