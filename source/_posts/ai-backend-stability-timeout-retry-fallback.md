---
title: "AI 后端的稳定性：超时、重试、降级与幂等"
date: 2026-05-10 22:34:00
description: "把 LLM 调用当作不稳定第三方依赖来治理：四层超时、带预算的重试、按供应商与租户隔离的熔断降级，以及幂等键和结果缓存，附 Reactor Netty 与 PostgreSQL 示例。"
categories:
  - AI 工程
tags:
  - 稳定性
  - LLM
cover: /img/covers/ai-backend-stability-timeout-retry-fallback.svg
---

模型供应商出现网络抖动时，一个平时两秒返回的接口可能拖到几十秒才失败。客户端超时重试、网关默认重试、HTTP 客户端自身重试叠在一起，线程池很快被打满，故障从模型调用扩散到整个服务。把 LLM 调用当成不稳定第三方依赖来治理，是这类系统稳定性的起点：超时、重试、熔断、降级和幂等需要一起设计，单独给某一层加开关起不到作用。

<!-- more -->

## 四层超时与总截止时间

统一总超时只能限制请求总时长，连接、首 token 等待与流式块间停顿还需要独立处理。LLM 调用可按四层配置超时：连接池获取与建连超时、首 token 超时（TTFT）、流式响应的块间空闲超时，以及包含重试的总截止时间。前三个防止单次调用卡死，最后一个防止重试把请求寿命拖到用户早已离开。

```java
import io.netty.channel.ChannelOption;
import reactor.netty.http.client.HttpClient;
import java.time.Duration;

public record LlmTimeoutPolicy(
        Duration connect, Duration firstToken, Duration chunkIdle, Duration total) {
    public static LlmTimeoutPolicy forChat() {
        return new LlmTimeoutPolicy(
                Duration.ofSeconds(2),
                Duration.ofSeconds(20),
                Duration.ofSeconds(15),
                Duration.ofSeconds(45));
    }
}

LlmTimeoutPolicy policy = LlmTimeoutPolicy.forChat();
HttpClient httpClient = HttpClient.create()
        .option(ChannelOption.CONNECT_TIMEOUT_MILLIS, (int) policy.connect().toMillis())
        // responseTimeout 限制两次网络读取之间的最大间隔，SSE 流里覆盖首 token 与块间空闲
        .responseTimeout(policy.firstToken());

// Deadline 是项目内封装的截止时间对象，total 随请求传到上游或网关，重试共享同一个 deadline
Deadline deadline = Deadline.after(policy.total());
```

Reactor Netty 的 `responseTimeout` 实际是给连接挂读超时处理器，对 SSE 来说首 token 等待和块间停顿都会被同一个阈值约束。要让首 token 更宽、块间空闲更紧，可以在收到首个事件后换用更短的读超时，或者在应用层按事件重置计时器；不少场景直接把两者设成接近的值，再用总截止时间兜底。

注意别在同一个 `Flux` 上串两个 `timeout(Duration)` 当成总超时，Reactor 的 `timeout` 运算符按元素计时，并不等同于整个流的截止时间。总截止时间还要作为参数继续传给网关，否则网关内部再重试一次，总耗时仍然不可控。

## 重试要算预算，不要写死次数

LLM 请求的重试风险比普通 RPC 大：单次费用高、响应慢、流式请求一旦吐出部分内容就不能简单重放。比较稳妥的原则是只重试连接失败、408、429、502/503/504；尊重服务端 `Retry-After`；使用带抖动的指数退避；设置全局重试比例上限，例如某个时间窗内重试量不超过正常请求量的一定比例，避免上游雪崩时所有流量按三倍放大。400、401、403、422 这类请求错误重试没有意义，只会放大账单。

还要避免多层重试叠加。业务代码、AI 网关、HTTP 客户端如果各自重试两次（每层最多尝试三次），最坏情况就是二十七次调用；哪怕每层只重试一次，三层叠起来也会放大到八次。统一把重试交给网关或客户端其中一层，其他层只负责超时和错误映射，并在架构文档里写清楚谁拥有重试权。重试前检查剩余 deadline：如果剩余时间已经不够一次正常调用，直接失败比再试一次更合理。

对于流式输出，已向用户展示内容后不要静默重试，应结束当前流并提示可重新生成；即使还没吐出首 token，上游也可能已经开始计费，配合幂等键去重更稳妥。

## 熔断隔离与降级阶梯

