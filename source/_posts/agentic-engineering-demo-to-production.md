---
title: "Agentic Engineering：从 Demo 到可交付系统"
date: 2026-01-07 12:22:00
description: "Agent 从演示走向交付，需要明确任务边界、约束工具接口、持久化状态与人工审批，并用评测和可观测性兜底，这里梳理一份生产工程化清单。"
categories:
  - AI 工程
tags:
  - Agent
  - 工程化
cover: /img/covers/agentic-engineering-demo-to-production.svg
---

演示一个 Agent 时，看到的是它三步查完资料、给出漂亮结论；交付之后遇到的往往是另一套问题：跑到第二十几步开始重复调用同一个工具，外部接口超时后整个任务丢失，模型把写操作执行了两次，或者一次任务把当天的预算烧掉大半。Demo 验证的是能力上限，生产系统要守的是下限和可恢复性。

把 Agent 拆成可观测、可中断、可恢复的执行系统，比维护一段不断把历史消息喂给模型的循环要稳得多。下面按交付顺序梳理一套检查清单。

<!-- more -->

## 任务边界与执行循环

先写清楚任务合同：输入是什么，允许哪些副作用，什么算成功，预算多少。很多事故来自边界模糊：原本只想让 Agent 查询并给出建议，它却顺手调用了修改状态的工具。给每个 Agent 明确标记副作用等级（只读、可变更、不可逆），只读任务在工具层就不暴露写接口，比在提示词里反复叮嘱可靠。

自由形式的 ReAct 循环适合探索，上线需要硬约束：最大步数、Token 预算、总超时、单步超时，以及明确的停止条件。这些约束放在执行器里，不能指望模型自觉：

```python
import time
from dataclasses import dataclass, field

@dataclass
class RunState:
    task_id: str
    step: int = 0
    budget_tokens: int = 60_000
    spent_tokens: int = 0
    started_at: float = field(default_factory=time.monotonic)
    status: str = "running"  # running | waiting_approval | done | failed | canceled
    checkpoint: dict = field(default_factory=dict)

def before_step(state: RunState, estimate_tokens: int) -> None:
    if state.step >= 20:
        raise RuntimeError("超过最大步数，转人工处理")
    if state.spent_tokens + estimate_tokens > state.budget_tokens:
        raise RuntimeError("Token 预算不足")
    if time.monotonic() - state.started_at > 120:
        raise RuntimeError("任务总超时")
```

每完成一步就把状态和中间结果持久化，进程重启后从最近的检查点继续，避免第一轮重跑。这里有个容易忽略的崩溃窗口：工具已经产生副作用，进程在写检查点之前挂掉，恢复后模型会认为这步没做过而再次调用。可靠的做法是在执行写工具之前，先把“意图”和幂等键写入持久化日志，恢复时先核对下游状态或带着同一个幂等键重放。长任务暂停等待审批时，状态应落到数据库并释放工作进程，收到审批回调后再恢复；取消信号也要能传到正在等待的模型请求和工具调用，而不仅仅是把状态标成 canceled。

## 工具设计：给模型写接口

Agent 能不能稳定工作，大半取决于工具接口。一个工具只做一件事，名字直接表达动作，参数用 JSON Schema 严格约束（枚举、正则、`additionalProperties: false`），返回值尽量小且稳定。不要给模型一个万能 `query_data` 或 `exec_command`，能拆成 `get_order_status`、`list_pending_refunds` 这类具体工具就拆开；返回列表要分页并给出游标，超长文本截断后说明如何获取剩余内容。

错误必须结构化。模型看到一大段异常堆栈时通常不知道怎么修，返回 `code`、`message`、`retryable` 和 `hint` 才能让它正确决策。写操作需要幂等键，审批令牌必须由宿主层在用户确认后签发并绑定具体参数，不能信任模型自己编一个 `approval_token`：

