---
title: "LLM 可观测性：Token、延迟与成本追踪"
date: 2024-06-07 12:38:00
description: "记录模型、提示词版本、Token 用量、首字延迟与失败原因，结合 OpenTelemetry 建设指标、追踪和成本归因，避免高基数标签和隐私日志进入指标与追踪。"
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
| input_tokens、output_tokens、usage_source | 用量统计、成本计算与估算口径 |
| ttft_ms、tpot_ms、e2e_ms | 拆分排队与预填充、解码速度 |
| finish_reason | 识别 `length` 截断、工具调用、正常结束 |
| retry_count、error_type | 暴露隐藏的重试成本与流中断 |
| tool_call_count、price_version | Agent 场景统计与价格表版本 |

OpenTelemetry 在 GenAI 方向有一套语义约定，2024 年上半年仍处在实验草案阶段，字段名还在演进中。当前草案里输入、输出 token 的属性写作 `gen_ai.usage.prompt_tokens` 和 `gen_ai.usage.completion_tokens`，span 名称和 `gen_ai.system` 等属性后续仍可能调整。接入时要么锁定语义约定版本，要么先统一用一套自己的 `llm.*` 属性，再在采集侧做映射，别让业务代码直接依赖实验字段名。还要明确一条底线：默认不记录完整 prompt 和回答，里面可能有手机号、地址、合同内容；需要排查时走脱敏后的调试开关，并设置保留期限和访问权限。失败、限流和流式中断的请求同样要带这些维度，不能只在成功路径埋点。

## 用 OpenTelemetry 包住流式调用

非流式调用很好埋点，拿到响应里的 `usage` 就行；流式调用麻烦在 token 是逐块返回的，首 token 延迟必须在上游拿到第一个内容块时计算，而 usage 往往要到流结束才给。以兼容 OpenAI 的 Chat Completions 接口为例，需要在请求里显式带上 `stream_options={"include_usage": True}`，供应商才会在 `data: [DONE]` 之前多发一个 `choices` 为空、带 `usage` 的 chunk，而且流被客户端提前中断时，这个 chunk 可能永远收不到。没有 usage 时只能用模型对应的 tokenizer 在客户端估算，并在字段上标明这是估算值，避免和供应商账单对不上。包装函数里把 span 属性和直方图指标放在一起，最小实现是这样：

```python
import time
from opentelemetry import metrics, trace

tracer = trace.get_tracer("llm.gateway")
meter = metrics.get_meter("llm.gateway")
ttft_hist = meter.create_histogram("llm.ttft.ms")
tpot_hist = meter.create_histogram("llm.tpot.ms")
e2e_hist = meter.create_histogram("llm.e2e.ms")
token_counter = meter.create_counter("llm.tokens")


def chat_stream(client, model, messages, prompt_version, feature, count_tokens):
    start = time.perf_counter()
    first_at = last_at = None
    text, finish_reason = "", None
    usage_in = usage_out = None
    est_in_tokens = sum(count_tokens(m.get("content", "") or "") for m in messages)
    with tracer.start_as_current_span("llm.chat") as span:
        span.set_attributes({
            "gen_ai.request.model": model,
            "llm.stream": True,
            "llm.prompt_version": prompt_version,
            "llm.feature": feature,
        })
        stream = client.chat.completions.create(
            model=model,
            messages=messages,
            stream=True,
            stream_options={"include_usage": True},
        )
        for chunk in stream:
            # 兼容接口的 usage chunk 往往 choices 为空，必须先取 usage 再跳过
            if getattr(chunk, "usage", None):
                usage_in = chunk.usage.prompt_tokens
                usage_out = chunk.usage.completion_tokens
            if not chunk.choices:
                continue
            choice = chunk.choices[0]
            if choice.delta and choice.delta.content:
                now = time.perf_counter()
                if first_at is None:
                    first_at = now
                    ttft_hist.record((now - start) * 1000, {"model": model, "feature": feature})
                text += choice.delta.content
                last_at = now
            if choice.finish_reason:
                finish_reason = choice.finish_reason
        in_tokens, out_tokens = usage_in, usage_out
        if in_tokens is None or out_tokens is None:
            # 流中断或接口未返回 usage，输入和输出均用本地 tokenizer 估算兜底
            if in_tokens is None:
                in_tokens = est_in_tokens
            if out_tokens is None:
                out_tokens = count_tokens(text)
            span.set_attribute("llm.usage_estimated", True)
        token_counter.add(in_tokens, {"model": model, "feature": feature, "direction": "input"})
        span.set_attribute("gen_ai.usage.prompt_tokens", in_tokens)
        token_counter.add(out_tokens, {"model": model, "feature": feature, "direction": "output"})
        span.set_attribute("gen_ai.usage.completion_tokens", out_tokens)
        span.set_attribute("llm.finish_reason", finish_reason or "unknown")
        if first_at and last_at and out_tokens > 1:
            tpot_hist.record((last_at - first_at) * 1000 / (out_tokens - 1),
                             {"model": model, "feature": feature})
        e2e_hist.record((time.perf_counter() - start) * 1000, {"model": model, "feature": feature})
        if finish_reason is None:
            span.set_attribute("llm.stream_interrupted", True)
        return text
```

