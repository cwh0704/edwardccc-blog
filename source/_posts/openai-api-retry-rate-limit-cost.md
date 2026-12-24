---
title: "OpenAI API 工程化：重试、限流与成本控制"
date: 2023-07-11 18:24:00
description: "梳理大模型 API 在生产环境里的重试退避、限流池、超时预算、token 计费与缓存降级策略，给出一个可复用的 Java 调用封装和监控指标建议。"
categories:
  - AI 工程
tags:
  - LLM
  - 工程化
cover: /img/covers/openai-api-retry-rate-limit-cost.svg
---

本地调通一条对话接口只要一个 curl 请求，放到生产环境后问题立刻变成另一副样子：晚高峰偶发 429，重试几次后反而把限流打满；批量任务一口气开几百个并发，在线接口的 P99 直线上升；月底对账才发现，重试和长会话把 token 费用抬高了一大截。模型能力之外，调用方自身的重试、并发、超时和预算策略决定了系统是否稳定。

这里整理一套不依赖特定框架的工程做法，语言用 Java 17，思路换成 Python 或 Go 同样适用。核心是三件事：失败时怎么重试、并发怎么限、成本怎么看得住。

<!-- more -->

## 先分清哪些错误能重试

大模型 API 的失败分两类。请求本身有问题：参数格式错误、超出上下文长度、鉴权失败、模型名不存在，这类通常返回 400、401、403、404，重试多少次结果都一样，应该快速失败并暴露给调用方修正。暂时性故障：429 限流、500/502/503/504 服务端错误、连接超时和读取超时，这类才值得重试，而且必须带退避。

429 需要单独拆开看。限流和额度用尽都可能返回 429，OpenAI 的错误体里会带 `insufficient_quota` 这类错误码，碰到它重试只会白等，应该直接告警并停止批量任务；确认是 rate limit 之后才进入退避逻辑。

超时设置要分层：连接超时短一些，比如 5 秒；响应超时取决于最大输出长度，非流式生成一千 token 可能超过 20 秒，需要按业务给 20 到 60 秒，并且整体设置一个请求预算，不能每次重试都重新拿一个完整超时。更稳妥的是限制总尝试次数（例如 3 次）和总耗时，预算耗尽就降级，不要无限重试。

退避策略推荐指数退避加随机抖动。常见写法是 full jitter：等待时间在 `[0, min(cap, base * 2^attempt)]` 里随机取，避免大量实例在同一时刻一起重试，形成新的尖峰。服务端返回的 `Retry-After` 头要优先遵守，注意它可能是秒数，也可能是 HTTP 日期格式；解析失败时要回退到本地计算，并给等待时间加上上限，不能让一个异常大的值把线程挂住。

限流响应头同样值得利用。OpenAI 的响应里带有 `x-ratelimit-limit-requests`、`x-ratelimit-remaining-requests`、`x-ratelimit-reset-requests` 以及 tokens 维度的对应字段。限流按组织、按模型计算，RPM 和 TPM 都可能触发，长 prompt 和高并发输出场景更容易先撞上 TPM。注意 reset 字段是 `1s`、`6m0s` 这样的时长字符串，不是纯数字，解析要兼容多个单位并换算成毫秒；客户端可以根据剩余额度主动降速，不要等 429 出现再补救。

## 并发池、令牌桶与超时封装

重试之外，还要控制同时在途的请求数。配置一个按模型隔离的并发池，队列有界，满了直接拒绝或走降级，不要让请求在内存里无限堆积。批量任务和在线请求使用不同的线程池和并发配额，避免离线跑数把在线接口挤死。

在发出请求前，可以用 token 估算器预留额度：输入 token 用近似估算，输出按 `max_tokens` 预留，形成按 TPM 的令牌桶。单实例内用信号量或本地桶足够应对大部分情况；如果多实例共享同一个 API Key，严格的配额控制需要放到 Redis 这类共享存储里做协调，或者至少按实例数均分额度并留出余量。

把这些串起来，一个最小可用的 Java 调用方法包含总耗时预算、单次超时、可重试判断和退避：

