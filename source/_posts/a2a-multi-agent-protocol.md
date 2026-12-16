---
title: "A2A 与多 Agent 协作协议初探"
date: 2026-02-10 12:53:00
description: "围绕 Agent Card、任务生命周期与消息格式，比较 A2A 与 MCP 的定位差异，并梳理 Agent 间互操作落地中的边界与常见坑点。"
categories:
  - AI 工程
tags:
  - A2A
  - Agent
cover: /img/covers/a2a-multi-agent-protocol.svg
---

如果只用一个 Agent 调用自己封装好的工具，MCP 已经基本够用；但当客服编排 Agent 需要把退款争议交给结算团队的专职 Agent 处理时，如果没有统一协议，只能写一份 REST 文档、约定几个字段，再祈祷对方不要悄悄改接口。A2A（Agent2Agent）协议由 Google 在 2025 年 4 月提出，同年 6 月捐给 Linux Foundation 成为独立项目，目标就是给“Agent 调 Agent”这一层互操作定一套通用约定。

需要说明的是，A2A 仍在快速演进。下面的内容以 0.3 版规范为主；从 0.2 到 0.3 已经出现过 Agent Card 路径变更、新增 gRPC 和 REST 绑定、增加 Agent Card 签名等调整，真正对接时应先确认对方实现的版本。

<!-- more -->

## Agent Card：把能力发现标准化

A2A 的第一个约定是 Agent Card：每个 Agent 在固定路径 `/.well-known/agent-card.json` 暴露一份 JSON 描述，告诉调用方自己是谁、遵循哪个协议版本、能做什么、怎么认证、支持哪些输入输出模态。0.3 版本把早期使用的 `agent.json` 路径改成了 `agent-card.json`，旧客户端需要注意兼容。

```json
{
  "protocolVersion": "0.3",
  "name": "BillingAgent",
  "description": "处理账单查询与退款资格预审的专职 Agent",
  "url": "https://billing.example.com/a2a",
  "preferredTransport": "JSONRPC",
  "version": "1.0.0",
  "capabilities": {"streaming": true, "pushNotifications": true},
  "defaultInputModes": ["text/plain", "application/json"],
  "defaultOutputModes": ["text/plain", "application/json"],
  "skills": [{
    "id": "refund-eligibility",
    "name": "退款资格预审",
    "description": "输入订单号，返回是否符合退款条件及原因",
    "tags": ["billing", "refund"],
    "examples": ["查一下示例订单 ORD-7F3A2C 能否退款"]
  }],
  "securitySchemes": {
    "bearer": {"type": "http", "scheme": "bearer"}
  },
  "security": [{"bearer": []}]
}
```

`skills` 是最值得花心思设计的部分：它相当于这个 Agent 对外承诺的能力清单，名称、描述、标签和示例会直接影响另一个 Agent 是否会正确委托任务。描述要写清楚边界和输入前提，比如“只做资格预审，不执行实际退款”，否则上游很容易把副作用任务也发过来。`capabilities` 声明流式、推送通知等可选能力；0.3 还增加了 `signatures` 字段，可以对 Agent Card 做 JWS 签名，敏感能力也可以只放在需要认证的扩展卡片里。

生产环境还要考虑信任问题：卡片可能来自不可控的外部站点，需要校验来源与 TLS，关键场景应缓存并固定版本，有条件时校验卡片签名。卡片一旦变化，对调用方而言就是接口变更，应当像 API 一样做变更评审和通知。

## 任务与消息：异步优先的模型

和普通接口调用不同，A2A 的核心对象是任务（Task）。客户端把消息发给远端 Agent，远端可以立即返回一条消息，也可以创建一个带 ID 的任务；任务状态会在 `submitted`、`working`、`input-required`、`auth-required`、`completed`、`failed`、`canceled`、`rejected` 之间流转。任务里既有消息历史，也有最终产出物（Artifact）。

消息由若干 Part 组成，常见的有文本、文件和结构化数据。`input-required` 状态很关键：远端 Agent 在信息不足或涉及敏感操作时，可以暂停任务向调用方要补充信息；`auth-required` 则用于需要额外认证才能继续的场景，比直接失败更利于多轮协商。下面是一个 JSON-RPC 风格的任务提交示例（字段可能随版本微调）：

