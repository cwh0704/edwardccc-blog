---
title: "RAG 评测：命中率、忠实度与端到端评估"
date: 2025-01-20 22:22:00
description: "构建分层问答测试集，分别评估检索命中率、上下文相关性与生成忠实度，结合指标计算和裁判校准，讨论离线评测与线上反馈闭环。"
categories:
  - AI 工程
tags:
  - RAG
  - 评测
cover: /img/covers/rag-evaluation-metrics.svg
---

做 RAG 最容易陷入的状态是改一版提示词，抽几个问题问问模型，感觉还行就发布。常见的一次翻车是把分块大小从 500 字调到 300 字，抽样看几条答案似乎更精准，上线后却发现答非所问的比例反而上升。回头看，既没有固定测试集，也没有把检索问题和生成问题分开，说不清变化来自哪里。更可靠的做法是把 RAG 评测拆成两段：先看检索有没有把正确的材料找出来，再看生成有没有忠实于材料，最后才能谈端到端答案是否正确。

<!-- more -->

## 测试集是评测的地基

评测结果的上限由测试集决定。一个可用的测试集至少包含这些字段：用户问题、问题类别、是否可回答、期望命中的文档或分块标识、参考答案或关键要点。不可回答的问题一定要有，它们用来测模型会不会在无材料时硬编答案。类别也要分层，比如事实查询、条件筛选、对比总结、流程步骤、跨文档推理，再加上真实用户的口语化问法和长尾实体。

问题从哪来？上线前可以基于文档人工编写，但最好让不熟悉原文的人来问，避免问题里直接照抄原文标题；上线后，从真实查询日志里抽样、脱敏后补进测试集，价值最高。数量上，一百到三百个标注准确的样本比一千个随便写的问题更有用；但报告结果时要给出样本数，按类别分别看，不只看一个总平均。样本少时一两个问题就会让分数波动几个百分点，容易把噪声当成优化效果。

测试集还要分 dev 和 test。调参、改提示词、试重排时用 dev，最终验证用冻结的 test，避免反复对着同一批题调优把结果刷高。知识库更新后，原来标注的文档切片可能已经不存在了，需要保留字符区间、段落哈希或稳定锚点，在重建索引时重新映射，而不是让测试集悄悄失效。

## 检索层：先算清楚召回天花板

检索评估的关键是定义清楚“命中”的粒度。文档级命中率很宽松，只要返回了包含答案的长文档就算成功，但实际喂给模型的是一个具体分块，返回了同一文档的无关段落，生成照样答不对。所以我更倾向于用分块级标注：给每个分块一个稳定 ID，标注每个问题需要哪些分块。分块策略调整后，按字符区间重新映射标注。

常用指标各有用处。Hit@k 看前 k 个结果里是否至少有一个正确分块，适合快速看底线；Recall@k 看所有正确分块被找回的比例，适合一个问题需要多段材料的场景；MRR 看第一个正确结果排在第几位，反映排序质量；需要区分多个相关分块时还可以看 nDCG。除了这些，上下文精确率（context precision）也值得单独算：它看相关分块是否排在前面，常见做法是对每个相关分块计算其位置上的 precision@k 再取平均，相关块从第 3 位掉到第 8 位，分数会明显变化，简单的 precision@k 则看不出来。

下面是一个按类别汇总的简化实现：

```python
from collections import defaultdict

def retrieval_metrics(cases, retrieve, k=10):
    buckets = defaultdict(list)
    for case in cases:
        got = [c["chunk_id"] for c in retrieve(case["query"], k)]
        gold = set(case["gold_chunk_ids"])
        if not gold:
            continue  # 不可回答问题不参与检索命中统计
        first_rank = next((i + 1 for i, cid in enumerate(got) if cid in gold), None)
        buckets[case["category"]].append({
            "hit": 1.0 if first_rank else 0.0,
            "recall": len(gold & set(got)) / len(gold),
            "mrr": 1.0 / first_rank if first_rank else 0.0,
        })
    for name, rows in sorted(buckets.items()):
        n = len(rows)
        print(f"{name:<12} n={n:<3} "
              f"hit@{k}={sum(r['hit'] for r in rows) / n:.2f} "
              f"recall@{k}={sum(r['recall'] for r in rows) / n:.2f} "
              f"mrr={sum(r['mrr'] for r in rows) / n:.2f}")
```

如果 Recall@k 本身只有六成，再怎么改生成提示词也解决不了剩余四成问题。检索优化要逐层排查：查询改写有没有丢关键词、向量召回漏了什么、BM25 混合检索是否覆盖了专有名词、重排模型是否把正确分块压到了后面。每加一个环节，都拿这份指标做回归，而不是凭感觉。

## 生成层：忠实度不等于正确率

