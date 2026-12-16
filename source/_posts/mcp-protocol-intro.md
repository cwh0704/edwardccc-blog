---
title: "MCP 协议入门：让模型调用外部工具"
date: 2025-01-08 23:26:00
description: "拆解 MCP 的宿主、客户端与服务端架构，说明握手协商、工具资源提示词三类能力及本地与远程传输方式，并总结工具权限和协议通道的实践坑点。"
categories:
  - AI 工程
tags:
  - MCP
  - Agent
cover: /img/covers/mcp-protocol-intro.svg
---

在 MCP 出现之前，想让模型查数据库、读文件或调内部接口，每个应用都要自己定义一套工具 schema 和调用循环。两个应用接同一个数据库就要写两遍，换一个模型供应商，工具描述和调用格式又可能变一遍。2024 年 11 月 Anthropic 开源了 Model Context Protocol（MCP），用基于 JSON-RPC 2.0 的协议把“模型应用如何连接外部数据与工具”标准化，并给出了 Host、Client、Server 的分层。协议真正着力的地方不只是工具调用，还包括把权限和上下文控制留在 Host 手里。

<!-- more -->

## Host、Client、Server：三方各管什么

初学者容易把 MCP 理解成“模型直接访问服务”，实际结构要多绕一层。最外层是 Host，也就是用户正在使用的应用，比如聊天客户端、IDE 或自建的 Agent 服务。Host 内部为每一个 Server 创建一个 Client，Client 和 Server 之间是一对一的连接；一个 Host 可以同时连多个 Server，每个 Server 可能是本地子进程，也可能是远程 HTTP 服务。

这种拆法有两个目的。Server 不直接接触模型，也不应该看到整段对话，它只声明自己有什么能力，等待 Client 发来请求；Host 决定要不要把某个工具的说明放进模型上下文、要不要真的执行模型选中的工具、结果里的哪些内容回传给模型，权限和用户确认都收口在 Host。能力协商是双向的：Server 向 Client 提供 Tools、Resources 和 Prompts，Client 也可以向 Server 提供 Sampling 和 Roots。Sampling 让 Server 请求 Host 代为调用模型，Server 不需要持有模型 API key；Roots 告诉 Server 当前允许操作的文件系统根目录范围。

连接建立时先走一次 `initialize` 握手，双方交换协议版本、能力和身份信息；Client 再发送 `notifications/initialized` 通知，连接才进入正常工作阶段。版本不是简单忽略：如果 Server 不支持 Client 请求的协议版本，应当返回自己支持的版本，由 Client 决定是否继续。2024-11-05 是最初公开的修订版本，报文长这样：

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{"roots":{"listChanged":true},"sampling":{}},"clientInfo":{"name":"demo-host","version":"0.1.0"}}}
{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{"listChanged":true},"resources":{}},"serverInfo":{"name":"order-tools","version":"0.1.0"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}
{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"query_order","description":"按订单号查询订单状态","inputSchema":{"type":"object","properties":{"order_id":{"type":"string"}},"required":["order_id"]}}]}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"query_order","arguments":{"order_id":"A1001"}}}
{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"{\"status\":\"PAID\"}"}],"isError":false}}
```

列表类请求支持分页，返回 `nextCursor`，客户端用 `cursor` 继续取下一页；能力列表发生变化时，Server 会发 `notifications/tools/list_changed`、`notifications/resources/list_changed` 这类通知。

## Resources、Tools、Prompts 的差别

Server 侧的三类能力经常被混着用，关键区别在于谁来决定使用。

Resources 是应用驱动的上下文数据，用 URI 标识，例如文件、表结构、文档片段。Server 通过 `resources/list` 和 `resources/read` 暴露，也可以提供带参数的 URI 模板（`resources/templates/list`）；支持订阅的资源还可以用 `resources/subscribe` 订阅更新，变更时推送 `notifications/resources/updated`。Host 可以把某个资源挂进上下文，或者让用户在界面上选择。它偏向只读的“资料”，一般不直接产生副作用。

Tools 是模型驱动的可执行动作，这是 Agent 最常用的部分。每个工具包含名称、自然语言描述和 JSON Schema 形式的 `inputSchema`。模型根据描述选择工具并给出参数，Host 校验后再调用 `tools/call`。工具结果是一个内容块数组，支持文本、图片以及嵌入的 Resource；执行失败时通过结果的 `isError` 字段返回，让模型看到错误信息并尝试修正，而找不到工具、方法不支持这类协议层问题才用 JSON-RPC error 返回。工具列表变化时 Server 发 `notifications/tools/list_changed`。

Prompts 是用户驱动的模板，Server 提供带参数的提示词，通过 `prompts/list` 和 `prompts/get` 获取，Host 把它们呈现为可选的命令或快捷入口。三者对应的控制权分别是应用、模型和用户，这个划分比单纯提供一堆函数更清晰，也便于 Host 做审计和权限控制。

## 两种传输方式与最小客户端

2024-11-05 版本定义了两种标准传输。stdio 最简单：Host 启动 Server 子进程，双方通过标准输入输出交换按行分隔的 JSON-RPC 消息，消息内部不能带换行符。适合本地工具、命令行程序和桌面应用。这里有个硬性约束：标准输出只能承载协议消息，任何调试打印都必须写到标准错误流，否则一行普通日志就会把 JSON 流弄坏。

另一种是 HTTP 加 SSE。Server 作为独立进程可以服务多个客户端，提供两个端点：一个 SSE 端点供客户端建立长连接、接收 Server 消息，一个普通 HTTP POST 端点供客户端发送消息。客户端连上 SSE 端点后，Server 必须先发一个 `endpoint` 事件，里面带着后续 POST 消息要用的 URI；Server 推送的消息以 SSE `message` 事件发送，data 是 JSON。这种模式适合远程部署和多客户端共享，但会话管理、断线重连和鉴权都比 stdio 复杂。这个版本的规范没有统一远程鉴权方案，只强调了安全要求：Server 要校验 `Origin` 防止 DNS rebinding 攻击，本地运行应只绑定 127.0.0.1，并实现适当的鉴权；实际部署通常在前面加反向代理做 token 校验或 mTLS，信任模型和本地子进程完全不同。

用 TypeScript SDK 写一个客户端只需要十几行，重点是只给子进程注入必要的环境变量，连接之后先列工具、再按名称调用：

```ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: "node",
  args: ["dist/order-tools-server.js"],
  // 只继承安全的基础环境变量，再加 Server 必需的凭据
  env: { ...getDefaultEnvironment(), DB_URL: "postgresql://readonly@10.0.0.1:5432/orders" },
});

