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

分块大小从 500 字调整到 300 字后，少量样本答案更精准，不保证整体答非所问比例下降。缺少固定测试集和分段指标时，难以区分变化来自检索还是生成。RAG 评测先检查正确材料是否被检出，再检查回答是否忠于材料，最后以参考答案核对端到端正确性。

<!-- more -->

## 测试集决定评测上限

评测结果的上限由测试集决定。一个可用的测试集至少包含这些字段：用户问题、问题类别、是否可回答、期望命中的文档或分块标识、参考答案或关键要点。不可回答的问题一定要有，它们用来测模型会不会在无材料时硬编答案。类别也要分层，比如事实查询、条件筛选、对比总结、流程步骤、跨文档推理，再加上真实用户的口语化问法和长尾实体。

上线前可基于文档人工编写问题，并由不熟悉原文的人提问，减少标题直接出现在问题中的提示。上线后从真实查询日志中抽样、脱敏并补充测试集。数量可从一百到三百个准确标注的样本开始，报告样本数并按类别分别统计；样本较少时，一两个问题会造成百分点级波动，需要与改动效果分开解释。

测试集还要分 dev 和 test。调参、改提示词、试重排时用 dev，最终验证用冻结的 test，避免反复对着同一批题调优把结果刷高。知识库更新后，原来标注的文档切片可能已经不存在了，需要保留字符区间、段落哈希或稳定锚点，在重建索引时重新映射，避免测试集悄悄失效。

## 检索层：先算清楚召回天花板

检索评估的关键是定义清楚“命中”的粒度。文档级命中率很宽松，只要返回了包含答案的长文档就算成功，但实际喂给模型的是一个具体分块，返回了同一文档的无关段落，生成照样答不对。更稳妥的做法是用分块级标注：给每个分块一个稳定 ID，标注每个问题需要哪些分块。分块策略调整后，按字符区间重新映射标注。

常用指标各有用处。Hit@k 看前 k 个结果里是否至少有一个正确分块，适合快速看底线；Recall@k 看所有正确分块被找回的比例，适合一个问题需要多段材料的场景；MRR 看第一个正确结果排在第几位，反映排序质量；需要区分多个相关分块时还可以看 nDCG。

除了这些，上下文精确率（context precision）也值得单独算：它看相关分块是否排在前面，常见做法是对每个相关分块计算其位置上的 precision@k 再取平均，相关块从第 3 位掉到第 8 位，分数会明显变化，简单的 precision@k 则看不出来。

按类别汇总的简化实现：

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

如果 Recall@k 本身只有六成，再怎么改生成提示词也解决不了剩余四成问题。检索优化要逐层排查：查询改写有没有丢关键词、向量召回漏了什么、BM25 混合检索是否覆盖了专有名词、重排模型是否把正确分块压到了后面。每加一个环节，都拿这份指标做回归，别凭感觉。

## 生成层：忠实度不等于正确率

忠实度与正确性衡量不同结果。忠实度（faithfulness）检查回答中的论断能否由给定上下文支持，常见实现是拆分原子论断，以“被上下文支持的论断数 / 总论断数”打分；正确性检查回答是否符合参考答案或事实。模型可能非常忠实于一个错误或过期的分块，此时忠实度很高但正确性很低。反过来，模型凭参数记忆补充了正确的外部知识，忠实度低，但从用户角度看答案是对的。

这两个指标必须分开看，才能知道问题出在检索质量、上下文选择还是生成。

RAGAS 一类框架分别计算上下文精确率、上下文召回率、忠实度和答案相关性。其中上下文召回率常用参考答案拆出的论断有多大比例能在检索上下文中找到支撑来近似，适合替代昂贵的分块级人工标注；但它依赖参考答案质量，参考答案有遗漏时召回率会被高估。自动指标背后的模型裁判同样需要校准。

实际使用中常遇到几种偏差：同一套标准，有的模型打分偏宽松，分数集中在 0.9 以上失去区分度；比较两个答案时，它偏爱更长的那个；连续改几版之后，裁判甚至会“看出”标注者的偏好。解决办法是把标准写具体，用“把回答拆成原子论断逐个判断是否被上下文支持”这类可验证的步骤，给少量人工标注样本做锚点，温度设为零，计算裁判与人工标注的一致率（类别不均衡时用 Cohen's κ 比直接算一致比例更稳），并定期抽检。

如果条件允许，裁判模型不要和生成模型完全同源，减少自偏好。

```python
import json

JUDGE_PROMPT = """你是严格的评测员。只根据给定上下文判断回答是否忠实。
上下文：
{contexts}
问题：{question}
回答：{answer}
把回答拆成不超过 8 个原子论断，逐个标注 supported、unsupported 或 contradicted。
只输出 JSON：{{"supported": 数字, "total": 数字, "unsupported_claims": []}}"""

def faithfulness(answer, contexts, question, call_llm):
    prompt = JUDGE_PROMPT.format(contexts=contexts, question=question, answer=answer)
    raw = call_llm(prompt, temperature=0.0)
    # 实际调用要剥离 Markdown 代码块包裹，并处理 JSON 解析失败
    data = json.loads(raw)
    if data["total"] == 0:
        return 0.0
    return data["supported"] / data["total"]
```

此外还要单独统计引用是否指向真正支撑该句话的分块，以及不可回答问题上的拒答率。拒答率过低时应检查无依据生成，过高时应检查检索漏召回或阈值过严，并结合可回答与不可回答样本分别判断。

## 漏斗归因与线上反馈

漏斗按检索 Recall@k、上下文精确率、忠实度与正确性逐层记录，分别观察材料覆盖、上下文噪声、论断支持和要点覆盖。逐样本明细为每个错误指定一个主因标签：检索漏召回、分块切坏、排序靠后、上下文冲突、生成偏题或拒答失误。按标签统计流失位置，可将后续改动对应到具体环节。

离线评测负责回归和上线门槛，线上反馈负责发现离线没覆盖的问题。线上可以看点赞点踩、引用展开率、追问率、转人工比例和延迟成本，并定期从低分会话和异常拒答样本里抽样，脱敏标注后加入测试集。要注意离线指标和线上满意度不一定强相关，比如忠实度提高了，但回答变得过于保守或冗长，用户可能更不满意。所以最好固定一批真实问题做人工盲评，把自动评分和人工判断的偏差记录下来。

上线报告保留样本量、类别和版本，并将测试集、提示词与检索配置共同版本化。避免只针对某个裁判模型调优；每次尽量只改一个变量，记录分块策略、检索参数和模型版本。验收比较各环节的增减与错误标签变化，不以单一总分作为改动依据。

## 参考文档

- [Ragas Docs — Faithfulness](https://docs.ragas.io/en/v0.2.9/concepts/metrics/available_metrics/faithfulness/)
- [Ragas Docs — Context Precision](https://docs.ragas.io/en/v0.2.9/concepts/metrics/available_metrics/context_precision/)
- [Ragas Docs — Context Recall](https://docs.ragas.io/en/v0.2.9/concepts/metrics/available_metrics/context_recall/)
- [RAGAS: Automated Evaluation of Retrieval Augmented Generation](https://arxiv.org/abs/2309.15217)
- [Zilliz Blog — RAG Evaluation Using Ragas](https://zilliz.com/blog/rag-evaluation-using-ragas)
