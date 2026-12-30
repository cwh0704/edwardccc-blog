---
title: "Agent 可观测性：轨迹、工具调用与失败分析"
date: 2026-03-10 21:37:00
description: "Agent 出错时只看到一句完成提示往往无从排查。定义轨迹数据模型，采集模型与工具调用、Token 和重试信息，建立失败分类、离线回放与回归分析方法。"
categories:
  - AI 工程
tags:
  - Agent
  - 可观测性
cover: /img/covers/agent-observability-trajectory-tool-calls.svg
---

一次 Agent 任务返回“已完成”，结果却明显不对。日志里只有一条 HTTP 200 和总耗时，看不出它中间调用了哪些工具、哪个参数填错了、是否重试过、是不是在第十二步把上一步的结论丢了。传统接口监控回答“请求成不成功”，Agent 需要回答的是一整条由模型决策和工具调用组成的轨迹在哪个环节偏了。

做 Agent 可观测性，通常先定义一条轨迹要记什么；数据模型定对了，后面的失败归因、回放和评测才有基础。

<!-- more -->

## 一条轨迹要记录什么

一次任务可以看成一个 trace，里面按顺序嵌套多类 span：Agent 执行、模型调用（LLM）、工具调用（tool）、检索（retrieval）、护栏检查（guardrail）和上下文压缩。

每条轨迹需要稳定的标识：`trace_id`、`session_id`、`task_id`，以及步骤序号和父子关系，最好沿用 W3C Trace Context 与 OpenTelemetry 的传播方式，把 `traceparent` 通过 HTTP 头传给工具服务和下游，方便和网关、业务服务串起来。

每类 span 记录不同的关键属性。模型 span 记请求模型与响应模型（别名和快照版本可能不同）、供应商、提示词模板版本、输入输出 Token 与缓存命中 Token、首 Token 延迟、总耗时、结束原因（正常停止、长度截断、工具调用、内容过滤）和重试次数；工具 span 记 Server 与版本、工具名、调用 ID、定义哈希、参数摘要、返回大小、是否截断、状态码、错误码和是否重试。整条轨迹再补上最终结果、人工接管、用户反馈、重试链和状态迁移历史。

OpenTelemetry 的 GenAI 语义约定仍在演进，属性名可能变化，业务侧适合保留自己的规范字段，再做一层到 `gen_ai.*` 的映射，避免代码被属性名绑死。

```python
from opentelemetry import trace
from opentelemetry.trace import Status, StatusCode

tracer = trace.get_tracer("agent.runtime")

def run_tool(tool_name, args, call):
    # 约定 span 名为 "{operation} {tool.name}"，子 span 方便按工具聚合
    with tracer.start_as_current_span(f"execute_tool {tool_name}") as span:
        span.set_attribute("gen_ai.operation.name", "execute_tool")
        span.set_attribute("gen_ai.tool.name", tool_name)
        span.set_attribute("gen_ai.tool.call.id", call.id)
        span.set_attribute("agent.step", call.step)
        span.set_attribute("agent.args_hash", hash_redacted_args(args))
        try:
            result = call.invoke(args)
            span.set_attribute("agent.result.bytes", len(result.raw))
            span.set_attribute("agent.result.truncated", result.truncated)
            return result
        except ToolError as err:
            span.set_attribute("error.type", err.code)
            span.set_attribute("agent.retryable", err.retryable)
            span.set_status(Status(StatusCode.ERROR, err.code))
            span.record_exception(err)
            raise
```

参数和结果不建议默认全量明文落盘，尤其是包含用户信息和业务数据的字段。可以同时存一份脱敏摘要用于日常查询，以及一份带访问控制和短保留期的加密原文用于排查；语义约定里的 `gen_ai.tool.call.arguments`、`gen_ai.tool.call.result` 这类内容字段本来就属于 opt-in。对网关内部重试，要么为每次尝试建子 span 并用 span link 关联，要么在逻辑 span 上记重试次数和最终错误，避免把重试链丢掉。

## 失败分类与根因定位

失败分类为日志查询提供统一维度，便于区分模型决策、系统执行和业务状态问题。一般把失败分成几组：模型侧包括理解或规划错误、工具选择错误、参数不符合 Schema、循环或长时间无进展；系统侧包括工具超时、下游 5xx、权限策略拒绝、结果解析失败、上下文或 Token 超限、上游限流；业务侧包括缺失必要信息、需要澄清、用户主动取消和策略性拒答。每个失败事件记录“首次错误”和“最终错误”，因为 Agent 可能连续重试两次之后才以另一种方式失败，只看最后一条会误判根因。

