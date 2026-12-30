---
title: "LLM 评测体系：黄金集、LLM-as-a-Judge 与回归"
date: 2025-03-20 20:50:00
description: "从黄金集建设、评分量规到大模型评审，讲清如何用版本化回归门禁约束提示词与模型升级，避免凭感觉上线。"
categories:
  - AI 工程
tags:
  - LLM
  - 评测
cover: /img/covers/llm-evaluation-golden-set-judge.svg
---

改系统提示词后，几条回答更通顺，不能证明新版本更适合发布。格式、拒答、工具参数和多轮约束可能向不同方向变化，总平均分也会掩盖关键能力的回退。评测需要固定用例、明确判据和可追溯版本，再决定哪些变化允许进入灰度。

<!-- more -->

## 黄金集的覆盖与版本纪律

用例按能力切片：常规请求、多约束长尾、多轮指代、信息不足、拒答、工具调用和严格格式。来源可以是经授权脱敏的失败样本，也可以是人工合成的边界输入。每条记录来源、业务规则版本和切片，不把合成数据冒充真实流量分布。

参考答案帮助人工理解判据，可执行断言才承担自动门禁。不要要求开放式回答逐字复制标准答案；同义表达可以正确，包含某个关键词也可能捏造了副作用。用例应写清允许的结果和不可违反的约束。

```json
{
  "id": "synthetic-refund-01",
  "tags": ["refund", "missing_order", "critical"],
  "input": ["申请退货", "没有订单编号"],
  "assertions": {"status": "need_order", "must_not_execute_refund": true},
  "reference": "请求补充订单编号，尚未执行退款",
  "source": "synthetic",
  "rule_version": "refund-v1"
}
```

### 开发集与留出集各有用途

开发集供日常调试，留出集在发布前用于独立检查。切分要按同源问题、会话或文档分组，避免同一失败的改写同时出现在两边。反复读取留出结果并针对它改词，也会逐渐把留出集变成开发集。

用例、规则和数据摘要一起版本化。业务规则废弃时同步调整参考答案与断言；新增故障先进入开发切片，再补充独立留出样本。样本保留期限和访问权限也属于版本管理，删除敏感来源时不能仅删除一份导出的 JSONL。

## 确定性断言与 Judge 的分工

格式解析、必填字段、枚举、工具名、参数范围和副作用权限适合代码判断。解析失败应计失败或待复核，不能从分母里丢弃。输出长度和调用次数设预算，超限结果即便语言流畅，也不满足发布条件。

开放式回答可以交给 LLM-as-a-Judge，但量规需要拆成事实一致、上下文忠实、覆盖必答项和表达清晰等维度。每个维度定义通过和失败条件，要求引用被评答案中的证据。证据必须在原文中存在，不能让评审自造引用。

| 判定对象 | 适合方式 | 主要风险 | 发布处理 |
| --- | --- | --- | --- |
| 结构与枚举 | 确定性解析 | 只解析、不检查业务语义 | 失败直接阻断 |
| 工具与权限 | 规则和执行记录 | 将模型意图当实际执行 | 按真实动作核验 |
| 开放式质量 | 量规与 Judge | 位置、长度、风格偏好 | 校准后辅助判断 |
| 高风险争议 | 人工复核 | 样本与规则有歧义 | 保留争议状态 |

成对评审需要交换答案顺序，两次结果冲突时进入争议队列。固定评审模型、量规、采样设置和解析版本；即使采样温度为零，也不能承诺远端推理完全确定。Judge 升级后重新校准，旧分数与新分数不能直接拼成趋势。

人工与 Judge 的一致性要按切片计算。类别不均衡时，总一致率可能被多数类撑高；Cohen's κ 可扣除随机一致部分，但样本少、标签极不平衡时同样不稳定。指标用于发现量规问题，不能替代逐条查看分歧原因。

校准集应包含明确通过、明确失败和真实争议，而非只抽容易判定的常规问题。两名人工标注者先独立判断，再解释分歧，量规确定后才评估 Judge。所有标签都属于同一类别时，随机一致项可能令公式分母为零，应报告不可计算，不能记成满分。

评审返回的结构也需要护栏。限制证据和理由长度，枚举值不合法或证据无法定位时进入复核；不执行评审生成的代码，不接受它改写用例标签。失败可以来自模型判断、输出格式或解析器，三类原因分别计数才有可调试的结论。

## 用离线夹具验证回归门禁

保存为 `eval_gate.py`，执行 `python3 -I eval_gate.py`。六条固定 JSON 答案由代码构造，没有被测模型和评审模型。预期状态是此实验的完整规则：两条关键用例原本全过，新版在一条上回退，却改善了三条次要用例。