```java
// 假设已有 http、mapper、baseUrl、apiKey、maxAttempts 等字段
public String chat(List<Map<String, String>> messages, int maxTokens) throws Exception {
    String payload = mapper.writeValueAsString(Map.<String, Object>of(
        "model", "gpt-3.5-turbo", "messages", messages,
        "max_tokens", maxTokens, "temperature", 0.2));

    long deadlineNanos = System.nanoTime() + Duration.ofSeconds(60).toNanos();
    for (int attempt = 1; ; attempt++) {
        long remainingMs = Duration.ofNanos(deadlineNanos - System.nanoTime()).toMillis();
        if (remainingMs <= 0) {
            throw new IllegalStateException("LLM request budget exhausted");
        }
        HttpRequest req = HttpRequest.newBuilder()
            .uri(URI.create(baseUrl + "/v1/chat/completions"))
            .timeout(Duration.ofMillis(Math.min(25_000, remainingMs)))
            .header("Authorization", "Bearer " + apiKey)
            .header("Content-Type", "application/json")
            .POST(HttpRequest.BodyPublishers.ofString(payload))
            .build();
        try {
            HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString());
            if (resp.statusCode() == 200) {
                return mapper.readTree(resp.body()).at("/choices/0/message/content").asText();
            }
            if (!isRetryable(resp.statusCode(), resp.body()) || attempt >= maxAttempts) {
                throw new IllegalStateException("LLM failed, status=" + resp.statusCode());
            }
            sleepBeforeRetry(attempt, resp.headers().firstValue("Retry-After"), deadlineNanos);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw e;
        } catch (IOException e) { // 包含 HttpTimeoutException 和连接失败
            if (attempt >= maxAttempts) throw e;
            sleepBeforeRetry(attempt, Optional.empty(), deadlineNanos);
        }
    }
}

private boolean isRetryable(int status, String body) {
    if (status == 429) {
        // 额度用尽同样返回 429，重试没有意义
        return !body.contains("insufficient_quota");
    }
    return status == 408 || status == 500 || status == 502 || status == 503 || status == 504;
}

private void sleepBeforeRetry(int attempt, Optional<String> retryAfter, long deadlineNanos)
        throws InterruptedException {
    long delayMs;
    if (retryAfter.isPresent() && retryAfter.get().trim().matches("\\d+")) {
        delayMs = Math.min(30_000L, Long.parseLong(retryAfter.get().trim()) * 1000L);
    } else {
        long ceiling = Math.min(8_000L, 500L << Math.min(attempt - 1, 10)); // 0.5s, 1s, 2s, 4s, 8s
        // full jitter：在 [0, ceiling] 内均匀取值，避免多个实例同时重试
        delayMs = ThreadLocalRandom.current().nextLong(ceiling + 1);
    }
    if (deadlineNanos - System.nanoTime() < delayMs * 1_000_000L) {
        throw new IllegalStateException("retry delay exceeds request budget");
    }
    try {
        Thread.sleep(delayMs);
    } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        throw e;
    }
}
```

示例里的 `max_tokens` 既是输出上限，也是 TPM 预留和单次成本的上界。还要注意一个容易被忽略的事实：对话接口没有幂等键，客户端读超时后重试，服务端可能已经生成并计费了第一次请求。对成本敏感的调用，读超时不要设得太短，同时在业务侧用请求 id 做去重，并接受极端情况下重复生成的可能性；流式接口则要区分“首字节超时”和“流中断”，中断后重放整段请求代价更高。

## 成本控制：从输入预算到模型路由

token 成本由输入和输出共同决定，而输入往往是大头：系统提示每次都要重发，历史对话越滚越长，检索上下文动辄几千 token。以 2023 年 6 月中调整后的价格为例，`gpt-3.5-turbo` 输入每千 token 0.0015 美元、输出 0.002 美元，`gpt-4` 输入 0.03、输出 0.06 美元，`gpt-4-32k` 再翻倍。可以按这个顺序做：先给每个功能设置每请求的输入上限和 `max_tokens` 上限；再对历史会话做滑动窗口或摘要压缩；检索场景限制 top-k 并去重片段；最后才讨论模型降级。

配置里可以把不同功能的模型、输出上限和并发配额分开管理：

```yaml
llm:
  timeout-ms: 25000
  max-attempts: 3
  features:
    extract:
      model: gpt-3.5-turbo
      max-input-tokens: 1500
      max-output-tokens: 400
      max-concurrent: 30
    qa:
      model: gpt-4
      max-input-tokens: 3000
      max-output-tokens: 800
      max-concurrent: 8
  daily-token-budget: 1500000   # 示例值，按账号额度和业务量设置
```

模型路由是成本优化里收益最大的一步：分类、抽取、改写这类任务用便宜的模型并配合规则校验；复杂推理才升级到更强的模型。可以设计“先小后大”的流程，小模型结果未通过格式或置信度校验时再调用大模型，整体成本通常低于全部走大模型。降级策略也要提前定义：当 429 持续或预算耗尽时，是排队等待、切换备用模型，还是返回缓存结果或模板文案，每个业务接口都应该有明确答案，不能让异常直接打到前端。

缓存要谨慎使用。对完全确定性的任务，例如相同的分类文本、相同的文档摘要请求，可以用归一化后的 prompt、模型和参数计算哈希，做精确匹配缓存并设置 TTL，这能显著减少重复调用且不改变语义。语义相似度缓存风险更高，两个表述相近的问题可能对应完全不同的答案，除非业务场景非常窄，否则不建议一开始就上。缓存键里不要包含用户隐私明文，或者干脆只缓存脱敏后的结果。

## 监控指标与失败样本

工程化最后一步是让成本和质量可见。每次调用至少记录：功能标识、模型、输入和输出 token、耗时、重试次数、状态码、`finish_reason`、服务端返回的 request id。不要默认把完整 prompt 和回答落盘，里面可能有用户隐私，调试日志要采样并脱敏。监控面板至少关注四类指标：429 比例、重试比例与最终失败率、P95/P99 延迟、按功能拆分的每日 token 和折算费用。给每日预算设告警，同时也监控 `finish_reason=length` 的比例，它偏高说明 `max_tokens` 不够或模型没有按预期结束，用户体验已经在受损。

线上稳定运行一段时间后，比调小重试次数更有价值的是回看失败样本：哪些 429 是因为并发没限住，哪些超时是因为输出太长，哪些费用来自无效的历史重发。把这些原因逐个消掉，比任何单一参数都更有效。

## 参考文档

- [OpenAI API Docs — Rate limits](https://developers.openai.com/api/docs/guides/rate-limits)
- [OpenAI API Docs — Error codes](https://developers.openai.com/api/docs/guides/error-codes)
- [OpenAI Cookbook — How to handle rate limits](https://github.com/openai/openai-cookbook/blob/main/examples/How_to_handle_rate_limits.ipynb)
- [AWS Architecture Blog — Exponential Backoff And Jitter](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/)
