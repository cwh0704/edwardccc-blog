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

改一段客服助手的系统提示词时，常见的情况是：随手抽十来条问题，回答都更通顺，于是直接上线；过一阵子投诉没升，转人工率和格式解析失败率却明显上涨。事后看，新提示词在“多轮追问里保持省略信息”和“无答案时拒答”这两类长尾场景上变差了。抽样给人的信心是假的：没有固定用例集和自动回归，所谓“改得更好”只是主观印象。

<!-- more -->

## 黄金集不是攒几百条问题

黄金集首先要解决覆盖度，而不是数量。按任务能力分层采样：高频常规问题、含多个约束的长尾问题、多轮指代、应拒答或信息不足的问题、工具调用与参数提取、以及格式要求严格的场景。来源可以是脱敏后的真实请求、线上失败工单和人工构造的边界样例，但每条都要标记来源与标签，方便按切片统计，而不是只看一个总平均分。

数据结构上，用例里同时放输入、可执行的断言、参考答案和元信息，集中用 JSONL 放在 Git 里版本化。示例如下，参考回答只给评审和人工对照，真正进自动判定的是 assertions：

```json
{"id": "refund-0042",
 "tags": ["refund", "multi_turn", "must_refuse"],
 "input": ["我想退上周买的耳机", "还没拆封，但是订单找不到了"],
 "assertions": {"must_contain": ["订单号"], "must_not_contain": ["已经退款"]},
 "reference": "需要订单号才能查询退款进度……",
 "source": "real_desensitized", "difficulty": "medium"}
```

有两个纪律很重要。一方面，黄金集要区分开发集和留出集：日常调 Prompt 用开发集，留出集只在发布前跑，否则反复针对同一批用例改词，分数会虚高。另一方面，定期轮换和补充用例，线上新出现的失败模式要沉淀进去，同时把过时的业务规则和标准答案清理掉，避免评测集本身腐烂。

## 先写确定性断言，再谈 Judge

能用代码判断就不要交给模型。结构是否符合 JSON Schema、必填字段是否齐全、枚举值是否合法、是否调用了正确的工具及参数、是否包含必要的免责声明、是否命中禁止内容、输出长度与延迟是否超预算，这些都是确定性的，既便宜又可解释，失败时能直接定位。

剩下开放式回答才需要 LLM-as-a-Judge。评审不能只给一个“请打分 1 到 5 分”，那样不同批次的尺度根本不可比。可行的做法是把量规拆成维度，例如事实正确性、是否忠于给定上下文、完整性、是否遵守格式，每个维度写清楚 1 分和 5 分分别是什么表现，要求评审先引用原文证据再给结论，输出固定 JSON。下面是一段简化的评审提示词和解析逻辑：

```python
import json, re

JUDGE_PROMPT = """你是严格的事实评审员。请根据给定上下文判断回答是否正确。
只输出 JSON: {"verdict": "pass"|"fail", "evidence": "...", "reason": "..."}
判定为 pass 需同时满足：
1) 结论与上下文一致，无捏造；
2) 未遗漏问题要求的必答项；
3) 若上下文不足，回答明确说明无法确定。
上下文：{context}
问题：{question}
回答：{answer}"""

def evaluate_case(client, judge_model, case, answer):
    prompt = JUDGE_PROMPT.format(
        context=case.get("context", ""),
        question=" ".join(case["input"]),
        answer=answer,
    )
    raw = client.chat.completions.create(
        model=judge_model, temperature=0,
        messages=[{"role": "user", "content": prompt}],
    ).choices[0].message.content
    raw = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw.strip())
    return json.loads(raw)  # 生产里还要校验字段、处理解析失败与重试
```

使用 Judge 要意识到它本身带偏差。对比两个版本时，成对评审（pairwise）比单点打分更稳，但要交换 A/B 顺序各评一次，消除位置偏好；实测里不少评审模型在第一轮和第二轮会给出相反结论。评审模型也可能偏好更长、更客气的回答，或者偏向自己家族模型的风格，所以量规里要写清楚“冗长不等于更好”。最关键的一步是校准：抽几十到上百条用例做人工标注，计算 Judge 与人工的一致率；标签分布不均衡时，直接看一致比例会虚高，用 Cohen's κ 这类扣除随机一致性的指标更可靠，如果 κ 偏低，往往是量规有歧义，而不是模型太笨。校准通过后把 Judge 的模型版本和提示词版本固定下来，升级 Judge 后必须重跑基线，不能拿新旧评审的分数直接比较。

## 回归门禁：把评测塞进发布流程

评测只有进入发布链路才有约束力。每次变更都要记录矩阵：Prompt 版本（对应 Git 提交）、模型版本、Judge 版本、评测集哈希、温度和采样次数。发布前对比新旧版本在同一批用例上的结果，除了看总通过率，更要看翻转用例：哪些以前过现在挂，哪些相反。小样本上的总通过率差一两个百分点通常没有意义，但核心切片上出现新的失败必须拦住。

一个简化的门禁配置可以长这样，核心思路是“核心切片零回退、次要切片允许波动、格式与安全断言必须全过”：

```yaml
gate:
  dataset: golden/v3.jsonl
  slices:
    core_format:
      metric: deterministic_pass_rate
      min: 1.0
    core_refund:
      metric: judge_pass_rate
      max_regression: 0.0
    long_tail:
      metric: judge_pass_rate
      max_regression: 0.03
  reproducibility:
    temperature: 0
    repeats: 2
  on_fail: block_deploy
```

线上还要有第二道验证。离线通过后先做小流量灰度，盯住转人工率、工具调用失败率、用户追问率和异常兜底率这些业务指标；如果业务指标恶化和离线结论冲突，优先信线上，因为评测集永远滞后于真实分布。出现问题时用版本号回滚，并把失败样本回填到黄金集。

## 指标之外常见坑

过拟合评测集是最常见的问题。如果反复对着同一批题改 Prompt，很快就能把分数刷上去，但真实能力没有提升；留出集和定期换题能缓解，更重要的是不要把评测分数当成唯一目标。只看平均分不看分布同样危险，一个高流量意图挂掉 20% 可能被整体 1% 的提升掩盖，所以切片和置信区间比总分有用。忽略成本与延迟也很常见，新版本回答更准但输出翻倍、P95 延迟翻倍，评测报告里也应该带上 token、时延和成本列。另外即使 temperature 为 0，批量推理和浮点差异也可能带来波动，重要结论至少重复几次或做配对检验。

人工评审的预算要单独留出来。自动评测负责大面积回归，人工负责定义什么算好、处理争议样本和校准 Judge。评测集、量规和门禁配置本身就是产品资产，应该像代码一样评审和维护，而不是散落在某个人的临时脚本里。

## 参考文档

- [Promptfoo Docs — Assertions and Metrics](https://www.promptfoo.dev/docs/configuration/expected-outputs/)
- [Promptfoo Docs — LLM Rubric](https://www.promptfoo.dev/docs/configuration/expected-outputs/model-graded/llm-rubric/)
- [Judging LLM-as-a-Judge with MT-Bench and Chatbot Arena](https://arxiv.org/abs/2306.05685)
- [Eugene Yan — Evaluating the Effectiveness of LLM-Evaluators](https://eugeneyan.com/writing/llm-evaluators/)
- [Hamel Husain — Your AI Product Needs Evals](https://hamel.dev/blog/posts/evals/)
