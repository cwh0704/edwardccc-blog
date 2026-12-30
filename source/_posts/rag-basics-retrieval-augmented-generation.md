---
title: "RAG 入门：检索增强生成的基本架构"
date: 2023-06-10 20:14:00
description: "拆解 RAG 的文档切分、Embedding、向量检索与上下文拼装流程，结合一个小型问答示例，分析召回不足、幻觉和权限过滤等常见问题。"
categories:
  - AI 工程
tags:
  - RAG
  - LLM
cover: /img/covers/rag-basics-retrieval-augmented-generation.svg
---

模型缺少内部接口规范、运维手册和制度文档时，回答可能不符合实际要求。把全部文档放入上下文窗口受长度限制，重新训练或微调又有成本与更新周期。检索增强生成（RAG，Retrieval-Augmented Generation）先检索与问题相关的片段，再将材料和问题一起交给模型生成回答。

用几十篇本地示例文档搭建原型后，仍需检查答案片段是否可检索、生成是否忠于材料、引用编号是否对应，以及权限过滤是否生效。RAG 包含离线索引和在线查询两个独立流程，各环节都需要明确输入、结果与失败路径，不能仅把向量查询结果拼入 prompt。

<!-- more -->

## 基本链路：先离线建索引，再在线拼上下文

典型 RAG 分为两段：

- 离线索引：加载文档并清理格式，把长文档切成合适大小的片段（chunk），调用 Embedding 模型得到向量，连同来源、标题、版本、权限等元数据一起写入向量库或检索索引。
- 在线查询：把用户问题用同一个 Embedding 模型转向量，检索 top-k 相似片段，必要时做关键词补充或重排，再把片段拼进上下文，让模型生成带引用的答案。

切分是最容易出问题的一步。按固定字符数硬切，表格被从中间截断、代码块只剩半段、一个段落的关键结论被分到两个 chunk，检索命中其中一个也答不完整。更合理的是先按标题、段落、列表这类结构切，再控制 token 上限，并保留少量重叠防止答案正好跨在边界上。常见起点是每块 200 到 500 token、重叠 10% 到 20%，最终还要看文档类型和 Embedding 模型的输入上限。按段落聚合的切分函数可以写成这样：

```python
import tiktoken

enc = tiktoken.get_encoding("cl100k_base")

def chunk_by_paragraphs(text, max_tokens=400, overlap_tokens=60):
    paragraphs = [p.strip() for p in text.split("\n\n") if p.strip()]
    chunks, buf, buf_tokens = [], [], 0
    for p in paragraphs:
        n = len(enc.encode(p))
        if buf and buf_tokens + n > max_tokens:
            chunks.append("\n\n".join(buf))
            # 从头部丢弃段落，保留末尾约 overlap_tokens 的内容给下一个块
            while buf and buf_tokens > overlap_tokens:
                removed = buf.pop(0)
                buf_tokens -= len(enc.encode(removed))
        buf.append(p)
        buf_tokens += n
    if buf:
        chunks.append("\n\n".join(buf))
    return chunks
```

这个函数有两个边界要补上：单个段落本身超过 `max_tokens` 时它不会继续拆，需要再加一层按句子或按 token 的切分；按段落丢弃做重叠时，重叠大小只是近似，信息密度高的文档要检查实际效果。每个 chunk 还应保留文档标题、章节路径、来源、更新时间等元数据，这些字段既用于展示引用，也用于按版本、时间、权限过滤。

Embedding 模型决定了检索的语义空间。2023 年常用的 `text-embedding-ada-002` 输出 1536 维向量，单次输入上限约 8191 token，所以切块要远小于这个上限，别把长文档整篇直接送进 Embedding 接口。文档和查询必须用同一个模型、同一版本；如果换了模型或维度变了，旧向量不能继续混用，必须整体重建索引，否则语义空间不一致，相似度没有意义。

中文场景还要特别抽查语义匹配效果，不要默认通用模型对中文术语和缩写一样敏感。

## 检索与上下文拼装的召回边界

检索阶段常见做法是对查询向量和文档向量算余弦相似度，取 top-k，k 一般从 3 到 6 开始试。本地原型阶段用内存矩阵就能跑通：

```python
import numpy as np

def retrieve(query_vec, doc_vecs, k=4):
    doc_norm = np.linalg.norm(doc_vecs, axis=1) + 1e-8
    query_norm = np.linalg.norm(query_vec) + 1e-8
    sims = doc_vecs @ query_vec / (doc_norm * query_norm)
    top_idx = np.argsort(-sims)[:k]
    return [(int(i), float(sims[i])) for i in top_idx]
```

在实际系统里，`doc_vecs` 换成向量数据库的查询接口，逻辑不变。这里有几个细节：相似度分数没有跨模型、跨查询的绝对含义，阈值不能拍脑袋定成 0.8，应该用一批已标注“问题对应哪个片段”的样本观察分布再定；top-k 太小容易漏，太大则上下文变长、成本上升，模型也更容易被无关片段带偏。