生成侧最容易混淆的是忠实度和正确性。忠实度（faithfulness）指回答中的每个论断都能在给定上下文中找到依据，常见实现是把回答拆成原子论断，用“被上下文支持的论断数 / 总论断数”打分，衡量的是模型有没有胡编；正确性指回答是否符合参考答案或事实，衡量的是最终对不对。模型可能非常忠实于一个错误或过期的分块，此时忠实度很高但正确性很低。反过来，模型凭参数记忆补充了正确的外部知识，忠实度低，但从用户角度看答案是对的。这两个指标必须分开看，才能知道问题出在检索质量、上下文选择还是生成。

RAGAS 一类框架把指标拆成上下文精确率、上下文召回率、忠实度和答案相关性，方向是对的。其中上下文召回率常用参考答案拆出的论断有多大比例能在检索上下文中找到支撑来近似，适合替代昂贵的分块级人工标注；但它依赖参考答案质量，参考答案有遗漏时召回率会被高估。自动指标背后的模型裁判同样需要校准。实际使用中常遇到几个坑：同一套标准，有的模型打分偏宽松，分数集中在 0.9 以上失去区分度；比较两个答案时，它偏爱更长的那个；连续改几版之后，裁判甚至会“看出”标注者的偏好。解决办法是把标准写具体，用“把回答拆成原子论断逐个判断是否被上下文支持”这类可验证的步骤，给少量人工标注样本做锚点，温度设为零，计算裁判与人工标注的一致率（类别不均衡时用 Cohen's κ 比直接算一致比例更稳），并定期抽检。如果条件允许，裁判模型不要和生成模型完全同源，减少自偏好。

```python
import json

JUDGE_PROMPT = """你是严格的评测员。只根据给定上下文判断回答是否忠实。
上下文：
{contexts}
问题：{question}
回答：{answer}
把回答拆成不超过 8 个原子论断，逐个标注 supported、unsupported 或 contradicted。
只输出 JSON：{"supported": 数字, "total": 数字, "unsupported_claims": []}"""

def faithfulness(answer, contexts, question, call_llm):
    prompt = JUDGE_PROMPT.format(contexts=contexts, question=question, answer=answer)
    raw = call_llm(prompt, temperature=0.0)
    # 实际调用要剥离 Markdown 代码块包裹，并处理 JSON 解析失败
    data = json.loads(raw)
    if data["total"] == 0:
        return 0.0
    return data["supported"] / data["total"]
```

此外还要单独统计引用是否指向真正支撑该句话的分块，以及不可回答问题上的拒答率。拒答率太低说明模型爱编，太高说明检索或阈值过严，这两个方向都会伤害体验。

## 从漏斗归因到线上反馈闭环

单项分数放在一起，应该形成一条漏斗：检索 Recall@k 决定理论上能否答对，上下文精确率决定喂进去的噪声多少，忠实度决定有没有瞎编，正确性决定关键要点覆盖了多少。哪个环节流失最多就先修哪一段。我习惯在测试集上输出逐样本明细表，对每个错误只打一个主因标签：检索漏召回、分块切坏、检索到但排序太后、上下文冲突、生成偏题、模型拒答失误。标签统计比总分更能告诉我下一步做什么。

离线评测负责回归和上线门槛，线上反馈负责发现离线没覆盖的问题。线上可以看点赞点踩、引用展开率、追问率、转人工比例和延迟成本，并定期从低分会话和异常拒答样本里抽样，脱敏标注后加入测试集。要注意离线指标和线上满意度不一定强相关，比如忠实度提高了，但回答变得过于保守或冗长，用户可能更不满意。所以最好固定一批真实问题做人工盲评，把自动评分和人工判断的偏差记录下来。

落地时有几个容易被忽略的边界：别为了让总分涨一点而过度拟合某个裁判模型；报告指标时带上样本量、类别和版本；把测试集、提示词和检索配置一起纳入版本管理；每次尽量只改一个变量，记录分块策略、检索参数和模型版本。RAG 评测更像一套监控系统，价值不在于给出一个漂亮的总分，而在于每次改动时能快速说清哪里变好了、哪里被弄坏了。

## 参考文档

- [Ragas Docs — Faithfulness](https://docs.ragas.io/en/v0.2.9/concepts/metrics/available_metrics/faithfulness/)
- [Ragas Docs — Context Precision](https://docs.ragas.io/en/v0.2.9/concepts/metrics/available_metrics/context_precision/)
- [Ragas Docs — Context Recall](https://docs.ragas.io/en/v0.2.9/concepts/metrics/available_metrics/context_recall/)
- [RAGAS: Automated Evaluation of Retrieval Augmented Generation](https://arxiv.org/abs/2309.15217)
- [Zilliz Blog — RAG Evaluation Using Ragas](https://zilliz.com/blog/rag-evaluation-using-ragas)
