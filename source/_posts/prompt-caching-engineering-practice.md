---
title: "Prompt Caching 工程实践：命中率、失效与成本"
date: 2026-11-25 20:35:00
description: "拆解显式断点、自动前缀与磁盘缓存三类机制，讲清提示词排布、失效与版本管理、写入溢价和读取折扣的核算方法，以及多租户与流式下的监控口径。"
categories:
  - AI 工程
tags:
  - Prompt Caching
  - LLM
  - 推理成本
cover: /img/covers/prompt-caching-engineering-practice.svg
---

线上账单里输入 token 占了九成，系统提示和工具定义加起来三万多个 token，缓存命中率却接近零。把实际请求打印出来比对，常能看到第一行写着当前时间，或工具列表按 Go map 的遍历顺序拼接，两个请求只差几个字段的顺序。前缀缓存按 token 序列匹配，第一个不同的 token 之后整段都要重算；这样的字段留在前面，后面的内容再稳定也用不上。

缓存省掉的是 prefill 计算，计费上分成写入和读取两档，各有倍率、TTL 和失效规则。把差异放进成本模型里更有用。

<!-- more -->

## 显式断点、自动前缀与持久缓存

各家开关和控制粒度并不一样。Anthropic Messages、Bedrock Converse 和 GPT-5.6 之后的 OpenAI 接口支持显式断点，分别用 `cache_control`、`cachePoint` 和 `prompt_cache_breakpoint`，一次最多四处；Anthropic 另有顶层 `cache_control` 自动模式。Gemini 2.5 起默认隐式缓存，4 只保留这一种，3 和 2.5 仍可用 `CachedContent` 管理 TTL。DeepSeek 不设断点，请求结束后把前缀写成磁盘缓存单元，后续请求完整匹配某个单元才算命中。

计费上，写入通常比基础输入贵，读取打折。Anthropic 的 5 分钟写入是 1.25 倍、1 小时 2 倍、读取 0.1 倍，部分新模型读价低至 0.025 倍；OpenAI 从 GPT-5.6 起默认 30 分钟写入 1.25 倍，12 小时写入 2.5 倍，读取多为 0.1 倍；Gemini 隐式缓存不收存储费和写入费，只对命中 token 打折。多数接口也有最低 token 门槛，512 到 4096 不等，低于门槛请求照常返回，缓存计数为零。

## 把稳定内容放在断点之前

Claude 按 tools、system、messages 的顺序序列化请求，Gemini 把 tools 排在 system_instruction 之前，`thinking_level` 更靠前。稳定内容尽量靠前：工具定义、系统提示、长期资料或示例，然后是会话历史，最后才是时间、请求 ID、租户 ID 和本轮问题。租户标识放进系统提示开头，会让每个租户各写一份缓存，公共部分永远命中不了。

另一个常见误判是把 `cache_control` 打在每轮都变的消息上。写入只发生在断点，读取从断点往回找此前写过的条目，最多回看 20 个块。断点后的内容一变，断点处的哈希就变，回看找不到稳定部分的写入记录，结果每次都在付写入价。断点要落在最后一块跨请求不变的内容上，变化的部分放在断点之后。工具列表也要固定顺序和序列化结果，Python 用 `json.dumps(..., sort_keys=True)`，Go 不要直接遍历 map 生成 schema，字段顺序和省略方式在各进程间保持一致。

最小请求里，断点在长手册末尾，租户和问题在断点之后：

```python
import anthropic

client = anthropic.Anthropic()
SYSTEM = "你是订单支持助手，只依据手册回答。"
HANDBOOK = open("handbook.md", encoding="utf-8").read()

resp = client.messages.create(
    model="claude-sonnet-4-6",
    max_tokens=800,
    system=[
        {"type": "text", "text": SYSTEM},
        {"type": "text", "text": HANDBOOK,
         "cache_control": {"type": "ephemeral"}},
    ],
    messages=[{"role": "user",
               "content": "tenant=t-42\n订单 A1001 还没发货"}],
)
u = resp.usage
total = u.input_tokens + (u.cache_creation_input_tokens or 0) + (u.cache_read_input_tokens or 0)
print((u.cache_read_input_tokens or 0) / total, u.cache_creation_input_tokens or 0)
```

## 提示词、工具与模型变更的发布方式

Claude 的缓存层级是 tools → system → messages，改动上层会让该层及之后全部失效。工具定义改一个字，整段作废；开关联网搜索或引用只让 system 和 messages 失效；`tool_choice` 只影响 message 层；图片、thinking 配置和 effort 变化也会让消息层失效，个别模型上还包括 system 和 tools。Gemini 的非延迟工具在 system_instruction 之前，顺序一变，系统提示和历史一起失效。模型或 tokenizer 变化，旧缓存不能复用。

发版时把 `(model, tools_schema, system_prompt, template_version)` 的哈希写进日志和指标标签，命中率下跌时能定位是哪次变更。模板要改就升版本号，灰度流量按版本分流、各自建缓存；新版本上线后先发一个请求等响应开始再放量，并发冷请求只会一起触发写入。Claude 的 TTL 从请求开始计时，响应生成也算在内，长时间流式输出会吃掉不少 5 分钟窗口，回复慢的会话必要时改用 1 小时 TTL。

