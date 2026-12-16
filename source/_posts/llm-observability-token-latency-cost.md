---
title: "LLM 可观测性：Token、延迟与成本追踪"
date: 2024-06-07 12:38:00
description: "记录模型、提示词版本、Token 用量、首字延迟与失败原因，结合 OpenTelemetry 建设指标、追踪和成本归因，避开高基数标签和隐私日志等坑点。"
categories:
  - AI 工程
tags:
  - 可观测性
  - LLM
cover: /img/covers/llm-observability-token-latency-cost.svg
---

一个 RAG 接口的平均耗时看着正常，监控大盘一片绿，但业务方总说“有时候特别慢”，月底账单也比预估高出一截。把请求日志按 trace 拆开才发现，一部分请求在检索失败后重试了两次，还有不少回答因为达到最大输出长度被截断，用户重问了一遍；传统 APM 里只看得到一个 `POST /v1/chat/completions` 的耗时，完全看不出 token 用量、提示词版本和首 token 延迟。LLM 链路需要一套自己的埋点口径。

<!-- more -->

## 一次 LLM 请求应该留下什么

普通 HTTP 指标只回答“接口快不快、成功率多少”，LLM 调用还要回答“贵不贵、为什么慢、输出有没有被截断、是不是提示词改坏了”。我一般至少记录这些字段：

| 字段 | 用途 |
| --- | --- |
| trace_id、feature、prompt_version | 定位业务场景、版本与串联链路 |
| model、provider、stream | 模型差异与供应商对比 |
| input_tokens、output_tokens | 用量统计与成本计算 |
| ttft_ms、tpot_ms、e2e_ms | 拆分排队与预填充、解码速度 |
| finish_reason | 识别 `length` 截断、工具调用、正常结束 |
| retry_count、error_type | 暴露隐藏的重试成本与流中断 |
| tool_call_count、price_version | Agent 场景统计与价格表版本 |

OpenTelemetry 当时已经有一些 GenAI 方向的语义约定，但整体还在实验阶段，字段名在不同版本间改过，比如输入、输出 token 的属性名后来就有过调整。团队要么锁定语义约定版本，要么先统一用一套自己的 `llm.*` 属性，再在采集侧做映射，别让业务代码直接依赖实验字段名。还要明确一条底线：默认不记录完整 prompt 和回答，里面可能有手机号、地址、合同内容；需要排查时走脱敏后的调试开关，并设置保留期限和访问权限。

## 用 OpenTelemetry 包住流式调用

非流式调用很好埋点，拿到响应里的 `usage` 就行；流式调用麻烦在 token 是逐块返回的，首 token 延迟必须在上游拿到第一个内容块时计算，而 usage 有时要到最后一个 chunk 才返回。没有 usage 时只能用模型对应的 tokenizer 在客户端估算，并且要在字段上标明这是估算值，避免和供应商账单对不上。下面的包装函数演示了 span 属性和直方图指标的最小实现：

```python
import time
from opentelemetry import metrics, trace

tracer = trace.get_tracer("llm.gateway")
meter = metrics.get_meter("llm.gateway")
ttft_hist = meter.create_histogram("llm.ttft.ms")
tpot_hist = meter.create_histogram("llm.tpot.ms")
token_counter = meter.create_counter("llm.tokens")


def chat_stream(client, model, messages, prompt_version, feature, count_tokens):
    start = time.perf_counter()
    first_at = last_at = None
    text, finish_reason, out_tokens = "", "unknown", None
    with tracer.start_as_current_span("llm.chat") as span:
        span.set_attributes({"gen_ai.request.model": model, "llm.prompt_version": prompt_version,
                             "llm.feature": feature})
        stream = client.chat.completions.create(model=model, messages=messages, stream=True)
        for chunk in stream:
            if not chunk.choices:
                continue
            c = chunk.choices[0]
            if c.delta.content:
                now = time.perf_counter()
                if first_at is None:
                    first_at = now
                    ttft_hist.record((now - start) * 1000, {"model": model, "feature": feature})
                text += c.delta.content
                last_at = now
            if c.finish_reason:
                finish_reason = c.finish_reason
            if getattr(chunk, "usage", None):
                out_tokens = chunk.usage.completion_tokens
        out_tokens = out_tokens or count_tokens(text)
        if first_at and out_tokens > 1:
            tpot_hist.record((last_at - first_at) * 1000 / (out_tokens - 1),
                             {"model": model, "feature": feature})
        token_counter.add(out_tokens, {"model": model, "feature": feature})
        span.set_attributes({"llm.finish_reason": finish_reason, "llm.output_tokens": out_tokens})
        return text
```