这里有几个容易写错的细节。usage chunk 的 `choices` 是空数组，如果循环开头先判断 `if not chunk.choices: continue` 再读 usage，会永远拿不到供应商返回的 token 数。TTFT 从发请求的单调时钟开始算，到第一个非空 `content` 块为止，有些接口第一个 chunk 只带 role、内容为空，不能把它当成首 token。如果模型只返回工具调用而没有文本内容，要单独定义首个 `tool_calls` 到达时间，否则 TTFT 会一直为空；TPOT 用 `output_tokens - 1` 做分母，是因为首 token 已经计入 TTFT 区间。指标标签只用 `model`、`feature`、`direction` 这类基数可控的字段，`user_id`、`session_id`、完整问题文本绝不能进标签，否则 Prometheus 时间线会爆炸；需要按用户或租户看成本时，把 trace 或结构化日志落到数仓里聚合。另外，`gen_ai.*` 和自定义 `llm.*` 属性最好只选一套作为主口径，后续接自动埋点时才不会重复统计。

## 首 Token 延迟对不上，先查代理

常见现象是客户端很久才出第一个字，服务端日志里的 TTFT 只有几百毫秒。最后定位到网关的 Nginx 默认开启了响应缓冲，SSE 数据被攒在代理层，等缓冲区满了或响应结束才一次性送给浏览器。类似的问题还有压缩：对 `text/event-stream` 开 gzip 也可能引入额外等待。流式接口经过的每一层代理和负载均衡都要检查缓冲、压缩、空闲超时和连接复用配置：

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

除了代理，服务端的流式中断也要单独统计。客户端提前断开、上游返回 HTTP 200 后在 SSE 流里发送 error 事件、模型侧限流，这些情况请求日志里往往是“成功返回”，但用户并没有拿到完整答案。流结束时检查是否收到 `finish_reason`，没有就归类为 `stream_interrupted`，并记录是客户端取消还是上游错误；客户端断开可以通过框架的 disconnect 事件或写响应时的 broken pipe 识别，不要只在 `except` 里记日志。

## 成本归因与告警

成本计算看起来简单：`输入 token × 输入单价 + 输出 token × 输出单价`。难的是输出单价通常比输入高不少、不同模型与上下文档位价格差异大、价格表会调整、汇率会变，而且重试和失败请求同样计费，价格表最好按模型版本、输入和输出分别维护。更稳妥的做法是把价格表做成带生效日期的配置，请求上记录 `price_version`，网关按 token 实时算一份估算成本写进结构化日志，离线数仓再按日聚合到 feature、租户和模型维度。这样某次 Prompt 改动让平均输入 token 翻倍，或者某个功能开始疯狂重试，都能在日成本上直接看出来。

看板分两层：延迟层看 TTFT、TPOT 和端到端耗时的 p50、p95、p99，按 feature 和模型拆分；质量与成本层看每请求平均 token、`finish_reason=length` 占比、重试率、错误率和每日成本。告警阈值不宜只设绝对延迟，还要看相对突增，比如某个 feature 的 P95 TTFT 一小时内翻倍、`length` 截断比例突然升高、日成本超出近七天均值的某个比例。链路追踪采用抽样：正常请求抽 5% 到 10%，错误请求、超时请求和慢请求全量保留，可以用尾部采样实现，同时把 trace 和指标的 exemplar 关联起来，点开异常指标能跳到具体 trace。

## 几个容易漏掉的埋点细节

- 上下文传播：在线程池、异步回调里调用模型时，OpenTelemetry 的上下文容易丢，span 会断成多个根节点，需要显式传递 context；Python asyncio 里基于 contextvars 通常能自动传播，但 `run_in_executor`、线程池和后台队列任务要手动 attach。
- 延迟统计用单调时钟而不是墙上时钟，跨主机时间不同步会让端到端耗时出现负数。
- 本地用 tokenizer 估算时记得把系统提示、少样本示例和工具 Schema 都算进去，只算用户问题会低估输入 token 和成本。
- 记录完整消息时采用白名单脱敏，字段加密存储并设置过期时间；不要把 prompt 文本拼进 span 名称，既增大存储又可能泄露内容。
- 流式响应在 HTTP 层返回 200 之后仍可能失败，异常处理和计费都要覆盖“半截流”，不能只看状态码；被截断但已经产生 token 的回答也要按实际 usage 计费。
- 供应商返回的 usage 和本地估算可能差几个百分点，报表时要统一口径，注明数据来源和是否估算。
- 成本数据要能对账：按供应商账单周期抽样核对网关估算，偏差大时先查价格表版本、流中断估算偏差和失败重试是否漏记。

埋点做完之后，整条链路至少应能回答四个问题：一次请求花了多少、慢在哪一段、为什么失败、输出是否完整。这几个问题答不上来，Prompt 调整、模型切换和成本控制都只能凭感觉。

## 参考文档

- [OpenTelemetry GenAI Semantic Conventions](https://github.com/open-telemetry/semantic-conventions/blob/v1.26.0/docs/gen-ai/README.md)
- [An Introduction to Observability for LLM-based Applications Using OpenTelemetry](https://opentelemetry.io/blog/2024/llm-observability/)
- [OpenAI API Reference — Chat](https://developers.openai.com/api/reference/resources/chat)
- [nginx ngx_http_proxy_module — proxy_buffering](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_buffering)
- [Honeycomb — Improving LLMs in Production With Observability](https://www.honeycomb.io/blog/improving-llms-production-observability)
