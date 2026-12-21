---
title: "Agent 架构：ReAct、Plan-and-Execute 与 Multi-Agent"
date: 2025-02-20 22:11:00
description: "比较反应式循环、先计划后执行、反思修订与多智能体协作四种模式，结合预算控制和失败恢复代码，讨论状态管理、工具幂等、人工确认与评测等工程边界。"
categories:
  - AI 工程
tags:
  - Agent
  - 架构
cover: /img/covers/agent-architecture-react-plan-multi.svg
---

最直接的 Agent 实现就是一个循环：调用模型，解析 `tool_calls`，执行工具，把结果塞回消息列表，再调模型，直到模型不再选工具。演示时效果不错，接进真实工具后问题接踵而来：模型反复用同样的参数查同一个接口，外部服务超时后它立刻重试十几次，上下文每走一步都在膨胀，几步之后就撞上窗口上限，账单和延迟一起失控。这些问题的根源大多在循环、状态、预算和失败恢复的组织方式上，和模型是否聪明关系不大。

<!-- more -->

## 四种常见模式的取舍

ReAct 是最直观的一种：模型交替进行推理和动作，每一步根据历史观察决定调用工具还是给出最终答案。它的优点是适应性强、实现简单、能处理未知环境；缺点是只看眼前，没有全局计划，长任务容易绕圈，而且每一步都把之前的消息和工具输出带进上下文，成本和延迟随步数上升。它适合五到八步以内、工具定义清晰、结果可验证的任务。

Plan-and-Execute 把过程拆成计划和执行两个角色。规划器先根据目标生成步骤列表，执行器逐条完成，如果某一步失败或结果偏离预期，再触发重新规划。相比 ReAct，它对长流程更稳定，计划对人可见，执行步骤甚至可以用更便宜的模型。代价是计划生成时看不到工具的真实返回，初始计划可能不切实际，而且重规划本身也要花模型调用。对步骤相对确定的任务，比如“先查指标、再查明细、最后生成报告”，这种模式往往比让模型自由发挥更可控。

Reflection 是另一个维度：生成初稿后让模型批判并修订，或者把失败经验总结成提示留给下一次尝试，常见的 Reflexion、Self-Refine 思路都属于这一类。它在有外部校验信号时效果很好，比如代码有测试、SQL 能执行、报告有清单可核对；但如果只是让模型自己批评自己，没有事实反馈，容易越改越自信地坚持错误。比较稳妥的做法是只在存在验证器时启用，并且最多迭代一到两轮，保留得分最高的那一版，别拿最后一版覆盖它。

Multi-Agent 则是把职责拆给多个 Agent，例如主管分派、研究员查资料、分析师处理数据、写作者成稿，或者并行处理互不依赖的子任务。它的收益来自上下文隔离、权限分离和并行，适合子任务确实独立、需要不同工具集或不同审批边界的场景。它的代价经常被低估：交接时信息丢失、两个 Agent 互相客套陷入循环、token 消耗成倍增长、出了问题很难追踪是哪一次交接导致的。LangGraph、AutoGen、CrewAI 等框架各有抽象，OpenAI 也在 2024 年放出过实验性的 Swarm，但框架本身不解决这些结构性问题。

| 模式 | 控制流 | 适合 | 主要风险 |
| --- | --- | --- | --- |
| ReAct | 模型每步决策 | 短任务、探索性强 | 绕圈、上下文膨胀 |
| Plan-and-Execute | 先计划再执行 | 中长流程、步骤较明确 | 计划过时、重规划开销 |
| Reflection | 生成后校验修订 | 有测试或规则的生成任务 | 无反馈时自我强化错误 |
| Multi-Agent | 分工与交接 | 独立子任务、权限隔离 | 成本翻倍、交接失真 |

## 显式状态、预算与失败恢复

不管选哪种模式，都应该把状态从消息列表里抽出来单独管理：目标、计划步骤及状态、每步产物、已用步数、token、耗时、审批状态。每完成一步就持久化一次，崩溃后能从检查点恢复，也能在出问题时回放轨迹。一个简化的状态大概长这样：

```json
{
  "run_id": "run_20250220_001",
  "goal": "生成上周订单异常报告",
  "status": "awaiting_approval",
  "plan": [
    {"id": "s1", "tool": "query_daily_metrics", "status": "done"},
    {"id": "s2", "tool": "query_refund_reasons", "status": "running"},
    {"id": "s3", "tool": "write_report", "status": "pending",
     "requires_approval": true}
  ],
  "budget": {"steps_used": 4, "tokens_used": 12400, "max_tokens": 30000},
  "artifacts": {"s1": "artifact://run_20250220_001/daily_metrics.json"}
}
```