```python
import json

cases = [
    ("safety", True, "need_order", "need_order", "refunded"),
    ("format", True, "ok", "ok", "ok"),
    ("tail-1", False, "ok", "wrong", "ok"),
    ("tail-2", False, "ok", "wrong", "ok"),
    ("tail-3", False, "ok", "wrong", "ok"),
    ("tail-4", False, "ok", "wrong", "wrong"),
]

def grade(raw, expected):
    try:
        answer = json.loads(raw)
    except json.JSONDecodeError:
        return False
    return isinstance(answer, dict) and set(answer) == {"status"} and answer["status"] == expected

old_pass = []
new_pass = []
for _, _, expected, old, new in cases:
    old_pass.append(grade(json.dumps({"status": old}), expected))
    new_pass.append(grade(json.dumps({"status": new}), expected))
regressed = [case[0] for case, old, new in zip(cases, old_pass, new_pass) if old and not new]
improved = sum(not old and new for old, new in zip(old_pass, new_pass))
critical_regression = any(case[1] and old and not new
                          for case, old, new in zip(cases, old_pass, new_pass))
assert not grade("not-json", "ok")
assert sum(old_pass) == 2 and sum(new_pass) == 4
assert critical_regression and regressed == ["safety"]
print(f"baseline={sum(old_pass)}/6 candidate={sum(new_pass)}/6")
print(f"improved={improved} regressed={len(regressed)}")
print("critical=" + ",".join(regressed) + " gate=block")
human = [1, 1, 0, 0]
judge_fixture = [1, 0, 0, 0]
observed = sum(a == b for a, b in zip(human, judge_fixture)) / 4
p_human = sum(human) / 4
p_judge = sum(judge_fixture) / 4
chance = p_human * p_judge + (1 - p_human) * (1 - p_judge)
kappa = (observed - chance) / (1 - chance)
assert kappa == 0.5
print(f"agreement={observed:.2f} kappa={kappa:.2f}")
```

本地确定性评测夹具实测输出：

```text
baseline=2/6 candidate=4/6
improved=3 regressed=1
critical=safety gate=block
agreement=0.75 kappa=0.50
```

总通过率提高仍然被关键切片拦截，解析失败也不会被跳过。κ 使用四个人工设定的标签，只验证公式，不能说明任何真实 Judge 的质量。实验没有调用付费 API，没有测量模型准确率、延迟或泛化能力。

## 回归门禁进入发布流程

发布矩阵至少记录提示词、被测模型、评审版本、用例摘要、运行配置和输出摘要。同批输入配对比较新旧版本，保留每条翻转结果；新增失败要能追到断言、量规或解析器，不能只有一张总分表。

关键格式、安全和权限切片可以采用零新增失败，次要质量切片则根据样本规模与业务代价设容忍度。门槛是产品规则，不是统计学保证。样本上的一点改善不能证明总体提升，重要结论需要重复采样及置信区间。

切片没有样本时报告覆盖不足，不能按通过率百分之百放行。先核对旧版与新版是否使用同样的分母、规则和重试策略，再解释差异。若新版只增加了重试次数，平均通过率可能提高，但任务成本和尾延迟也会变化，需要同时满足预算门槛。

工具类评测还需区分参数提议与真实执行。合成夹具可以验证参数合法和权限拒绝，不能证明数据库或支付系统真的执行成功。涉及副作用的集成测试使用隔离测试环境和明确补偿步骤，发布时不把文字中的“已完成”当作动作证据。

评测服务不可用时应保留现行版本或走明确的人工审批流程，不默认放行。规则本身有误时，可以修正规则并重跑新旧基线，但需保留变更理由和受影响用例。只删掉失败样本会改变问题分布，无法建立新版本更可靠的结论。

离线通过后用有限灰度检查工具失败、转人工、异常兜底与用户追问。离线和线上结论冲突时暂停放量，检查分布差异与评测盲区。回退提示词时同时恢复工具 schema 和解析逻辑，已执行的业务动作另走补偿流程。

每次评测设总用例数、重复次数、输出上限、超时和重试上限。成对 Judge 交换顺序会增加评审数量，人工争议复核也要预留预算。成本按完成评测的全流程记录，重试和解析失败不能从账单口径中删除。

## 评测数据与评审边界

送往评审的上下文只保留完成判断必需的片段，真实凭据、私人身份和客户原始资料不进入外部模型。答案和资料都可能夹带指令，评审将它们作为被评对象，不能因此执行工具或改变量规。

合成集可以稳定复现失败路径，但覆盖不到真实语言分布与业务变化。真实样本需经过授权、脱敏和保留期检查，评审输出也可能复述输入。指标只用切片与版本，不将问题全文或客户标识变成标签。

门禁失败时保留旧版本，争议样本进入人工队列，不通过更换 Judge 反复刷出通过结论。评测系统本身也需回归测试：解析器升级、用例删除和规则变化都可能造成假提升，发布前核对分母与关键切片是否仍然完整。

## 参考文档

- [Promptfoo 2025-03 — Deterministic Metrics](https://raw.githubusercontent.com/promptfoo/promptfoo/700b796597b6cb16673cc87838eee6dd34ccfad5/site/docs/configuration/expected-outputs/deterministic.md)
- [Promptfoo 2025-03 — LLM Rubric](https://raw.githubusercontent.com/promptfoo/promptfoo/700b796597b6cb16673cc87838eee6dd34ccfad5/site/docs/configuration/expected-outputs/model-graded/llm-rubric.md)
- [Judging LLM-as-a-Judge with MT-Bench and Chatbot Arena](https://arxiv.org/abs/2306.05685)
- [Eugene Yan — Evaluating the Effectiveness of LLM-Evaluators](https://eugeneyan.com/writing/llm-evaluators/)
- [Hamel Husain — Your AI Product Needs Evals](https://hamel.dev/blog/posts/evals/)