很多分类可以由确定性信号自动得出：JSON Schema 校验失败、HTTP 状态码、超时异常、策略引擎拒绝。涉及推理判断的部分再交给少量抽检或评审人员标注，用来校准自动分类。有了统一字段后，可以直接用 DuckDB 查一批轨迹，看看失败都集中在哪里：

```sql
SELECT failure_code,
       count(*) AS runs,
       round(avg(step_count), 1) AS avg_steps,
       round(avg(input_tokens + output_tokens), 0) AS avg_tokens
FROM read_ndjson_auto('traces/2026-03-09/*.jsonl')
WHERE outcome = 'failed'
GROUP BY 1
ORDER BY runs DESC;
```

这类查询最有用的是按维度下钻：失败率按工具版本看，能发现某次升级引入的 Schema 不兼容；按步数分布看，能在第十步左右的堆积里发现循环或上下文丢失；按模型和提示词版本对比，能确认一次调参是真提升还是只影响了某类任务；按失败阶段看，可以分清是模型决策错了，还是工具执行或解析环节错了。

## 离线回放与回归

完整记录输入、上下文与工具返回后，可按相同条件回放执行过程。把输入、上下文摘要和每个工具的返回录下来，构造一个 Mock 工具层，下次换模型、改提示词或调整工具描述时，就能在相同条件下重跑，对比工具选择、参数合法性、步数和最终状态，不必只比较输出文字是否一致。回放时务必禁用真实副作用，对写工具直接返回录制结果；对强依赖实时数据的工具，要标注数据时效性，避免拿过期快照下结论。

将脱敏后的线上失败轨迹与新编写的边界用例合并，可复用已有输入和工具快照构建回归集。回放也有局限：模型采样具有不确定性，即使温度设为零也不保证完全复现；有些失败来自工具当时的状态，离线环境只能验证决策层。因此回放适合看“行为和决策有没有退化”，不能当作唯一的正确性证明；涉及真实副作用的端到端验证仍然需要在隔离环境里单独跑。

## 采样、保留与隐私

全量保存所有成功轨迹的成本很高，尤其带大段提示词和工具结果时。实践中可以组合采样：错误、超时、高成本、人工接管和用户差评的轨迹全部保留，正常成功的轨迹按小比例采样；如果使用 OpenTelemetry Collector，可以用尾部采样根据整条 trace 的结果做决定，但要注意它需要在内存里暂存整条 trace，决策窗口和缓冲大小要压测。保留策略也分层：聚合指标长期保存，Trace 正文短期保存，敏感原文更短且加密。

指标层面除了成功率，还要盯工具错误率、重试率、平均与 P95 步数、单任务 Token 成本、人工接管率和循环检测次数；语义约定里的 `gen_ai.client.token.usage`、`gen_ai.client.operation.duration` 和 `gen_ai.execute_tool.duration` 这类指标仍处于开发阶段，实际使用时可以先用这些名字，同时保留业务维度字段。

告警可以设成“失败率相对基线上升”“某工具定义哈希变化后错误率跳变”“单任务成本超过阈值”“同一步重复调用次数异常”。

还有两点容易忽略。记录的是模型可见的输出、工具调用和结构化决策信息，不要把隐藏的内部推理当作可靠的审计依据；成本计算要考虑缓存命中折扣和推理 token 计费，否则单任务成本会算偏。隐私合规上要对用户标识做加盐哈希，明确租户隔离和日志访问权限。轨迹字段、回放用例和失败分类相互关联后，可从告警定位到具体步骤，再在隔离环境中复现和验证修复。

## 参考文档

- [AI Agent Observability — Evolving Standards and Best Practices](https://opentelemetry.io/blog/2025/ai-agent-observability/)
- [OpenTelemetry Docs — Sampling](https://opentelemetry.io/docs/concepts/sampling/)
- [OpenTelemetry Docs — Context Propagation](https://opentelemetry.io/docs/concepts/context-propagation/)
- [W3C Trace Context](https://www.w3.org/TR/trace-context/)
- [OpenTelemetry Semantic Conventions v1.37.0 — GenAI Agent Spans](https://github.com/open-telemetry/semantic-conventions/blob/v1.37.0/docs/gen-ai/gen-ai-agent-spans.md)