```python
from typing import Literal
from pydantic import BaseModel, Field

class RefundRequest(BaseModel):
    order_id: str = Field(pattern=r"^ORD-[0-9A-Z]{8}$")
    reason: Literal["damaged", "not_received", "other"]
    idempotency_key: str = Field(min_length=16)
    approval_token: str | None = None

def refund_order(args: RefundRequest, ctx) -> dict:
    # approval_token 只能来自宿主审批流程，并绑定到本次订单与参数摘要
    if not ctx.approvals.verify(args.approval_token, action="refund",
                                resource=args.order_id, max_age_s=300):
        return {"ok": False, "error": {
            "code": "NEED_APPROVAL", "retryable": False,
            "message": "请展示退款金额与订单号，待用户确认后重试"}}
    if not ctx.permissions.can("refund", scope=args.order_id):
        return {"ok": False, "error": {"code": "FORBIDDEN", "retryable": False}}
    # 下游按 idempotency_key 去重，重试不会重复退款
    return ctx.billing.refund(args.order_id, args.reason, args.idempotency_key)
```

模型重试、框架重试和 HTTP 客户端重试会叠加，幂等键必须从任务层一路透传到下游，读工具和写工具在审批策略上也要分开管理。工具描述和参数 Schema 同样属于模型输入，若工具由外部提供，描述本身也可能夹带注入，需要在接入时做版本锁定和审核。

## 状态、记忆与人在回路

不要把聊天记录直接当状态。聊天记录越来越长，关键约束容易被后续工具输出淹没；更可靠的是维护一份结构化任务状态：目标、约束、已确认事实及来源、已完成步骤、待决问题和下一步计划。每次进入模型前，用这份状态加上最近几轮对话和按需检索到的资料组装上下文，不要把全部历史原样塞进去。

记忆要分层：任务内状态在任务结束后归档，会话级记忆用于同一用户的连续对话，长期记忆需要明确的写入规则和用户可见的删除入口。长期记忆还要注意权限边界，不能把 A 租户的信息带进 B 租户的会话；从记忆里读出的内容同样要带来源和时间，避免陈旧事实或旧提示注入反复生效。

人在回路应该作为流程的一部分，而不是失败后的补丁。对不可逆操作、金额超过阈值、跨系统写入等动作，在执行前展示参数预览和影响范围，等待人工批准；审批记录和最终执行结果一并留痕。耗时较长的任务用异步通知替代让用户干等同步接口，审批过期后要重新确认，不能沿用旧令牌。

## 评测、可观测与交付清单

上线前的评测不能只看“问几个问题答得怎么样”。离线集要覆盖正常路径、工具报错、参数缺失、权限不足、需要澄清、需要拒答和提示注入等场景，除了看最终回答，还要对工具调用序列、参数合法性和任务终态做程序化断言。指标包括任务成功率、工具选择正确率、参数合法率、平均步数、单任务成本；对稳定性有要求的场景，同一任务跑多次看通过率和一致性，而不是只跑一次通过。

线上要能回答四个问题：每个任务花了多少 Token 和多少钱，每一步调用了什么工具、参数和结果是什么，失败发生在哪一类原因，人工接管率是多少。这些依赖完整的轨迹采集与失败分类。发布层面，模型版本、提示词版本和工具 Schema 都应可追踪，支持灰度与快速回滚。

交付前至少确认这几件事：

- 任务边界、失败兜底和人工接管入口已经写进设计文档；
- 每一步有超时，整体有步数、Token 和时间预算；
- 写操作有幂等键、审批令牌，读操作有数据权限；
- 工具返回体积受控，错误返回结构化，外部工具描述经过审核；
- 状态可持久化、可恢复、可取消，崩溃恢复不会重复执行副作用；
- 评测集进入 CI，线上有轨迹、成本监控和降级告警。

最常见的坑是把演示脚本直接搬进生产：没有步数上限，工具返回整页 HTML，失败时静默重试直到重复下单，出了问题只有一行“执行完成”的日志。Agentic Engineering 的要求并不玄乎，本质上是把分布式系统里关于边界、重试、状态和权限的基本功，认真落到概率性的模型组件上。

## 参考文档

- [Building Effective AI Agents](https://www.anthropic.com/research/building-effective-agents)
- [Writing Effective Tools for AI Agents](https://www.anthropic.com/research/writing-tools-for-agents)
- [OpenAI Agents SDK — Running Agents](https://openai.github.io/openai-agents-python/running_agents/)
- [OpenAI Agents SDK — Guardrails](https://openai.github.io/openai-agents-python/guardrails/)
- [LangGraph Docs — Interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts)
