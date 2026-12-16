---
title: "Agentic Engineering：从 Demo 到可交付系统"
date: 2026-01-07 12:22:00
description: "Agent 从演示到可交付，需要明确任务边界、设计受约束的工具接口、持久化状态与人工审批，并以评测和可观测性兜底。本文给出一份生产工程化清单。"
categories:
  - AI 工程
tags:
  - Agent
  - 工程化
cover: /img/covers/agentic-engineering-demo-to-production.svg
---

演示一个 Agent 时，大家看到的是它三步查完资料、给出漂亮结论；真正交付之后遇到的是另一套问题：跑到第二十几步开始重复调用同一个工具，外部接口超时后整个任务丢失，模型把写操作执行了两次，或者一次任务把整天的预算烧掉大半。Demo 验证的是能力上限，生产系统要守的是下限和可恢复性。

这两年和团队一起把几个 Agent 功能推到日常使用，我逐渐形成了一套检查清单。核心思路不复杂：把 Agent 拆成可观测、可中断、可恢复的执行系统，而不是一段不断把历史消息喂给模型的循环。

<!-- more -->

## 任务边界与执行循环

首先要写清楚任务合同：输入是什么，允许哪些副作用，什么算成功，预算多少。很多事故源于边界模糊——原本只想让 Agent 查询并给出建议，它却顺手调用了修改状态的工具。我的做法是给每个 Agent 明确标记副作用等级（只读、可变更、不可逆），只读任务在工具层就不暴露写接口。

自由形式的 ReAct 循环适合探索，但上线需要硬约束：最大步数、Token 预算、总超时、单步超时，以及明确的停止条件。把这些约束放在执行器里，而不是指望模型自觉：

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
    status: str = "running"  # running | waiting_approval | done | failed
    checkpoint: dict = field(default_factory=dict)

def before_step(state: RunState, estimate_tokens: int) -> None:
    if state.step >= 20:
        raise RuntimeError("超过最大步数，转人工处理")
    if state.spent_tokens + estimate_tokens > state.budget_tokens:
        raise RuntimeError("Token 预算不足")
    if time.monotonic() - state.started_at > 120:
        raise RuntimeError("任务总超时")
```

每完成一步就把状态和中间结果持久化，进程重启后从最近的检查点继续，而不是从第一轮重新开始。长任务需要暂停等待审批时，状态应能落到数据库并释放执行资源，收到审批回调后再恢复；同时要支持取消，取消信号要能传到正在等待的模型请求和工具调用。

## 工具设计：给模型写接口，而不是写说明文档

Agent 能不能稳定工作，大半取决于工具接口。我的原则是：一个工具只做一件事，名字直接表达动作，参数用 JSON Schema 严格约束，返回值尽量小且稳定。不要给模型一个万能 `query_data` 或 `exec_command`，能拆成 `get_order_status`、`list_pending_refunds` 这类具体工具就拆开；返回列表要分页，超长文本截断并给出后续获取方式。

错误也必须结构化。模型看到一坨异常堆栈时通常不知道怎么修，返回 `code`、`message`、`retryable` 和 `hint` 才能让它正确决策。写操作需要幂等键，并且增加确认环节：

```python
from typing import Literal
from pydantic import BaseModel, Field

class RefundRequest(BaseModel):
    order_id: str = Field(pattern=r"^ORD-[0-9A-Z]{8}$")
    reason: Literal["damaged", "not_received", "other"]
    idempotency_key: str = Field(min_length=16)
    confirm: bool = False

def refund_order(args: RefundRequest, ctx) -> dict:
    if not args.confirm:
        return {"ok": False, "error": {
            "code": "NEED_CONFIRM", "retryable": False,
            "message": "请先向用户展示退款金额与订单号，确认后以 confirm=true 重试"}}
    if not ctx.permissions.can("refund"):
        return {"ok": False, "error": {"code": "FORBIDDEN", "retryable": False}}
    # 下游按 idempotency_key 去重，重试不会重复退款
    return ctx.billing.refund(args.order_id, args.reason, args.idempotency_key)
```

还有一个容易被忽略的细节：模型或工具层重试时可能把有副作用的调用再执行一遍。模型重试、框架重试、HTTP 客户端重试会叠加，所以幂等键必须从任务层一路透传到下游，并且读工具和写工具在审批策略上分开管理。

## 状态、记忆与人在回路

不要只把聊天记录当状态。聊天记录会越来越长，关键约束被后续的工具输出淹没；更可靠的是维护一份结构化任务状态：目标、约束、已确认事实及来源、已完成步骤、待决问题和下一步计划。每次进入模型前，用这份状态加上最近几轮对话和按需检索到的资料来组装上下文，而不是把全部历史原样塞进去。

记忆要分层：任务内状态在任务结束后归档，会话级记忆用于同一用户的连续对话，长期记忆需要明确的写入规则和用户可见的删除入口。特别要注意权限边界，长期记忆不能把 A 租户的信息带进 B 租户的会话里。

人在回路不是失败后的补丁，而是流程的一部分。对不可逆操作、金额超过阈值、跨系统写入等动作，在执行前展示参数预览和影响范围，等待人工批准；审批记录和最终执行结果一并留痕。对于耗时较长的任务，用异步通知替代让用户干等同步接口。

## 评测、可观测与交付清单

上线前的评测不能只看“问几个问题答得怎么样”。离线集要覆盖正常路径、工具报错、参数缺失、权限不足、需要澄清和需要拒答等场景，指标包括任务成功率、工具选择正确率、参数合法率、平均步数、单任务成本。对稳定性有要求的场景，可以同一任务跑多次看一致性，而不是只跑一次通过。

线上要能回答四个问题：每个任务花了多少 Token 和多少钱，每一步调用了什么工具、参数和结果是什么，失败发生在哪一类原因，人工接管率是多少。这些依赖完整的轨迹采集与失败分类，我会单独展开讲。发布层面，模型版本、提示词版本和工具 Schema 都应当可追踪，支持灰度与快速回滚。

交付前我至少会确认这几件事：

- 任务边界、失败兜底和人工接管入口已经写进设计文档；
- 每一步有超时，整体有步数、Token 和时间预算；
- 写操作有幂等键、确认或审批，读操作有数据权限；
- 工具返回体积受控，错误返回结构化；
- 状态可持久化、可恢复、可取消；
- 评测集进入 CI，线上有轨迹与成本监控。

最常见的坑是把演示脚本直接搬进生产：没有步数上限，工具返回整页 HTML，失败时静默重试直到重复下单，出了问题只有一行“执行完成”的日志。Agentic Engineering 并不神秘，它要求的是把分布式系统里那些关于边界、重试、状态和权限的基本功，认真应用到概率性的模型组件上。
