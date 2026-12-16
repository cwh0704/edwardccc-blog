---
title: "Embedding 模型选型：维度、成本与效果"
date: 2024-03-10 16:08:00
description: "从向量维度、最大输入长度、语言能力、成本与本地部署比较 Embedding 模型，并给出用业务样本离线评测召回的方法，总结归一化、指令前缀和重建索引等常见坑点。"
categories:
  - AI 工程
tags:
  - Embedding
  - 选型
cover: /img/covers/embedding-model-selection.svg
---

上个月一个检索问答的原型要换向量模型，有人提议把维度从 1536 提到 3072，理由是“维度越高表达能力越细”。我把离线评测跑完发现，Recall@5 几乎没有变化，向量存储和索引内存却翻了一倍，全量重建索引的时间也跟着上去。那次之后我把 Embedding 选型拆成几笔独立的账：维度与存储、最大输入长度与切块、语言与领域效果、调用或自部署成本，最后才是评测分数。

<!-- more -->

## 先把维度和存储成本算清楚

向量存储的账很好算：向量条数 × 维度 × 元素字节数。以 float32 为例，100 万个分块在 1536 维下大约需要 5.7 GiB，升到 3072 维就是 11.4 GiB，还没算副本和 HNSW 索引图本身。索引图的边通常只占向量体积的个位数到十几个百分点，真正的大头往往是原始向量，以及很多人顺手塞进同一个集合里的大段原文和元数据。原文应该按 chunk id 单独存，向量库只留 id 和少量过滤字段。

维度也不是完全不能降。带 Matryoshka 表示学习的模型允许在写入前截取前若干维，例如 text-embedding-3-large 可以用 `dimensions` 参数从 3072 截到 1024。但截短后需要重新归一化，而且召回是不是掉点必须在自己的评测集上验证，不能因为官方博客说“几乎无损”就直接上线。另一个方向是用 float16 或 int8 存储向量，但那是量化，和截维度是两件事，同样要靠离线评测兜底。

| 模型（2024 年初常见） | 维度 | 最大输入 token | 备注 |
| --- | --- | --- | --- |
| text-embedding-ada-002 | 1536 | 8191 | 老接口，调用量大时仍然常见 |
| text-embedding-3-small | 1536 | 8191 | 单价低，支持 `dimensions` 缩短 |
| text-embedding-3-large | 3072 | 8191 | 支持 `dimensions` 截到 1024 等 |
| bge-large-zh-v1.5 | 1024 | 512 | 中文为主，适合短文本检索 |
| bge-m3 | 1024 | 8192 | 多语言，支持 dense、sparse 多种输出 |
| multilingual-e5-large | 1024 | 512 | 使用时要区分 query 与 passage 前缀 |

表格里的规格只是筛选候选，关键是看懂最右两列的限制。512 token 的模型碰上按 800 字切的块会静默截断，页面末尾的信息根本没进向量。我一般先根据语料长度和语言筛掉一半，再进入评测。

## 输入长度和切块策略是绑定的

中文的 token 数在不同分词器下差异很大，一个汉字可能对应一个甚至多个 token，不能拿字数除以二来估算。正确做法是用候选模型自己的 tokenizer 统计语料，再决定分块大小。问答和文档检索场景里，我倾向于按段落切成 300 到 500 个汉字、相邻块保留 10% 到 15% 的重叠，并把文档标题和章节路径拼在块前面；表格和代码块尽量整块保留，不要从中间截断。

长上下文模型（例如支持 8192 token 的 bge-m3）听起来省事，但把整篇文档压成一个向量，主题会被平均掉，短查询照样可能找不到细节。长上下文更适合“整篇分类、摘要或相似文档”这类任务，细粒度检索还是小块加元数据过滤更稳。另一个细节是空块、导航栏、HTML 模板这类噪声要在切块前清洗掉，否则低信息量的块会因为与很多查询都有词面接触而挤进 Top-K。

## 用业务样本做离线评测

我不再相信排行榜直接换算成业务效果。评测集应该从真实搜索日志、工单或客服问题里抽 200 到 500 条查询，每条标注相关的 chunk id，并特意保留多意图、错别字、口语化表达和“库里没有答案”的样本。向量先用候选模型批量算好并归一化，再用暴力检索算 Recall@K 和 MRR@K，因为这里要衡量模型本身，不掺 ANN 索引的损失。下面两段脚本就是我做本地评测时的核心部分。

