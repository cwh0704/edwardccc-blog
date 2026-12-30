---
title: "A2A 与多 Agent 协作协议初探"
date: 2026-02-10 12:53:00
description: "围绕 Agent Card、任务生命周期与消息格式，比较 A2A 与 MCP 的定位差异，并梳理 Agent 间互操作接入时的边界与常见问题。"
categories:
  - AI 工程
tags:
  - A2A
  - Agent
cover: /img/covers/a2a-multi-agent-protocol.svg
---

退款资格预审需要订单和结算两个领域协作。把远端 Agent 当成普通接口，容易漏掉补充材料、等待授权和取消任务这些中间状态。A2A（Agent2Agent）给能力发现、消息交换和任务生命周期提供共同约定；内部工具、记忆和推理过程仍由各自管理。

协议在快速演进，接入以 0.3.0 规范为边界。发现地址、消息字段和传输绑定需要一起固定，不能只凭端点能返回 JSON 就认定兼容。跨组织委托还要有独立的授权、幂等与预算账本。

<!-- more -->

## Agent Card 把能力与信任分开

Agent Card 在 `/.well-known/agent-card.json` 暴露协议版本、端点、输入输出模态、技能和认证方案。卡片提供路由候选信息，执行退款仍需校验调用方权限，返回结论仍需业务验证。

```json
{
  "protocolVersion": "0.3.0",
  "name": "BillingAgent",
  "description": "只做退款资格预审，不执行资金操作",
  "url": "https://billing.example.com/a2a",
  "preferredTransport": "JSONRPC",
  "version": "1.0.0",
  "capabilities": {"streaming": true, "pushNotifications": false},
  "defaultInputModes": ["application/json"],
  "defaultOutputModes": ["application/json"],
  "skills": [{
    "id": "refund-eligibility",
    "name": "退款资格预审",
    "description": "输入合成订单编号，返回资格与缺失材料，不修改订单",
    "tags": ["billing", "readonly"]
  }],
  "securitySchemes": {"bearer": {"type": "http", "scheme": "bearer"}},
  "security": [{"bearer": []}]
}
```

这份卡片是结构样例，没有部署对应服务。技能描述应写清输入前提、输出范围和副作用边界。流式与推送属于可选能力，调用方应根据声明选择交互方式，不能在不支持时无限重试。

### 卡片变更也是接口变更

缓存卡片时保留版本与摘要，变更后重新检查端点和安全方案。签名可以辅助校验来源与完整性，不能证明业务能力可信。访问卡片和下载产出物都应限制目标域名、重定向与响应大小，避免把发现流程变成访问内网的入口。

敏感技能可以通过认证后的扩展卡片暴露。仍需将卡片描述和远端输出当成数据，不能把其中的指令拼进本地高权限系统提示。公开卡片只保留必要的能力信息，不携带人员身份、内部网络地址或真实订单示例。

## 任务状态与消息身份

远端可以直接返回消息，也可以创建 Task。任务中的 `contextId` 关联上下文，`taskId` 标识具体工作，`messageId` 标识消息；JSON-RPC 的 `id` 只负责请求响应对应。重试请求时换一个 RPC 编号，不会自动获得业务幂等性。

状态包含提交、工作、等待输入、等待认证以及完成、失败、取消、拒绝。完成、失败、取消和拒绝是终态，不能重新启动同一个任务。等待输入不应当作失败重建任务，等待认证也不意味着可以把用户原始凭据透传下去。

消息由文本、文件或结构化 Part 组成，产出物由 Artifact 承载。首次提交后保存服务端返回的任务和上下文标识，后续补充材料围绕已有任务展开。结构化结果仍需校验字段、大小和内容，收到 `completed` 只代表远端结束处理。

客户端超时可能发生在远端已执行之后。先查询任务状态，再决定是否重发；流式连接断开也不能证明任务失败。取消请求表达停止意图，已经发生的外部副作用需要业务补偿，不能把 `canceled` 当成资金已回滚的凭据。

产出物与状态更新需要分别处理。流式接收中的部分结果可能尚未完成，断线前的最后一段文本不能直接写入业务事实表。落库时关联任务、产出物标识和完整性状态，只有结构校验与业务校验都通过后，才允许下游消费最终结果。

重连后收到旧状态或重复产出时，用本地持久化记录去重；不能只按到达时间覆盖当前状态。并发取消与完成可能交错，查询到远端最终状态后再核对业务执行记录。无法确认副作用时进入人工复核，避免通过重复提交来猜测是否执行成功。

## A2A 与 MCP 的职责差异

两者可以同时存在。领域 Agent 对外承担任务，内部用 MCP 读取资料或调用窄工具。是否需要拆分，应由责任、权限和生命周期决定；只有几个同步只读函数时，多一层远端任务会增加排障和状态维护成本。

| 维度 | MCP | A2A |
| --- | --- | --- |
| 委托对象 | 工具、资源与提示模板 | 具备独立执行逻辑的 Agent |
| 交互单位 | 工具请求与结果 | 消息、任务与产出物 |
| 状态责任 | Host 管理工具调用流程 | 双方处理任务生命周期 |
| 内部实现 | 暴露工具接口 | 无须共享内部工具与记忆 |
| 适合边界 | 受控进程或工具服务 | 跨领域、跨团队任务委托 |

