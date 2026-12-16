---
title: "AI 后端的稳定性：超时、重试、降级与幂等"
date: 2026-05-10 22:34:00
description: "把 LLM 调用当作不稳定外部依赖治理，从分层超时、重试预算、熔断降级到幂等键和结果缓存，给出 Java 与 SQL 示例，并总结重试放大、流式重放和指标监控的边界。"
categories:
  - AI 工程
tags:
  - 稳定性
  - LLM
cover: /img/covers/ai-backend-stability-timeout-retry-fallback.svg
---

一次上游模型服务的网络抖动，让一个普通的后端接口把线程池打满：平时两秒返回的请求变成几十秒才失败，客户端重试叠加上游默认重试，告警响起时故障已经从模型供应商扩散到整个服务。那次之后，我们把 LLM 调用按「不稳定第三方依赖」来治理，超时、重试、熔断、降级和幂等一个都不能少。

<!-- more -->

## 超时是一组，而不是一个数字

只设一个统一总超时基本等于没设。LLM 调用至少需要四层超时：连接池获取与建连超时、首 token 超时（TTFT）、流式响应的块间空闲超时，以及包含重试在内的总截止时间。前三个防止单次调用卡死，最后一个防止重试把请求寿命拖到用户早已离开。

```java
public record LlmTimeoutPolicy(
        Duration connect, Duration firstToken, Duration idle, Duration total) {
    public static LlmTimeoutPolicy forChat() {
        return new LlmTimeoutPolicy(
                Duration.ofSeconds(2),
                Duration.ofSeconds(20),
                Duration.ofSeconds(15),
                Duration.ofSeconds(45));
    }
}

// 想法示意：首包、块间、总时长分别设置
Flux<ChatChunk> stream = client.stream(req)
        .timeout(policy.firstToken())
        .timeout(policy.idle())   // 实际需按每次收到 chunk 重置计时器
        .timeout(policy.total());
```

最后那段代码只是说明思路，真正做块间超时要基于每个 chunk 到达重置计时器，比如在流读取器上包一层带 deadline 的读取逻辑。还要记住：总截止时间必须作为参数继续传给网关，否则网关内部再重试一次，总耗时仍然不可控。

## 重试要算预算，不要写死次数

LLM 请求的重试风险比普通 RPC 大：单次费用高、响应慢、流式请求一旦吐出部分内容就不能简单重放。我的原则是：只重试连接失败、408、429、502/503/504；尊重服务端 `Retry-After`；使用带抖动的指数退避；设置全局重试比例上限，避免上游雪崩时所有流量按三倍放大。

还要避免多层重试叠加。业务代码、AI 网关、HTTP 客户端如果各自重试两次，最坏情况就是八次调用。统一把重试交给网关或客户端其中一层，其他层只负责超时和错误映射。对于流式输出，已向用户展示内容后不要静默重试，应结束当前流并提示可重新生成。

## 熔断、隔离与降级路径

熔断要按「供应商 + 模型 + 租户」维度做隔离舱，而不是整个平台一个开关。某一家云厂商限流时，把它的失败率统计和线程池隔离住，其他供应商不受影响。降级也不只有「返回抱歉」，可以设计成阶梯：

1. 同模型重试一次；
2. 降级到更小、更快的模型，并标记结果质量等级；
3. 命中缓存或模板答案（适合 FAQ、摘要类任务）；
4. 转异步队列，稍后通知用户；
5. 明确失败，给出可操作提示。

订单、风控这类强约束任务不应静默降级到小模型，宁可直接失败或转人工；而摘要、草稿类任务可以接受降级。降级链配置里要写清楚哪些任务允许降级、降级后如何计费、前端如何提示。

## 幂等键与结果缓存

客户端重试或用户双击都会产生重复请求，LLM 场景下的代价是双份费用甚至双份副作用。做法是在入口要求或生成 `Idempotency-Key`，服务端用「租户 + 规范化请求体哈希」查去重表，完成前返回进行中，完成后直接回放结果。数据库唯一键能兜住并发：

```sql
CREATE TABLE llm_request (
  idempotency_key VARCHAR(64) PRIMARY KEY,
  tenant_id       VARCHAR(32) NOT NULL,
  request_hash    CHAR(64)    NOT NULL,
  status          VARCHAR(16) NOT NULL, -- RUNNING / DONE / FAILED
  response_body   JSONB,
  expires_at      TIMESTAMPTZ NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO llm_request (idempotency_key, tenant_id, request_hash, status, expires_at)
VALUES ($1, $2, $3, 'RUNNING', now() + interval '24 hours')
ON CONFLICT (idempotency_key) DO NOTHING
RETURNING idempotency_key;
```

只有插入成功的一方才真正调用模型，其余请求轮询或等待结果。注意缓存键要把模型、系统提示词版本、温度等参数算进去；带个人上下文的请求不能跨用户复用。结果缓存适合低温度、事实抽取类任务，TTL 设短一些，并记录命中率与失效原因。

## 用指标和故障演练收尾

至少监控这几类指标：按错误类型拆分的成功率、TTFT 与总延迟的 P95/P99、超时次数、重试率、降级率、缓存命中率、单请求 token 成本。上线前做三种演练：上游黑洞（连接成功但不返回）、慢流式（隔几秒吐一个 chunk）、持续 429。演练能很快暴露那些「只在超时后才出现」的线程池和连接池问题。LLM 作为外部依赖不会变得可靠，工程能做的是让它的抖动有边界、可降级、可恢复。
