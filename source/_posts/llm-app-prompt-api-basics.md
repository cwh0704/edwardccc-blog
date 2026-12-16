---
title: "大模型应用入门：从 Prompt 到 API"
date: 2023-05-20 14:54:00
description: "从对话消息结构、系统提示和上下文窗口讲起，说明 token 计费方式，给出一个不依赖框架的 API 调用封装，并梳理提示词设计与输出解析的常见问题。"
categories:
  - AI 工程
tags:
  - LLM
  - Prompt
cover: /img/covers/llm-app-prompt-api-basics.svg
---

第一次调对话接口时，有个直觉很容易出错：以为像普通问答服务一样，客户端发一句、服务端记住上下文。实际并不是。Chat Completions 接口完全无状态，所谓“多轮对话”是每次把系统提示、历史问答和当前问题完整传给模型，模型再从这一整段消息续写回答。理解这一点，后面的 token 计费、上下文溢出和 prompt 设计才说得通。

从一次最原始的 HTTP 调用写起，先不依赖任何框架，把消息结构、上下文窗口、提示词和输出校验摸清楚。很多工程问题在这一层就能定位，不必急着上抽象。

<!-- more -->

## 消息结构、上下文窗口与 token

一次请求的核心是 `messages` 数组，每条消息有 `role` 和 `content`：

- `system`：设定模型的身份、约束和输出格式，通常放第一条。它只是模型输入的一部分，用来施加软约束，并不是权限控制，后面的用户消息仍可能让它偏离要求。
- `user`：用户输入或应用拼装的任务描述。
- `assistant`：模型之前的回复，也用于少样本示例中给出期望答案。

模型只会根据传入的消息生成下一条 `assistant` 消息，不会读写任何服务端会话。下面是一个不借助 SDK 的最小调用：

```python
import os
import requests

resp = requests.post(
    "https://api.openai.com/v1/chat/completions",
    headers={"Authorization": f"Bearer {os.environ['OPENAI_API_KEY']}"},
    json={
        "model": "gpt-3.5-turbo",
        "messages": [
            {"role": "system", "content": "你是严谨的后端技术助理，先给结论再给步骤；不确定时直接说明。"},
            {"role": "user", "content": "MySQL 联合索引 (a,b,c) 在 WHERE b=1 AND a=2 时能用上几列？"},
        ],
        "temperature": 0.2,
        "max_tokens": 512,
    },
    timeout=30,
)
resp.raise_for_status()
data = resp.json()
choice = data["choices"][0]
print(choice["message"]["content"])
print(choice["finish_reason"], data["usage"])
```

`usage` 里有 `prompt_tokens`、`completion_tokens` 和 `total_tokens`，计费按输入和输出两部分分别累加；即使 `gpt-3.5-turbo` 在 2023 年 5 月的价格是每千 token 统一 0.002 美元，接口也已经把输入和输出 token 分开返回，后面换成区分输入输出价格的新模型时账才对得上。上下文窗口限制的是“输入加上本次请求允许生成的输出总量”：如果模型窗口是 4096 token，输入已经用了 3800，`max_tokens` 还写 512，请求会直接返回上下文超长错误。`max_tokens` 只约束输出上限，并不能兜住输入超长，输入要在发请求前自己裁剪。

token 也不是字数或单词数。同一个词在不同语言里可能被切成多个 token，中文文本的 token 数往往和汉字数接近但并不相等，具体取决于分词器。`gpt-3.5-turbo` 和 `gpt-4` 使用 `cl100k_base` 编码，可以用 `tiktoken` 在本地估算：

```python
import tiktoken

enc = tiktoken.get_encoding("cl100k_base")

def estimate_prompt_tokens(messages):
    total = 0
    for m in messages:
        total += len(enc.encode(m["role"])) + len(enc.encode(m["content"])) + 4
    # +4 是 gpt-3.5-turbo-0301 每条消息的格式开销，末尾再按回复前缀留 3 token
    # 不同模型版本这条开销可能是 3 或 4，精确值以服务端返回的 usage 为准
    return total + 3

print(estimate_prompt_tokens([{"role": "user", "content": "你好，帮我优化这条 SQL"}]))
```

`finish_reason` 必须检查：`stop` 是正常结束，`length` 表示撞到了 `max_tokens` 被截断，这时把内容直接展示给用户，可能得到半句话甚至半个 JSON。

## Prompt 怎么写才稳定

把 prompt 拆成四块比较稳妥：角色与边界、任务说明、输入材料、输出格式。四块写全，比堆砌“请你成为专家”有效得多。

1. 角色和边界用一两句说清楚能做什么、不能做什么，比如“只能依据给定资料回答，资料不足就说明不知道”，而不是空泛地要求“回答准确”。
2. 任务说明要具体到动作和判断条件，例如“从日志中提取时间、错误码和受影响接口；无法确定的字段填 null”。
3. 输入材料用明确的分隔符包起来，例如 `<context>...</context>` 或三个反引号，避免用户输入里的句子和指令混在一起。
4. 输出格式给出字段名、类型和一个示例。需要程序解析时直接要求 JSON，但不要相信模型一定输出合法 JSON，后面仍要校验。