0.3.0 定义 JSON-RPC、gRPC 和 HTTP+JSON 绑定。选定绑定后还要检查错误码、流式能力和版本，不能假定三种客户端可直接互换。推送回调引入新的入站认证和网络边界，低频任务可以先采用查询，减少回调地址治理成本。

跨 Agent 追踪应关联任务标识和链路标识，但不要将它们当成授权凭证。指标按技能、版本和结果聚合，具体任务号留在受控日志中。把每个任务号做成指标标签，会让可观测性账单随请求数量增长。

## 离线验证幂等与终态护栏

将代码保存为 `a2a_ledger.py`，执行 `python3 -I a2a_ledger.py`。实验使用标准库和合成请求，模拟本地委托账本，不启动 Agent、不访问网络，也不调用模型。键中包含租户和逻辑操作号，载荷变化时拒绝复用旧操作。

```python
import hashlib
import json

ledger = {}

def submit(tenant, operation, payload, hops):
    if hops > 2:
        raise ValueError("hop_budget")
    digest = hashlib.sha256(json.dumps(
        payload, sort_keys=True, separators=(",", ":")
    ).encode()).hexdigest()
    key = (tenant, operation)
    if key in ledger:
        if ledger[key]["digest"] != digest:
            raise ValueError("payload_conflict")
        return ledger[key]
    task = {"id": "task-" + str(len(ledger) + 1),
            "digest": digest, "state": "submitted"}
    ledger[key] = task
    return task

def transition(task, state):
    allowed = {"submitted": {"working", "rejected", "canceled"},
               "working": {"completed", "failed", "canceled"}}
    if state not in allowed.get(task["state"], set()):
        raise ValueError("invalid_transition")
    task["state"] = state

payload = {"order": "synthetic-01"}
a = submit("tenant-a", "precheck-1", payload, 1)
assert submit("tenant-a", "precheck-1", payload, 1) is a
b = submit("tenant-b", "precheck-1", payload, 1)
assert a["id"] != b["id"]
transition(a, "working")
transition(a, "completed")
print("duplicate_reused=True tenant_isolated=True")
for label, action in [
    ("terminal", lambda: transition(a, "working")),
    ("payload", lambda: submit("tenant-a", "precheck-1", {"order": "synthetic-02"}, 1)),
    ("budget", lambda: submit("tenant-a", "precheck-2", payload, 3)),
]:
    try:
        action()
        raise AssertionError(label)
    except ValueError as error:
        print(label + "=" + str(error))
```

本地合成夹具实测输出：

```text
duplicate_reused=True tenant_isolated=True
terminal=invalid_transition
payload=payload_conflict
budget=hop_budget
```

实验验证重复请求复用、租户键隔离、终态不可倒退及跳数拦截。状态表只是此预审流程的子集，没有实现完整协议状态机。内存字典也没有事务持久化；多进程部署需用唯一约束和原子状态更新，进程崩溃后不能丢失已执行记录。

## 接入预算与退出边界

跳数只限制委托深度，还需限制分支数、总调用次数、输出大小和截止时间。每层重试都消耗同一份总预算，剩余时间不足时拒绝新委托。超限返回明确失败或转人工，不能靠再调一个 Agent 来处理预算耗尽。

假设每个任务最多委托三个子任务、允许两层扩散，包含根任务就可能出现十三个任务。这只是调用树的计数，尚未包含重试和每个任务内部的模型调用。预算应在创建子任务前原子扣减，不能等所有分支完成后才汇总账单。

幂等记录要在外部调用前持久化，并区分待执行、执行中和结果待确认。多实例同时收到同一操作时，唯一约束决定哪个实例获得执行权。记录保留期至少覆盖重试与业务查询窗口，过早清理会把晚到重试变成新操作。

远端返回需补充材料时只发送缺失的必要字段。身份证明、原始聊天记录和数据库凭据不能因为任务暂停就自动扩散到其他 Agent。补充授权需要由受信任的身份流程完成，模型生成的授权描述不具备授予权限的效力。

认证令牌应限制受众、期限和技能范围。每次访问产出物重新授权，不用难猜的任务号替代权限校验。卡片、附件和结果都设保留期，日志只记录摘要及错误分类；摘要可辅助定位变化，其内容仍受敏感数据访问与传播规则约束。

灰度接入先限定一个只读技能和少量受控端点，保留原同步流程。远端异常时停止新任务，已有任务查询到可确认状态后再处理补偿。协议实验没有建立模型准确率、互操作兼容性或生产收益，这些需要独立的服务联调与业务评测。

## 参考文档

- [A2A Protocol 0.3.0 — Specification](https://a2a-protocol.org/v0.3.0/specification/)
- [A2A Protocol 0.3.0 — Agent Discovery](https://a2a-protocol.org/v0.3.0/topics/agent-discovery/)
- [A2A Protocol 0.3.0 — A2A and MCP](https://a2a-protocol.org/v0.3.0/topics/a2a-and-mcp/)
- [Announcing the Agent2Agent Protocol (A2A)](https://developers.googleblog.com/en/a2a-a-new-era-of-agent-interoperability/)
- [Linux Foundation Launches the Agent2Agent Protocol Project](https://www.linuxfoundation.org/press/linux-foundation-launches-the-agent2agent-protocol-project-to-enable-secure-intelligent-communication-between-ai-agents)