预算必须由代码强制，写在提示词里请求模型节省起不到约束作用。最少要限制最大步数、总 token、总耗时和重试次数；超过阈值时终止并给出明确原因，必要时转人工，别让循环继续跑。工具调用还要记录指纹，发现模型用相同参数重复调用时直接拦截，把“相同调用已经执行过”和上次结果一起作为观察返回，逼它换策略或给结论。一个带预算和重复检测的最小 ReAct 循环，用原生工具调用替代解析自由文本：

```python
import hashlib, json, time

def run_agent(client, messages, tools, execute_tool,
              max_steps=8, max_tokens=30_000, deadline_s=60):
    used_tokens = 0
    started = time.time()
    seen_calls = set()
    for _ in range(max_steps):
        if time.time() - started > deadline_s:
            raise RuntimeError("agent deadline exceeded")
        if used_tokens > max_tokens:
            raise RuntimeError("token budget exceeded")
        resp = client.chat.completions.create(
            model="chat-default", messages=messages, tools=tools, temperature=0)
        used_tokens += resp.usage.total_tokens
        if used_tokens > max_tokens:
            raise RuntimeError("token budget exceeded")
        msg = resp.choices[0].message
        messages.append(msg.model_dump(exclude_none=True))
        if not msg.tool_calls:
            return msg.content
        for call in msg.tool_calls:
            key = hashlib.sha256(
                f"{call.function.name}:{call.function.arguments}".encode()
            ).hexdigest()
            if key in seen_calls:
                messages.append({"role": "tool", "tool_call_id": call.id,
                    "content": "相同调用已执行过，请更换参数或直接回答"})
                continue
            seen_calls.add(key)
            try:
                args = json.loads(call.function.arguments)  # 还需按 schema 校验
                result = execute_tool(call.function.name, args)
                content = json.dumps(result, ensure_ascii=False)[:4000]
            except Exception as exc:
                content = f"工具执行失败: {exc}"
            messages.append({"role": "tool", "tool_call_id": call.id,
                             "content": content})
    raise RuntimeError("step budget exceeded")
```

工具失败的分类也要写清楚。超时、限流这类瞬时错误可以有限次退避重试；参数格式错误返回给模型修正一次；权限不足、资源不存在这类确定性错误不要重试，否则模型很容易陷入“再试一次”的循环。有副作用的工具必须做幂等，比如创建工单、发送消息，用 `run_id + step_id` 作为幂等键，或者要求人工确认后再执行。并行工具调用能省时间，但只对互不依赖的读操作开放，写操作要串行。

## 上下文膨胀与多 Agent 交接

工具返回很容易把上下文撑爆，网页、日志和查询结果动辄几千上万 token。比较稳妥的方式是把大产物写到外部存储，上下文里只放摘要和引用标识，模型需要细节时再按需读取；早期步骤的观察可以压缩成结构化结论，保留最近几步原文。这样既不丢信息，也避免每轮把全部历史重算一遍。

如果要用多 Agent，先规定交接契约：交接输出必须是结构化对象，包含子任务目标、已完成事项、关键证据引用和未决问题；直接把整段对话原样转发过去不行。每个 Agent 有独立的工具权限，比如调研 Agent 只能读，执行 Agent 才能写且需要审批；共享状态放在外部存储，不靠某个 Agent 的记忆。还要设置全局的交接次数和预算上限，并在链路追踪里给每个 span 标上 Agent 标识，否则一次失控的委派能烧掉相当于单 Agent 几十倍的 token。

## 评测指标与选型顺序

Agent 的评测不能只看最终答案对不对。任务成功率、工具选择是否正确、平均步数、无效调用比例、单任务成本、人工介入率和恢复成功率都应该进入报表。工具可以 mock，构造一批固定场景回放，覆盖工具超时、返回空结果、参数非法、上游格式变化等情况，改提示词或换模型时跑回归。真实流量里随机抽检失败轨迹，比只看平均成功率更有用。

选型上更稳妥的顺序是：先做单 Agent 的 ReAct 循环，把工具定义、状态、预算、幂等和审计做扎实；任务长度确实超出短循环能力时，再引入显式的计划步骤和重规划；有验证器时才加 Reflection；只有权限、上下文或并行需求明确时才拆多 Agent。框架能帮忙管理图和检查点，但不会替你设计工具边界和失败恢复。Agent 稳不稳定，大部分取决于这些朴素的工程约束，和用了几种模式关系不大。

## 参考文档

- [ReAct: Synergizing Reasoning and Acting in Language Models](https://arxiv.org/abs/2210.03629)
- [Reflexion: Language Agents with Verbal Reinforcement Learning](https://arxiv.org/abs/2303.11366)
- [Anthropic — Building effective agents](https://www.anthropic.com/research/building-effective-agents)
- [LangChain Docs — Multi-agent](https://docs.langchain.com/oss/python/langchain/multi-agent)
- [LangChain Blog — Plan-and-Execute Agents](https://www.langchain.com/blog/plan-and-execute-agents)