少样本示例放在 `assistant` 消息里或直接在 prompt 中给出输入输出对，对分类、抽取这类任务提升很明显。`temperature` 控制采样随机性，抽取和分类用 0 或很低的值，文案生成再调高；它和 `top_p` 通常只调一个，两个一起改很难判断效果来自哪里。即使温度设为 0，也不代表逐字节确定，服务端批处理和浮点计算都可能带来细微差异，涉及关键判断时不要把“温度 0”当作严格一致性的保证。

还有一个常见错误是把聊天记录无限追加。每轮都把全部历史重发，输入 token 会随对话轮数近似线性增长，成本越聊越高，最后还会撞上窗口上限。常见处理是保留系统提示加最近若干轮，超出预算时把更早的对话做摘要，或者只保留与当前任务相关的片段。摘要本身也可能丢信息，重要事实应该结构化存储，而不是指望模型从长历史里记住。

## 输出解析、异常处理与最小封装

拿到响应后至少要做四件事：确认 HTTP 状态、检查 `finish_reason`、校验内容非空、把 `usage` 记录下来。HTTP 错误要分类处理：`400` 多半是参数或上下文问题，重试没意义；`401`/`403` 是密钥或权限问题；`429` 先看响应体，可能是限流，也可能是额度用尽，前者按退避重试，后者要查账单；`5xx` 和超时可以按退避策略重试，但每次都立刻重试，反而会把限流打得更严重。超时也要设，非流式请求生成几百 token 可能需要十几秒，不能沿用内网接口那种 2 秒超时；`requests` 的 `timeout` 是连接和读等待的时限，不是整个请求的总耗时，外层最好再设一个总预算。

下面是一个很小但够用的封装，重点是把模型、参数和用量集中管理，方便以后替换供应商或加缓存：

```python
import time

class LLMClient:
    def __init__(self, session, api_key, base_url="https://api.openai.com/v1"):
        self.session = session
        self.base_url = base_url.rstrip("/")
        self.headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}

    def chat(self, messages, model="gpt-3.5-turbo", max_tokens=512, temperature=0.2):
        start = time.monotonic()
        resp = self.session.post(
            f"{self.base_url}/chat/completions",
            headers=self.headers,
            json={"model": model, "messages": messages,
                  "max_tokens": max_tokens, "temperature": temperature},
            timeout=(5, 60),
        )
        latency_ms = int((time.monotonic() - start) * 1000)
        resp.raise_for_status()
        body = resp.json()
        usage = body.get("usage", {})
        # 生产环境这里应写审计日志，包含 request id、模型、耗时和 token，而不是完整敏感内容
        print({"model": model, "latency_ms": latency_ms, "prompt_tokens": usage.get("prompt_tokens")})
        return body["choices"][0]
```

处理输出时，如果要求 JSON，先尝试 `json.loads`，失败再有限次重试或走修复逻辑，不要把异常直接抛给用户。返回的 `content` 里偶尔会带 markdown 代码围栏，解析前要先去掉。对于检索类应用，还要在应用层核对答案中的引用编号是否真的出现在检索结果里，不能只靠提示词约束。

## 模型选择与安全边界

同一个任务可以用不同模型分层：信息抽取、格式转换、简单分类用便宜且快的 `gpt-3.5-turbo`，复杂推理、长文档理解和质量要求高的场景再上 `gpt-4`。以 2023 年 5 月的接口价格为例，`gpt-3.5-turbo` 是每千 token 0.002 美元，`gpt-4` 8k 窗口输入 0.03、输出 0.06 美元，`gpt-4-32k` 是它的两倍；`gpt-4` 当时提供 8k 和 32k 两种上下文规格。模型之间价格和延迟差很多，先用小模型跑评估集，确认达不到要求再升级。长上下文并不意味着应该无脑塞满，输入越长费用越高，模型抓住关键信息的难度也越大。

安全上有两条底线：一是不要把数据库密码、内部密钥、真实客户隐私写进 prompt 或日志；二是用户可控的文本和系统指令要在结构上分开，尤其是当用户输入会被拼进 system prompt 时，必须意识到 prompt 注入的风险。让模型执行的敏感动作（查库、调接口）在应用层再做权限校验，不能把 system 提示当成权限系统。入门阶段不需要复杂框架，把消息结构、token 预算、输出校验和错误分类这四件事做扎实，后面再加检索、工具调用或框架，都会顺很多。

## 参考文档

- [OpenAI Cookbook — How to format inputs to ChatGPT models](https://developers.openai.com/cookbook/examples/how_to_format_inputs_to_chatgpt_models)
- [OpenAI API Reference — Create chat completion](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create/)
- [OpenAI API Docs — Prompt engineering](https://developers.openai.com/api/docs/guides/prompt-engineering)
- [OpenAI API Docs — Safety best practices](https://developers.openai.com/api/docs/guides/safety-best-practices)
- [Simon Willison — Prompt injection: What's the worst that can happen?](https://simonwillison.net/2023/Apr/14/worst-that-can-happen/)