```python
import numpy as np
from openai import OpenAI

client = OpenAI()

def embed_in_batches(texts, model="text-embedding-3-large", dimensions=1024, batch_size=32):
    vectors = []
    for i in range(0, len(texts), batch_size):
        batch = [t.strip() for t in texts[i:i + batch_size]]
        # dimensions 只对 text-embedding-3 系列有效，换模型前先确认参数支持
        resp = client.embeddings.create(model=model, input=batch, dimensions=dimensions)
        for item in resp.data:
            v = np.asarray(item.embedding, dtype=np.float32)
            # 截短维度后向量不再保证单位长度，余弦检索前要统一归一化
            vectors.append(v / np.linalg.norm(v))
    return np.vstack(vectors)
```

```python
import numpy as np

def top_k(doc_vecs, query_vec, k=5):
    # doc_vecs 和 query_vec 都已归一化，点积即余弦相似度
    scores = doc_vecs @ query_vec
    return np.argsort(-scores)[:k]

def evaluate(query_vecs, doc_vecs, doc_ids, labels, k=5):
    recall_sum = 0.0
    mrr_sum = 0.0
    for q, relevant in zip(query_vecs, labels):
        ranked = [doc_ids[i] for i in top_k(doc_vecs, q, k)]
        recall_sum += len(set(ranked) & set(relevant)) / len(relevant)
        for rank, cid in enumerate(ranked, start=1):
            if cid in relevant:
                mrr_sum += 1.0 / rank
                break
    n = len(labels)
    return {"recall@k": recall_sum / n, "mrr@k": mrr_sum / n, "n": n}
```

评测时除了分数，还要记录单条 embedding 的耗时、token 单价、批量大小和重试次数。有一次两个模型 Recall@5 只差零点几个百分点，但其中一个对长查询的延迟高出一倍、单价也贵，这种差异在只看排行榜时完全看不出来。还要把查询侧和文档侧分开跑：很多模型对 query 要求加指令前缀，对 passage 不加，前缀写错时评测数字会莫名其妙地低。

## 成本、部署和几个容易忽略的坑

调用 API 还是本地部署，主要看调用量、数据合规和团队运维能力。API 的好处是不用管显卡，按 token 计费，但要做好限流、超时和重试；本地部署适合数据不出内网、调用量稳定且大的场景，一张推理卡跑 embedding 的吞吐通常很高，主要成本变成机器和运维。无论哪种方式，重嵌入的成本都要算进“换模型”的预算里：模型、切块策略、前缀规则任意一个变了，索引就要重建。

几个我在项目里真踩过或者见过的问题：

- 索引和查询必须使用同一个模型、同一套预处理和同一种前缀。把模型名写进索引元数据，查询时校验，避免灰度期间混用。
- 换模型时新建索引并回填，完成后切别名，不要在旧索引里追加新向量。不同模型即使维度相同，向量空间也完全不通用。
- e5 系列需要给 query 加 `query: `、给 passage 加 `passage: `；bge 中文模型做短查询检索长段落时，查询侧建议加“为这个句子生成表示以用于检索相关文章：”。bge-m3 不需要这类前缀。漏加了效果会明显掉。
- 相似度度量和归一化要对齐。有的模型输出未归一化向量，内积和余弦排序结果不同，入库前统一归一化最省心。
- 评测集不要从训练或文档里直接抄句子当问题，要包含真实用户说法和不相关查询；否则分数高、上线后召回差。
- 只靠换更大的 embedding 模型解决不了所有问题。标题拼接、元数据过滤和 rerank 往往花更少钱、收益更直接。

## 小结

如果让我重新搭一个中文为主、数据量中等的检索系统，我会先把默认候选定在 1024 维左右，例如本地部署 bge-m3 或调用 3-small，然后用 200 条以上真实查询做离线评测，确认 Recall@5 和 MRR 达标后再决定要不要增加维度或换商用模型。维度只是参数之一，能把评测、重建和索引版本管理做扎实，比盲目追高维更值钱。