```json
{
  "jsonrpc": "2.0",
  "id": "req-1024",
  "method": "message/send",
  "params": {
    "message": {
      "role": "user",
      "messageId": "msg-01",
      "contextId": "ctx-2026-02",
      "parts": [{"kind": "text", "text": "预审示例订单 ORD-7F3A2C 的退款资格"}]
    },
    "configuration": {"acceptedOutputModes": ["application/json"]}
  }
}
```

除 JSON-RPC 外，0.3 规范还定义了 gRPC 和 HTTP+JSON/REST 两种绑定，三者语义等价，服务端至少实现一种即可。对于耗时较长的任务，客户端可以用 `message/stream` 或订阅接口获取增量更新，也可以登记推送回调，在任务状态变化时由远端通知。`contextId` 用于把同一会话或同一业务上下文中的多个任务关联起来，`taskId` 用于后续追问或取消任务；设计自己的 Agent 时要意识到，这里的状态机比同步 RPC 复杂得多，超时、重连、重复提交和取消都需要处理，任务层和业务副作用都要支持幂等。

## 与 MCP 的定位差异

“A2A 会不会替代 MCP”是常见问题。两者解决的不是同一层的问题，实际落地基本是互补关系：

| 维度 | MCP | A2A |
| --- | --- | --- |
| 连接关系 | Agent 调用工具、资源、提示模板 | Agent 委托给另一个 Agent |
| 交互单位 | 工具调用与结果 | 任务、消息、产出物 |
| 状态模型 | 会话内的工具请求响应 | 显式任务生命周期，可多轮 |
| 协议形态 | 本地 stdio 或远程 Streamable HTTP 上的 JSON-RPC | JSON-RPC、gRPC、HTTP+JSON 多种绑定 |
| 开放程度 | 暴露工具侧的具体能力 | 不共享内部工具、记忆和状态 |
| 典型部署 | 本地进程或单个服务 | 跨团队、跨组织的远程端点 |

可以简单记成：MCP 是纵向的，让 Agent 向下够到数据和工具；A2A 是横向的，让 Agent 把整个任务交给另一个“黑盒”Agent。一个结算 Agent 对外暴露 A2A 端点，内部仍然可以挂载多个 MCP 工具。A2A 刻意不要求远端暴露自己的工具和提示词，这是它和“把另一个 Agent 当工具注册”最大的区别，也更适合跨组织边界。

## 落地场景与坑点

现阶段比较合理的场景主要有两类：企业内部按领域拆分的专职 Agent，由编排器统一分派，比如客服、结算、物流各管一段；接入外部服务方的 Agent，通过标准卡片发现能力并委托任务。需要警惕为了“多 Agent”而拆多 Agent：一个 Agent 加几个 MCP 工具往往更便宜、更好调试，只有当任务边界、权限边界或组织边界确实不同，才值得引入 A2A。

实践中的坑大致有几类。认证与授权方面，要使用带受众限制的短期令牌，不能把用户令牌原样透传给下游；0.3 的认证方案支持 Bearer、OAuth 2、OpenID Connect、API Key 和 mTLS，OAuth 2 方案还可以声明元数据地址。安全方面，伪造或篡改的 Agent Card 可能把调用方引到恶意端点，远端 Agent 的返回也应视为不可信输入，里面可能夹带指令，必须和本地指令隔离。循环与成本放大同样常见：A 调 B、B 又调回 A 的委托如果没有跳数上限和预算控制，一次请求可能扩散成多次模型调用。

任务幂等、取消传播、流式连接断线重连同样要在联调阶段专门覆盖，`tasks/resubscribe` 这类接口就是为此准备的。跨 Agent 的链路追踪需要把 trace 上下文一路传下去，否则排查一次失败任务会非常痛苦。总体看，A2A 的方向值得投入，但现阶段更适合先在可控的两三个 Agent 之间做小范围验证，摸清版本兼容和错误处理，再考虑扩到整个组织。

## 参考文档

- [A2A Protocol — Specification Overview](https://a2a-protocol.org/latest/specification/)
- [A2A Protocol — Agent Discovery](https://a2a-protocol.org/latest/topics/agent-discovery/)
- [A2A Protocol — A2A and MCP](https://a2a-protocol.org/latest/topics/a2a-and-mcp/)
- [Announcing the Agent2Agent Protocol (A2A)](https://developers.googleblog.com/en/a2a-a-new-era-of-agent-interoperability/)
- [Linux Foundation Launches the Agent2Agent Protocol Project](https://www.linuxfoundation.org/press/linux-foundation-launches-the-agent2agent-protocol-project-to-enable-secure-intelligent-communication-between-ai-agents)