熔断要按“供应商 + 模型 + 租户”维度做隔离舱，不能整个平台共用一个开关。某一家云厂商限流时，把它的失败率统计、线程池和连接池隔离住，其他供应商不受影响。熔断状态要区分 429 限流和 5xx 故障，半开状态放少量探测请求。降级也不只有“返回抱歉”，可以设计成阶梯：

1. 同模型重试一次，前提是重试预算和剩余 deadline 允许；
2. 降级到更小、更快的模型，并标记结果质量等级；
3. 命中缓存或模板答案，适合 FAQ、摘要类任务；
4. 转异步队列，稍后通知用户；
5. 明确失败，给出可操作提示。

订单、风控这类强约束任务不应静默降级到小模型，宁可直接失败或转人工；摘要、草稿类任务可以接受降级。降级链配置需写清允许降级的任务、计费方式和前端提示，并给降级模型池单独设置配额与并发上限，避免主池故障后的转移流量使降级池超过容量。接入多家供应商时，还要确认提示词和工具 schema 在不同供应商之间可移植，路由切换前用固定评测集做一轮比对。

## 幂等键与结果缓存

客户端重试或用户双击都会产生重复请求，LLM 场景下的代价是双份费用甚至双份副作用。做法是在入口要求或生成 `Idempotency-Key`：写接口优先由客户端或上游提供稳定的逻辑操作号。仅按“租户 + 规范化请求体哈希”推导，只能识别相同输入，无法区分重试与有意发起的同内容新操作；采用这种合并规则时必须明确业务窗口，否则拒绝缺少操作号的请求。服务端用“租户 + 幂等键”查去重表，完成前返回进行中，完成后直接回放结果。数据库唯一键能兜住并发：

```sql
CREATE TABLE llm_request (
  tenant_id       VARCHAR(32) NOT NULL,
  idempotency_key VARCHAR(64) NOT NULL,
  request_hash    CHAR(64)    NOT NULL,
  status          VARCHAR(16) NOT NULL, -- RUNNING / DONE / FAILED
  response_body   JSONB,
  expires_at      TIMESTAMPTZ NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, idempotency_key)
);

INSERT INTO llm_request (tenant_id, idempotency_key, request_hash, status, expires_at)
VALUES ($1, $2, $3, 'RUNNING', now() + interval '24 hours')
ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
RETURNING idempotency_key;
```

只有插入成功的一方才真正调用模型。返回空行的请求要读出现有记录：`request_hash` 不同说明同一个幂等键被复用来发不同请求，应返回 409 或 422；状态为 RUNNING 就短轮询等待或提示稍后重试；状态为 DONE 直接回放结果；状态为 FAILED 则按业务策略允许同一幂等键重新执行，或返回已记录的错误。定时任务清理过期记录，避免表无限增长。

结果缓存是另一层，缓存键要把模型、系统提示词版本、温度、输出 schema 版本等参数算进去；带个人上下文的请求不能跨用户复用，多租户场景下还要带租户维度。结果缓存适合低温度、事实抽取类任务，TTL 设短一些，并记录命中率与失效原因。流式请求不适合原样回放字节流，通常缓存最终聚合内容，由前端重新渲染。响应体可能包含敏感信息，存储要加密并设置保留时间。

## 监控与故障演练要覆盖流式细节

至少监控这几类指标：按错误类型和供应商拆分的成功率、TTFT 与总延迟的 P95/P99、超时次数、重试率与重试预算消耗、降级率、熔断状态、缓存命中率、单请求成本（输入、输出、推理 token 分开）、流式中断率、连接池与线程池饱和度。请求 ID 贯穿日志和 trace，才方便从告警追到具体一次调用。

上线前做几种演练：上游黑洞（连接成功但不返回）、慢流式（隔几秒吐一个 chunk）、持续 429、流到一半断开、恢复后半开探测。演练能很快暴露那些只在超时后才出现的线程池、连接池和有界队列问题。演练验收需核对总截止时间是否生效、重试是否消耗统一预算，以及降级路径是否按配置执行；每次调用尝试通过请求 ID 关联到负责重试的层。

## 参考文档

- [Azure Architecture Center — Retry pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/retry)
- [Azure Architecture Center — Circuit Breaker pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/circuit-breaker)
- [AWS Architecture Blog — Exponential Backoff and Jitter](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/)
- [IETF HTTPAPI — The Idempotency-Key HTTP Header Field](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/)
- [Google SRE Book — Addressing Cascading Failures](https://sre.google/sre-book/addressing-cascading-failures/)