错误码、接口路径和专有名词需要检索精确词项，可增加 BM25 路径并按名次融合。倒数排名融合将每一路第 `rank` 名的得分记为 `1 / (k + rank)`（`k` 常取 60）后相加，避免直接比较两路不同量纲的分数。

用户的问题是口语化的，而文档是陈述句，直接拿问题向量检索会有语义鸿沟。多轮对话里还有指代问题，比如用户先问“订单服务怎么部署”，接着问“它的超时怎么配”，第二句单独拿去检索基本搜不到相关片段，需要先用对话历史把问题改写成完整、独立的问句再检索。对于需要综合多个文档的问题，一次检索不够，可以根据第一次结果再生成第二个查询做迭代检索。

重排先从向量或混合检索中取得 20 到 50 条候选，再由交叉编码器或轻量模型对“问题-片段”逐对打分，保留前 4 到 6 条。召回检查相关片段是否进入候选，重排检查这些片段是否被优先送给生成模型。

拼上下文时，给每个片段加上明确编号和来源，并在 system prompt 中约定只能依据材料回答、资料不足时说明不知道、引用时标注编号：

```python
def build_messages(question, chunks):
    context = "\n\n".join(
        f"[{i + 1}] 来源：{c['title']}（{c['source']}）\n{c['text']}"
        for i, c in enumerate(chunks)
    )
    return [
        {"role": "system", "content": "只能依据给定资料回答问题。资料不足时直接说明不知道，不要编造。引用内容时在句末标注编号。"},
        {"role": "user", "content": f"<context>\n{context}\n</context>\n\n问题：{question}"},
    ]
```

拼装时还要盯住上下文预算：重复片段去重，同一文档相邻块可以合并，按重要度或重排分数截断，别让几段长文把窗口占满。

## 常见失败模式与排查顺序

本地拿几十条示例文档试的时候，错误基本能归成几类，排查顺序也应按这个来：

1. 召回失败：正确答案在文档里，但 top-k 结果里没有它。原因可能是切分把上下文切碎、查询和文档措辞差异大、Embedding 模型对领域词不敏感、或者过滤条件把目标过滤掉了。这是最优先解决的问题，召回不到，后面 prompt 写得再好也没用。

2. 召回但答偏：片段里有答案，模型却回答了无关内容，或者把多个片段的数字张冠李戴。常见原因是上下文里塞了太多相似片段、提示词约束太弱、问题本身有歧义。可以缩小 k、加入重排、要求先列依据再给结论。

3. 幻觉：模型补充了资料里没有的细节，甚至编造引用编号。提示词只能降低概率，不能消除。工程上要做引用校验，检查答案里的编号是否存在于输入片段，对高风险管理操作保留人工确认或走规则引擎。

4. 文档陈旧或重复：同一主题存在多个版本，检索结果混在一起。需要在元数据里记录版本和生效时间，索引更新时删除旧版本对应的向量，避免“旧文档排在新文档前面”。

5. 权限泄露：如果知识库包含不同租户或部门的文档，权限过滤必须发生在检索阶段，用元数据在查询时带上租户、角色条件；不要先检索出全部片段，再指望模型“不要说出去”。

还有一个容易被忽略的边界：RAG 不擅长统计、求和、跨文档比较这类需要精确计算的聚合问题。即使文档里有全部原始数据，模型也可能算错。这类问题应该交给 SQL、代码或明确的工具，把计算结果作为上下文传入，不要让模型自己数。

## 用评估集判断改动是否有效

缺少固定评估集时，RAG 改动难以区分真实改善与样本波动。先攒一个几十到几百条的小型问题集，每条标注标准答案所在的文档或片段，然后分开量两个指标：检索层的 recall@k（正确片段是否进了前 k），生成层的答案正确性和忠实度（是否只用了给定资料、引用是否对得上）。改切分大小、换 Embedding 模型、加关键词检索、调 k 值，每次只动一个变量对比结果。生成侧如果要用模型自动打分，也要先用一批人工标注校准，别把评审模型的偏好当成事实。

检索未覆盖答案材料时，生成提示词无法补齐知识库中的缺失上下文。改动应分别检查文档清洗、切分、元数据过滤和 recall@k，并用同一评估集比较生成正确性与忠实度，避免将检索漏召回归因于生成模型规模。

## 参考文档

- [Microsoft Learn — Retrieval Augmented Generation (RAG) in Azure AI Search](https://learn.microsoft.com/en-us/azure/search/retrieval-augmented-generation-overview)
- [OpenAI Cookbook — Question answering using embeddings-based search](https://developers.openai.com/cookbook/examples/question_answering_using_embeddings)
- [arXiv — Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks](https://arxiv.org/abs/2005.11401)
- [LangChain Blog — Retrieval](https://www.langchain.com/blog/retrieval)
