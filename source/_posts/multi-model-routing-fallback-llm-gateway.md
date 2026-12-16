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

有一次晚高峰，主模型供应商开始大面积返回 429，网关按配置切到了备用模型，请求成功率很快就恢复了。第二天却收到业务方反馈：一些流式输出的答案前半段还是主模型的口吻，后半段变成了备用模型的措辞，有个工具调用甚至拼出了半截 JSON，解析直接报错。那次故障让我意识到，多模型路由最难的不是“选哪家”，而是把降级发生的时机和边界定清楚。网关的总体职责之前写过，这次专门讨论路由与 fallback 的设计。

<!-- more -->

## 路由不只看价格

一个实用的路由策略至少要同时考虑四类因素。第一是**能力**：上下文长度、是否支持工具调用、结构化输出、视觉输入、推理模式等。不同供应商的参数名和能力边界都不一样，路由前必须过一遍能力矩阵，不能把带图片的请求发给只收文本的模型。第二是**成本**：输入输出单价、缓存命中的折扣、推理 token 的计费方式都不同，同一个任务可以按复杂度分档，简单分类走小模型，复杂生成再走强模型。第三是**延迟**：首 token 时间（TTFT）和总耗时是两回事，流式交互对 TTFT 更敏感，批量摘要才看总耗时；应该按任务类型统计分位延迟，而不是拿全局平均值做决策。第四是**健康与配额**：供应商侧的限流、某个模型区域的抖动，以及租户自己的预算和并发上限。

这些维度之间经常冲突。最便宜的模型可能在长上下文下超时，备用供应商支持工具调用但计费更高，健康检查通过不代表该模型的配额还没耗尽。工程上我会把策略写成可热更新的配置，把“模型别名”和具体模型解耦，业务只调用 `chat-default` 这类别名，别名下挂一组目标及优先级：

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

## Fallback 的真实语义：已经输出就不能悄悄换

降级前先给错误分类。连接失败、TLS 握手失败、上游 5xx、429（结合 `Retry-After` 和剩余时间预算判断）、等待首 token 超时，这些通常可以换一个目标重试；参数非法、鉴权失败、上下文超长、内容策略拒绝则不应重试，换供应商也不会成功，尤其是内容安全拒绝，绕过一家去问另一家并不合适。超时也要分层：连接超时、首 token 超时、流中 chunk 间隔超时、整次请求截止时间，网关的截止时间要留出换目标的余量，否则第一个目标耗完预算，后面想降级也没时间了。

流式响应是最大的边界。在还没有向客户端写出任何字节之前，切换上游是透明的；一旦首块内容已经发出，后续再换供应商就会拼出一段混合输出，工具调用的增量结构也可能完全对不上。因此我一般要求：要么收到首个有效事件后再提交响应，上游若在此之前失败还能切换；要么在流中失败时直接中断，通过明确的错误事件告知调用方，由调用方决定是否用同一个请求 ID 重试（重新生成一整段）。为了省事把整段响应缓冲完再输出并不可取，那等于放弃了流式体验。非流式请求的约束少一些，只要总耗时没超预算就可以切换，但依然要限制总尝试次数。

```python
class FatalUpstreamError(Exception):
    """换供应商也不会成功的错误：参数非法、上下文超限、内容策略拒绝等。"""

RETRYABLE_STATUS = {429, 500, 502, 503, 504}

async def stream_with_fallback(route, req, client, deadline_ms):
    started = monotonic_ms()
    last_err = None
    for target in iter_targets(route, req):
        budget = deadline_ms - (monotonic_ms() - started)
        if budget <= 0 or not supports(target, req):
            continue
        committed = False
        try:
            first = await client.first_event(target, req, timeout_ms=min(target.timeout_ms, budget))
            committed = True            # 此刻之前没向客户端写过任何内容
            yield first
            async for chunk in client.rest(target, req):
                yield chunk
            return
        except Exception as exc:
            if committed:
                raise StreamInterrupted(target.provider, str(exc)) from exc
            if isinstance(exc, FatalUpstreamError) or getattr(exc, "status_code", None) not in RETRYABLE_STATUS:
                raise
            last_err = exc
            record_fallback(route.alias, target.provider, exc)
    raise last_err or UpstreamUnavailable("no eligible target")
```

上面省略了目标选择、能力检查等适配层辅助函数，重点在失败分类和提交点的判断。重试还有成本问题。上游超时并不代表它没处理请求，重试可能产生两次计费；有幂等键的供应商应透传请求 ID，日志里按每次尝试记录 token 和耗时，才能算出降级带来的额外成本比例。整体上要设最大尝试次数和退避加抖动，避免供应商抖动时全量请求同时重试把对方和我们自己都压垮。

## 配额、熔断与缓存粘性

熔断器应该按“供应商 + 模型 + 凭据”的粒度做滑窗统计，而不是整个供应商一刀切：某个模型限流不代表其他模型不可用，429 比例高和连续 5xx 的处置也不同。打开后放少量探测请求，恢复后逐步放量。租户配额则常用虚拟 key 绑定 RPM、TPM 和每日预算，网关多副本共享 Redis 计数，调用前按输入估算加 `max_tokens` 做预留，响应后用实际 usage 结算，Redis 故障时是放行还是拒绝要按路由重要性提前定好。

另一个容易被忽略的点是缓存粘性。主流供应商都提供前缀缓存，命中后输入 token 价格和 TTFT 都明显下降。如果同一租户、同一段系统提示词的请求被轮流分到不同供应商，缓存命中率会很难看；固定会话或租户到同一目标能省钱，但也会牺牲负载均衡，需要按目标容量设权重并在故障时接受缓存失效。最后是质量问题：降级到弱模型后错误率下降了，答案质量可能悄悄变差。响应里应带上实际使用的模型和是否发生过降级，配合离线评测集和降级率告警，别让“自动恢复”变成客服投诉的来源。

## 供应商锁定与接口边界

网关对外暴露统一的请求和响应结构是对的，但“兼容 OpenAI 格式”不等于抹平差异：工具调用的细节、token 计数、内容过滤、限流语义、缓存行为各不相同。规范化的同时要保留一个受控的透传字段，并把每个目标的能力和限制写进配置而不是散落在代码里。真正防锁定靠的是两件事：提示词和评测集定期在至少两个供应商上回归，业务侧接受可配置的质量阈值；以及把路由、用量和成本数据掌握在自己手里，切换供应商时能算清楚账，而不是等出事才发现只有一条路可走。
