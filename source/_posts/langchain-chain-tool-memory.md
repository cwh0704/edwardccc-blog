---
title: "LangChain 初探：Chain、Tool 与 Memory"
date: 2023-06-20 21:06:00
description: "介绍 LangChain 0.0.x 的提示模板、LLMChain、检索器、工具与记忆组件，给出可运行的链和代理示例，并比较直接调用接口与使用框架的利弊。"
categories:
  - AI 工程
tags:
  - LangChain
  - LLM
cover: /img/covers/langchain-chain-tool-memory.svg
---

搭第一个 RAG 原型时，代码并不复杂：拼 prompt、调接口、解析返回、把检索结果塞进去，两百行 Python 就写完了。真正让人想找框架的，是后来要接向量库、加多轮记忆、让模型根据问题决定调用哪个查询工具，每个供应商的接口细节还不一样，手写胶水代码开始膨胀。LangChain 在这时候进入视野：它把模型、提示词、检索器、工具和记忆抽象成可组合的组件，Chain 负责把它们串起来。

但 2023 年中的 LangChain 还处在 0.0.x 快速迭代期，很多示例能运行但文档跟不上代码，抽象层数多，出错时先要搞清楚问题出在框架还是出在自己的 prompt。把它当成一组可以挑着用的积木更合适，没必要全盘接受每个抽象。

<!-- more -->

## Prompt、Model 与 Chain：把一次调用串起来

最基础的三个组件是提示词模板、模型和输出提取。`ChatPromptTemplate` 支持按角色组织消息，模型返回的是 `AIMessage` 对象，`LLMChain` 负责把模板渲染成消息、调用模型并取出文本结果：

```python
from langchain.chains import LLMChain
from langchain.chat_models import ChatOpenAI
from langchain.prompts import ChatPromptTemplate

prompt = ChatPromptTemplate.from_messages([
    ("system", "你是代码评审助手，只指出 diff 中的潜在缺陷，按严重程度排序。"),
    ("human", "语言：{language}\nDiff：\n{diff}"),
])
llm = ChatOpenAI(model="gpt-3.5-turbo", temperature=0)
chain = LLMChain(llm=llm, prompt=prompt)

result = chain.run(
    language="Java",
    diff="- int count = 1;\n+ long count = 1;",
)
print(result)
```

`LLMChain` 加上自定义 prompt 几乎能覆盖单轮调用的所有需求，需要多步串联时再用 `SequentialChain` 或自己写函数组合；`ChatOpenAI` 的 `model`、`temperature`、`max_tokens` 这些参数会原样透传给接口。调试时给链加上 `verbose=True`，或者自己 print 渲染后的消息列表，看框架实际发给模型的完整内容。很多时候模型答得不好，问题出在模板里多拼了一段格式说明，或者变量没填上却悄悄传了空字符串。

`ChatPromptTemplate` 的变量校验并不总是等调用前就报，输入里多出来的字段会被忽略，缺少的变量通常在格式化阶段才抛 `KeyError`。生产代码里可以先检查 `prompt.input_variables` 是否都被赋值、关键变量是否非空，并把渲染后的 prompt 记入可配置的调试日志，避免“模板看着对、实际发出去的内容不对”。另外，0.0.x 阶段导入路径和类名变化很频繁，锁定版本并在升级前跑一遍关键链路的回归测试，比读 release note 更实际。

## Retriever、Tool 与 Agent：让模型用上外部能力

检索器（Retriever）的接口很薄：输入一个字符串，返回若干 `Document`，带正文 `page_content` 和 `metadata`。向量库对象通常可以直接 `as_retriever(search_kwargs={"k": 4})`，再接到 `RetrievalQA` 或自定义链上。这里容易忽略的是拼接阶段：`RetrievalQA` 默认的 stuff 链只把每个 `Document` 的 `page_content` 拼进上下文，标题、版本、链接这些元数据并不会自动带给模型，引用自然对不上。要么自定义 prompt 自己从 `Document.metadata` 里取出标题和来源并编号，要么打开 `return_source_documents=True`，在返回结果里单独展示引用列表。

工具调用让 Agent 能根据问题自行决定是否调用函数，实际跑起来容易遇到两类问题：工具描述写得含糊，模型会传错参数；模型输出格式解析失败，Agent 会直接抛异常：

```python
from langchain.agents import AgentType, initialize_agent
from langchain.chat_models import ChatOpenAI
from langchain.tools import tool

@tool
def get_ticket_status(ticket_id: str) -> str:
    """根据工单号查询当前处理状态。输入必须是形如 T-1001 的工单号。"""
    rows = {"T-1001": "处理中，等待研发确认", "T-1002": "已解决"}
    return rows.get(ticket_id.strip().upper(), "未找到该工单")

llm = ChatOpenAI(model="gpt-3.5-turbo", temperature=0)
agent = initialize_agent(
    [get_ticket_status],
    llm,
    agent=AgentType.CHAT_ZERO_SHOT_REACT_DESCRIPTION,
    verbose=True,
    max_iterations=4,
    handle_parsing_errors=True,
)
print(agent.run("帮我看下 T-1001 现在什么状态"))
```

