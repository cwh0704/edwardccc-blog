---
title: "AI Gateway：统一管理多家 LLM API"
date: 2024-12-24 23:39:00
description: "在网关层统一鉴权、配额、路由、重试、缓存与审计，支持多家 LLM 供应商切换和故障降级，结合配置与流式代理代码，总结重试、限流和计量的坑点。"
categories:
  - AI 工程
tags:
  - AI Gateway
  - LLM
cover: /img/covers/ai-gateway-multi-llm-api.svg
---

服务开始接大模型后，常见的变化是一家供应商变成多家：在线模型和内部部署的开源模型混用，再加第二家云厂商做备份。如果每个服务各自保存 key 和重试逻辑，账单会分散在不同账号，供应商限流时各服务表现不一，想换模型还要改代码重新发布。在调用方和供应商之间加一层 AI Gateway，把模型调用收口成统一接口，是很多团队会走的路。

<!-- more -->

## 网关的职责：不只是反向代理

普通 API 网关擅长鉴权、限流和转发，但 LLM 请求有三个特殊之处：流式响应通常持续几十秒甚至更久，长连接会占住并发资源；计费按输入输出 token 而不是请求数；不同供应商的请求与响应结构并不完全一致。因此 AI Gateway 至少要承担几类职责。

对外需要暴露一套统一协议，常见做法是对齐 OpenAI Chat Completions 风格的接口，客户端无论底层调的是 OpenAI、Azure OpenAI、Anthropic 还是自建模型，都用同一套请求和响应格式，切换模型时业务尽量少改。密钥与配额收口到网关：业务拿的是网关颁发的虚拟 key，绑定团队、项目、模型范围和预算，真实供应商 key 只存在网关侧并加密保存。路由与降级按模型别名选择供应商，在超时、限流或 5xx 时按策略回退，并给持续失败的供应商加短暂冷却。计量与审计记录每次请求的模型、token 数、延迟、重试次数和费用，并能按租户汇总。缓存和内容策略负责精确匹配缓存、敏感信息脱敏以及日志留存控制。

架构上把网关做成无状态的数据面，实例水平扩展；配额计数放 Redis，配置、虚拟 key 和审计日志放 PostgreSQL，日志写入走异步队列，避免阻塞流式响应。控制面和数据面分开，改路由配置不该影响正在进行的请求。流式请求的生命周期长，实例的并发连接数、上游连接池大小、优雅停机时的排空超时都要单独设计，否则发布重启会把大量正在生成的回答直接切断。网关自己不能成为单点，所以至少多副本、跨可用区部署，并且和上游供应商在相近地域，减少额外网络往返。

## 用配置描述路由和降级

起步阶段没必要自己造轮子，LiteLLM Proxy 这类开源网关已经覆盖了大部分需求，配置方式直观。下面是一份简化示例，把同一个逻辑模型名映射到两个供应商，并配置失败后的回退链：

```yaml
model_list:
  - model_name: chat-default
    litellm_params:
      model: openai/gpt-4o-mini
      api_base: https://api.openai.com/v1
      api_key: os.environ/OPENAI_API_KEY
      rpm: 600
  - model_name: chat-default
    litellm_params:
      model: azure/gpt-4o-mini   # 实际填 Azure 上的部署名
      api_base: https://example.openai.azure.com
      api_key: os.environ/AZURE_API_KEY
      api_version: 2024-08-01-preview
  - model_name: chat-long
    litellm_params:
      model: anthropic/claude-3-5-sonnet-20241022
      api_key: os.environ/ANTHROPIC_API_KEY

router_settings:
  routing_strategy: simple-shuffle
  fallbacks:
    - chat-default: ["chat-long"]
    - chat-long: ["chat-default"]
  num_retries: 2
  timeout: 60
  allowed_fails: 3
  cooldown_time: 30

general_settings:
  master_key: os.environ/GATEWAY_MASTER_KEY
  database_url: os.environ/DATABASE_URL
```

两个同名的 `chat-default` 部署会组成一个模型组，`simple-shuffle` 在组内按权重随机分流；`fallbacks` 指向另一个模型组，在组内重试耗尽后触发。`allowed_fails` 和 `cooldown_time` 相当于简易熔断：某个部署在冷却窗口内失败次数超限后先冷却一段时间，避免每个请求都去撞超时。注意配置文件里读取环境变量要用 `os.environ/变量名` 的写法，普通的 `${VAR}` 不会被这层配置解析器替换。配置了 PostgreSQL 的 `database_url` 后，网关才能持久化虚拟 key、团队预算和消费记录，再通过管理接口按租户签发 key 和设置限额。

路由策略一开始用轮询或加权就够了，不要急着按延迟或成本自动选模型。不同模型在指令遵循、工具调用和长上下文上的能力不同，没有评测集支撑的动态路由，很容易把用户的请求悄悄导到一个答不好的模型上。降级链也一样，换供应商不是换个 URL，系统提示词、工具 schema、流式事件格式和输出格式都要做兼容性验证。