这里有两处细节值得注意。第一，TTFT 从发请求的单调时钟开始算，到第一个非空 `content` 块为止；有些接口第一个 chunk 只带 role、内容为空，不能把它当成首 token。如果模型只返回工具调用而没有文本内容，要单独定义首个 `tool_calls` 到达时间，否则 TTFT 会一直为空。第二，指标标签只用 `model`、`feature`、`finish_reason` 这类基数可控的字段，`user_id`、`session_id`、完整问题文本绝不能进标签，否则 Prometheus 时间线会爆炸；需要按用户或租户看成本时，把 trace 或结构化日志落到数仓里聚合。

## 首 Token 延迟对不上，先查代理

有次测试同学说流式回答“卡了很久才出字”，但服务端日志里的 TTFT 只有几百毫秒。最后定位到网关的 Nginx 默认开启了响应缓冲，SSE 数据被攒在代理层，等缓冲区满了或响应结束才一次性送给浏览器。类似的问题还有压缩：对 `text/event-stream` 开 gzip 也可能引入额外等待。流式接口经过的每一层代理都要检查缓冲、压缩和超时配置。

```nginx
location /v1/ {
    proxy_pass http://llm_backend;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_buffering off;        # 关闭响应缓冲，SSE 才能逐块下发
    proxy_cache off;
    gzip off;                   # 压缩也可能引入等待
    proxy_read_timeout 300s;    # 避免长回答被默认 60s 超时切断
}
```

除了代理，服务端的流式中断也要单独统计。客户端提前断开、上游返回 HTTP 200 后在 SSE 流里发送 error 事件、模型侧限流，这些情况请求日志里往往是“成功返回”，但用户并没有拿到完整答案。我会在流结束时检查是否收到 `finish_reason`，没有就归类为 `stream_interrupted`，并记录是客户端取消还是上游错误。

## 成本归因与告警

成本计算看起来简单：`输入 token × 输入单价 + 输出 token × 输出单价`。难的是输出单价通常比输入高不少、价格表会调整、汇率会变，而且重试和失败请求同样计费。我的做法是把价格表做成带生效日期的配置，请求上记录 `price_version`，网关按 token 实时算一份估算成本写进结构化日志，离线数仓再按日聚合到 feature、租户和模型维度。这样某次 Prompt 改动把平均输入 token 从 800 涨到 1500，或者某个功能开始疯狂重试，都能在日成本上直接看出来。

看板我分两层：延迟层看 TTFT、TPOT 和端到端耗时的 p50、p95、p99，按 feature 和模型拆分；质量与成本层看每请求平均 token、`finish_reason=length` 占比、重试率、错误率、每日成本和缓存命中情况（如果有）。告警阈值不宜只设绝对延迟，还要看相对突增，比如某个 feature 的 P95 TTFT 一小时内翻倍、`length` 截断比例突然升高、或日成本超出近七天均值的某个比例。链路追踪采用抽样：正常请求抽 5% 到 10%，错误请求、超时请求和慢请求全量保留，可以用尾部采样实现，同时把 trace 和指标的 exemplar 关联起来。

## 几个容易忽略的坑

- 上下文传播：在线程池、异步回调里调用模型时，OpenTelemetry 的上下文容易丢，span 会断成多个根节点，需要显式传递 context。
- 延迟统计用单调时钟而不是墙上时钟，跨主机时间不同步会让端到端耗时出现负数。
- 本地用 tokenizer 估算时记得把系统提示、少样本示例和工具 Schema 都算进去，只算用户问题会低估成本。
- 记录完整消息时采用白名单脱敏，字段加密存储并设置过期时间；不要把 prompt 文本拼进 span 名称，既增大存储又可能泄露内容。
- 流式响应在 HTTP 层返回 200 之后仍可能失败，异常处理和计费都要覆盖“半截流”，不能只看状态码。
- 模型供应商返回的 usage 和本地估算可能差几个百分点，报表时要统一口径，注明数据来源。

可观测性不是多打几张卡就完事，而是把“一次请求花了多少、慢在哪一段、为什么失败、是否完整”变成可查询的事实。有了这些事实，Prompt 调整、模型切换和成本优化才有判断依据。