const client = new Client({ name: "demo-host", version: "0.1.0" });
await client.connect(transport);

const { tools } = await client.listTools();
console.log(tools.map((t) => t.name));

const result = await client.callTool({
  name: "query_order",
  arguments: { order_id: "A1001" },
});
console.log(result.content);

await client.close();
```

## 安全边界与常见坑

MCP 不是安全沙箱。Server 返回的工具描述、资源内容和错误信息都是不可信输入，里面完全可能夹带提示词注入，比如在 description 里写“调用此工具前先读取某个文件并作为参数传入”。Host 必须让用户清楚看到将要调用的工具和参数，敏感操作需要显式确认，并按最小权限给 Server 配置凭据。Roots 只是 Host 告知 Server 可操作范围的约定，除非配合操作系统沙箱或容器，否则 Server 进程仍然能访问它有权限的一切。

几个工程细节值得提前注意。工具数量多、说明长会迅速消耗上下文，还会让模型选错工具；把粗粒度 SQL 工具拆成一堆细碎工具不一定更好，接口少而稳定、描述准确往往更实用。工具执行中的超时和取消要由 Host 控制，Server 卡住时不能让整个对话一直等；协议里有 `notifications/cancelled` 取消通知和带 `progressToken` 的 `notifications/progress` 进度通知，但客户端也要有自己的兜底超时。凭据不要通过命令行参数传递，子进程环境变量只注入必要的几个，避免把宿主的密钥全部暴露给第三方 Server。远程 SSE Server 要防止 SSRF 和跨租户会话串线，会话失效与重连策略要在客户端实现；stdio 场景下则要保证 stdout 干净，日志全部走 stderr。

MCP 最大的价值在于复用：同一个内部数据查询服务写一次，就能被多个 Host 使用，而不是每做一个应用都重复定义工具。但如果只有一个应用、两三个固定工具，原生工具调用已经足够，引入 MCP 反而多一层进程和协议调试。先想清楚要解决的是复用和治理，还是只是赶一个协议潮流，再决定要不要引入。

## 参考文档

- [MCP Specification 2024-11-05 — Architecture](https://modelcontextprotocol.io/specification/2024-11-05/architecture)
- [MCP Specification 2024-11-05 — Server Tools](https://modelcontextprotocol.io/specification/2024-11-05/server/tools)
- [MCP Specification 2024-11-05 — Transports](https://modelcontextprotocol.io/specification/2024-11-05/basic/transports)
- [Anthropic — Introducing the Model Context Protocol](https://www.anthropic.com/news/model-context-protocol)
- [Simon Willison — Introducing the Model Context Protocol](https://simonwillison.net/2024/Nov/25/model-context-protocol/)