## 流式代理的关键代码边界

流式转发本身不难，难的是超时、重试和计量三个边界同时正确。下面这段 Python 示例展示了网关转发 SSE 时最容易忽略的几点：强制带上 usage 统计、按块透传不缓冲、以及首个字节发出后不再重试。

```python
import json
import httpx
from fastapi.responses import StreamingResponse

UPSTREAM = "http://provider.example.com/v1/chat/completions"

async def stream_chat(payload: dict):
    payload = {**payload, "stream": True,
               "stream_options": {"include_usage": True}}
    timeout = httpx.Timeout(connect=5.0, read=120.0, write=10.0, pool=5.0)
    async with httpx.AsyncClient(timeout=timeout) as client:
        async with client.stream("POST", UPSTREAM, json=payload) as resp:
            if resp.status_code != 200:
                body = await resp.aread()
                # 首个字节尚未发出，可以在这里按 429/5xx 决定是否切换供应商
                yield f"data: {json.dumps({'error': body.decode(errors='ignore')[:200]})}\n\n".encode()
                return
            async for line in resp.aiter_lines():
                if not line.startswith("data:"):
                    continue
                yield (line + "\n\n").encode()
                if line.strip() == "data: [DONE]":
                    return
```

调用方用 `StreamingResponse` 返回时不要去读完整响应体，也不要在中间加会攒包的压缩或缓冲。`stream_options.include_usage` 只对 OpenAI 兼容的 Chat Completions 生效，有些兼容实现会直接报参数错误，Anthropic 则在流事件里自带 usage，这些差异需要在供应商适配层抹平。超时要拆成连接超时、首 token 超时、块间空闲超时和总时长，四个值含义完全不同：httpx 的 `read` 超时只覆盖单次读取等待，首 token 和总时长往往要自己加计时器或任务取消，值设得太短会误杀正常推理，太长又会让坏连接一直占着资源。

重试规则要明确区分阶段。第一个 token 还没发给客户端之前，遇到 429、5xx 或超时可以换供应商重试，优先遵循上游返回的 `Retry-After`；一旦已经输出过内容，再重试就会产生重复文本，此时只能带着错误事件结束流。对于非流式请求，400、401、403 和上下文超长这类错误不该重试，429 和 5xx 则带上指数退避和随机抖动，并设置次数上限。还要注意 temperature 大于零时请求本身不幂等，重试意味着可能多付一次费用，所以网关需要记录每次尝试的费用，而不只是最终成功的那个响应。

## 配额、缓存与计量里的坑

token 配额比请求数限流难得多。请求到达时输出长度未知，常见做法是按输入 token 加 max_tokens 做预占，响应结束后按实际 usage 多退少补；预占要设过期时间，避免客户端异常断开后额度一直挂着。不同供应商对 usage 的返回方式不一致，流式响应在 OpenAI 侧需要显式传 `stream_options`，有些兼容接口根本不返回 usage，只能按各家 tokenizer 估算。配额计数涉及并发扣减，必须用 Redis 的原子脚本或 Lua，否则并发请求很容易超卖；同时要和供应商侧的 429 限流联动，别让网关自己的配额显示还有余量，上游却已经拒绝。

缓存要克制。精确匹配缓存可以按租户、模型、消息内容、temperature、工具定义等字段做键，适合固定问答或模板化场景；语义缓存看起来省 token，但在业务问答里很容易把相近问题的错误答案复用出去，风险大，除非有严格的命中阈值和人工抽检。任何缓存都要按租户隔离，带用户隐私或实时数据的请求不应缓存。日志和审计同样要处理隐私，默认只记摘要、token、延迟和请求 id，完整内容按需加密留存并设置短生命周期。

还有一类容易被忽略的问题是模型差异带来的隐性兼容。不同供应商对 system 消息的位置、工具调用参数、JSON 输出模式和最大上下文的处理不一样，网关做协议转换时稍不注意就会改变行为。比较稳妥的做法是给每个路由别名配一组固定的契约测试，模型或配置变更后自动跑一遍，再配合按供应商统计的 TTFT、错误率和单次成本看板。网关的价值是让切换模型和降级变成配置问题，但它不能替代对模型能力的评估，也不能为了统一接口而藏掉上游真实的错误。

## 参考文档

- [LiteLLM Docs — Fallbacks (Provider Failover)](https://docs.litellm.ai/docs/proxy/reliability)
- [LiteLLM Docs — Router - Load Balancing](https://docs.litellm.ai/docs/routing)
- [LiteLLM Docs — Virtual Keys](https://docs.litellm.ai/docs/proxy/virtual_keys)
- [OpenAI API Docs — Error Codes](https://developers.openai.com/api/docs/guides/error-codes)
- [Kong Blog — Kong AI Gateway Goes GA, New Capabilities Added](https://konghq.com/blog/product-releases/ai-gateway-goes-ga)