几个参数需要显式设置。`max_iterations` 限制 Agent 的思考与调用轮数，否则模型可能反复调用同一个工具，每轮都是一次完整的计费请求；`handle_parsing_errors=True` 让 ReAct 格式解析失败时把错误反馈给模型重试，避免异常直接冒泡；`verbose=True` 方便看清每一轮 Thought、Action 和 Observation。工具函数本身要校验输入、设置超时和权限，不要假设模型传来的参数一定合法；查询类工具要做幂等，写操作工具更要谨慎，最好只暴露白名单 API，并加入人工确认或 dry-run 模式。

6 月 13 日 OpenAI 刚开放函数调用（function calling），LangChain 0.0.200 也紧接着加入了 functions agent，参数走结构化 JSON，比 ReAct 依赖自由文本格式稳定，但工具入参和返回值仍要在代码里做校验。Agent 的隐式成本也要算清楚：每次工具调用都把之前的思考文本和工具结果重新发给模型，调用链越长 token 越多，延迟也越高。能写成固定流程的场景，用确定性代码或者固定 Chain 更可靠，也更容易测试。

## Memory：会话状态在应用侧

模型接口无状态，LangChain 的 Memory 实际是把历史消息保存下来，并在下次调用时注入 prompt。常见的几种：`ConversationBufferMemory` 保存全部历史，简单但会无限增长；`ConversationBufferWindowMemory` 只保留最近 k 轮交互（约 2k 条消息）；`ConversationSummaryMemory` 用额外的模型调用压缩历史，省 token 但会丢细节，而且每次生成摘要本身也有延迟和费用；`ConversationSummaryBufferMemory` 把近期原文和更早摘要结合起来，是不少项目的折中选项。

```python
from langchain.chains import ConversationChain
from langchain.chat_models import ChatOpenAI
from langchain.memory import ConversationBufferWindowMemory

memory = ConversationBufferWindowMemory(k=6)
chat = ConversationChain(
    llm=ChatOpenAI(model="gpt-3.5-turbo", temperature=0.2),
    memory=memory,
)
print(chat.predict(input="我在排查 MySQL 联合索引失效的问题"))
print(chat.predict(input="刚才那个问题，如果是范围条件呢？"))
```

窗口滑出去之后模型会忘记更早的内容，所以重要约束要么放进 system prompt，要么在业务层结构化保存。窗口记忆只按轮数 `k` 裁剪，实际 prompt 长度还取决于每轮内容的长短，最好再按估算 token 数兜底；默认的 `ConversationChain` 提示词比较简陋，聊天模型场景更常见的是自己写一个包含 `system` 消息和 `MessagesPlaceholder("history")` 的 `ChatPromptTemplate`，并让 memory 以消息列表形式注入。

更重要的是，Memory 对象是进程内有状态的对象，不能做成全局单例。Web 服务里多个用户并发请求会串话，多实例部署时同一个用户的下一轮请求落到另一台机器上又会“失忆”。正确做法是按会话 id 创建或加载 Memory，把历史存到 Redis 或数据库里，并给每个会话设置 TTL 和容量上限；如果使用流式输出，还要处理请求失败时不要写入半截历史，最好等完整响应落库后再更新会话状态。

## 直接调用 SDK 与使用框架的取舍

使用场景大致可以分成两类。做原型、内部工具、需要快速接多种向量库和工具的探索型项目，LangChain 很划算：检索器、工具、记忆这些组件能省掉大量胶水代码。对延迟、成本、可观测性要求高的核心链路，需要更谨慎：框架升级频繁，0.0.x 阶段常有导入路径和类名变化；多层封装会掩盖真实 prompt 和重试行为，排查问题时要先穿透抽象；版本锁定后安全问题或供应商接口变化又需要主动升级。

一种折中做法是薄封装：模型调用和重试、超时、日志这一层自己写，链和工具编排先用 LangChain 探索，验证有价值后再把稳定流程固化为直接调用或简单封装，只保留框架里真正省事的检索集成。无论选哪条路，都要记录渲染后的 prompt、模型原始响应、token 用量和工具调用参数；框架可以替换，这些可观测数据才是排查和优化的依据。

## 参考文档

- [OpenAI — Function calling and other API updates](https://openai.com/index/function-calling-and-other-api-updates/)
- [arXiv:2210.03629 — ReAct: Synergizing Reasoning and Acting in Language Models](https://arxiv.org/abs/2210.03629)
- [LangChain v0.0.200 — ConversationBufferWindowMemory Source](https://github.com/langchain-ai/langchain/blob/v0.0.200/langchain/memory/buffer_window.py)
- [LangChain v0.0.200 — Agent Initialization & Tools (initialize.py)](https://github.com/langchain-ai/langchain/blob/v0.0.200/langchain/agents/initialize.py)
- [LangChain Blog — Autonomous Agents & Agent Simulations](https://www.langchain.com/blog/agents-round)