## 成本、命中率与毛利核算

先算回本所需的总调用次数 `n`（首轮写入 1 次加后续缓存复用 `n-1` 次）：写入倍率 `w`、读取倍率 `r` 时，`w + (n-1)r < n` 才算省。按读取 0.1 倍计，1.25 倍写入总跑 2 次（复用 1 次）就能回本，2 倍或 2.5 倍写入要总跑 3 次（复用 2 次）才划算。Anthropic 的 5 分钟 TTL 每次命中免费续期，请求间隔在 5 分钟内的密集流量用默认档；间隔超过 5 分钟、一小时内能跑满 3 次以上（复用 2 次以上），1 小时档才低于不用缓存，一小时内只跑两次反而更贵。

命中率要按 token 算，分母是读、写和未命中三部分之和，请求命中率会掩盖长前缀的收益。读/写比太低说明前缀里混进了每轮变化的内容，写入费吃掉了折扣。稳态模型可以按 `前缀 × (命中率 × 读倍率 + (1 - 命中率) × 写倍率) + 新增输入` 算出等效输入 token，乘以基础单价即成本；输出不受缓存影响。40k 前缀、90% 命中、基础价 $3/M 输入和 $15/M 输出时，单次成本约从 $0.131 降到 $0.037；按每次 $0.15 收费，毛利从 12% 升到 75%。

```python
def per_call(prefix: int, suffix: int, out: int, hit: float,
             base_in: float = 3.0, out_price: float = 15.0,
             write: float = 1.25, read: float = 0.1,
             price: float = 0.15) -> tuple[float, float]:
    in_cost = (prefix * (hit * read + (1 - hit) * write) + suffix) * base_in / 1e6
    cost = in_cost + out * out_price / 1e6
    return cost, 1 - cost / price

def min_total_calls(write: float, read: float = 0.1) -> int:
    # 返回首次写入加后续缓存复用的最少总调用次数（对应缓存复用 n - 1 次）
    n = 1
    while write + (n - 1) * read >= n:
        n += 1
    return n

cost, margin = per_call(40_000, 800, 600, hit=0.9)
print(f"${cost:.4f}/call, margin {margin:.0%}")   # $0.0372/call, margin 75%
print(min_total_calls(1.25), min_total_calls(2.0), min_total_calls(2.5))  # 2 3 3
```

## 多租户、流式与监控口径

缓存按组织或工作区隔离，不按终端租户划分。Anthropic 的 Claude API 还按 workspace 隔离，Bedrock 和 Google Cloud 托管版按组织隔离，Gemini 按项目隔离。跨租户共享前缀能省钱，要求隔离就按租户拆 workspace 或 project。租户 ID、用户信息放在断点之后，公共部分仍能共享，放到系统提示里就变成每个租户各存一份。OpenAI 的 `prompt_cache_key` 用稳定值把请求路由到同一缓存分组，不要每请求随机生成。

流式接口的 usage 通常在首包或最后一包里。Claude 的 `cache_read_input_tokens` 和 `cache_creation_input_tokens` 在 `message_start` 事件里，`input_tokens` 只算最后一个断点之后的未命中部分，总输入要自己把三项相加；OpenAI Chat Completions 要打开 `stream_options.include_usage`，usage 在末尾的空 choices chunk；Responses 和 Gemini Interactions 在完成事件里给出总用量。取消流时服务端可能已生成部分输出，本地日志拿不到用量，对账以平台账单为准。

入库前把各家字段归一到读、写、未命中三个数：OpenAI 读 `input_tokens_details` 或 `prompt_tokens_details` 里的 cached_tokens 和 cache_write_tokens，Gemini 读 total_cached_tokens 和 total_input_tokens，DeepSeek 用 prompt_cache_hit_tokens 与 prompt_cache_miss_tokens；按 token 加权统计命中率，再按模型、版本和租户聚合读/写比、TTFT 与单次成本。

前缀缓存也有不划算的流量：一次性请求、短于最低门槛的提示、输入短而输出长的任务，以及前缀每轮都变的对话。上线前先发一次，等响应开始后用相同前缀再发一次，在 usage 里确认第二次出现非零缓存读取 token，再把这个比例接进日常看板；命中率突然跌到零时，先 diff 渲染后的完整请求，比怀疑服务端更可靠。

## 参考文档

- [Claude Platform Docs — Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)
- [OpenAI API Docs — Prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching)
- [Gemini API Docs — Context caching](https://ai.google.dev/gemini-api/docs/caching)
- [DeepSeek API Docs — Context Caching](https://api-docs.deepseek.com/guides/kv_cache)
- [Amazon Bedrock User Guide — Prompt caching for faster model inference](https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html)
- [Prompt Cache: Modular Attention Reuse for Low-Latency Inference](https://arxiv.org/abs/2311.04934)
