---
title: "Embedding 模型选型：维度、成本与效果"
date: 2024-03-10 16:08:00
description: "从向量维度、最大输入长度、语言能力、成本与本地部署比较 Embedding 模型，并给出用业务样本离线评测召回的方法，总结归一化、指令前缀和重建索引等容易漏掉的细节。"
categories:
  - AI 工程
tags:
  - Embedding
  - 选型
cover: /img/covers/embedding-model-selection.svg
---

换向量模型时最常见的一种想法，是把维度从 1536 提到 3072，理由是“维度越高表达能力越细”。实际在业务评测集上，Recall@5 经常几乎不变，向量存储和索引内存却翻了一倍，全量重建索引的时间也跟着上去。所以 Embedding 选型最好拆成几笔独立的账：维度与存储、最大输入长度与切块、语言与领域效果、调用或自部署成本，最后才是排行榜分数。

<!-- more -->

## 先把维度和存储成本算清楚

向量存储的账很好算：向量条数 × 维度 × 元素字节数。以 float32 为例，100 万个分块在 1536 维下大约需要 5.7 GiB，升到 3072 维就是 11.4 GiB，还没算副本、备份和 HNSW 索引本身。HNSW 图结构本身通常没想象中那么大：`M=16` 时每个节点在底层大约有 32 条邻接记录，按 4 字节整数算也就一百多字节，相比 1536 维 float32 向量的 6 KiB 只有百分之几；大头往往在原始向量、建索引时的临时内存，以及很多人顺手塞进同一个集合里的大段原文和元数据。原文应该按 chunk id 单独存，向量库只留 id 和少量过滤字段。

维度也不是完全不能降。带 Matryoshka 表示学习的模型允许截取前若干维，例如 text-embedding-3-large 可以用 `dimensions` 参数从 3072 降到 1024；调用 OpenAI API 传 `dimensions` 时，服务端在返回前已经完成 L2 归一化，而如果在本地对完整向量手动切片截断（如 `v[:1024]`），向量不再保证单位长度，写入或检索前必须重新做 L2 归一化。无论哪种截维方式，召回是不是掉点都必须在自己的评测集上验证，不能把宣传里“几乎无损”的结论直接搬到自己的语料上。另一个方向是用 float16 或 int8 存储向量，有些向量库支持标量量化并在查询时用原始精度重排，但那是量化，和截维度是两件事，同样要靠离线评测兜底。

| 模型（2024 年初常见） | 维度 | 最大输入 token | 备注 |
| --- | --- | --- | --- |
| text-embedding-ada-002 | 1536 | 8191 | 老接口，调用量大时仍然常见 |
| text-embedding-3-small | 1536 | 8191 | 单价低，支持 `dimensions` 缩短 |
| text-embedding-3-large | 3072 | 8191 | 支持 `dimensions` 截到 1024、256 等 |
| bge-large-zh-v1.5 | 1024 | 512 | 中文为主，适合短文本检索 |
| bge-m3 | 1024 | 8192 | 多语言，支持 dense、sparse、多向量输出 |
| multilingual-e5-large | 1024 | 512 | 使用时要区分 query 与 passage 前缀 |

价格也是选型的一部分：2024 年初 OpenAI 的 3-small 每百万 token 约 0.02 美元，3-large 约 0.13 美元，ada-002 约 0.10 美元；本地部署没有按量费用，但要把 GPU 和运维成本算进去。表格里的规格只是筛选候选，关键是看懂最右两列的限制。512 token 的模型碰上按 800 字切的块会静默截断，页面末尾的信息根本没进向量。一般先根据语料长度和语言筛掉一半，再进入评测。

## 输入长度和切块策略是绑定的

中文的 token 数在不同分词器下差异很大，一个汉字可能对应一个甚至多个 token，不能拿字数除以二来估算。正确做法是用候选模型自己的 tokenizer 统计语料，再决定分块大小。问答和文档检索场景里，比较稳妥的默认是按段落切成 300 到 500 个汉字、相邻块保留 10% 到 15% 的重叠，并把文档标题和章节路径拼在块前面；表格和代码块尽量整块保留，不要从中间截断。

长上下文模型（例如支持 8192 token 的 bge-m3）听起来省事，但把整篇文档压成一个向量，主题会被平均掉，短查询照样可能找不到细节。长上下文更适合“整篇分类、摘要或相似文档”这类任务，细粒度检索还是小块加元数据过滤更稳。另一个细节是空块、导航栏、页眉页脚、HTML 模板这类噪声要在切块前清洗掉，否则低信息量的块会因为与很多查询都有词面接触而挤进 Top-K。切块规则和分词器长度一旦变化，就应该视为索引版本变化，后面重建索引时要用同一套规则。

## 用业务样本做离线评测

排行榜分数不能直接换算成业务效果。评测集应该从真实搜索日志、工单或客服问题里抽 200 到 500 条查询，每条标注相关的 chunk id，并特意保留多意图、错别字、口语化表达和“库里没有答案”的样本。留一小部分不参与日常调参作为 holdout，避免反复迭代把评测集背下来。向量先用候选模型批量算好并归一化，再用暴力检索算 Recall@K 和 MRR@K，因为这里要衡量模型本身，不掺 ANN 索引的损失。两段脚本是本地评测的核心部分：

```python
import numpy as np
from openai import OpenAI

client = OpenAI()

def embed_in_batches(texts, model="text-embedding-3-large", dimensions=1024, batch_size=32):
    vectors = []
    for i in range(0, len(texts), batch_size):
        batch = [t.strip() for t in texts[i:i + batch_size]]
        kwargs = {"model": model, "input": batch}
        # dimensions 只对 text-embedding-3 系列有效，换模型前先确认参数支持
        if dimensions:
            kwargs["dimensions"] = dimensions
        resp = client.embeddings.create(**kwargs)
        # 响应按 index 对齐输入顺序，不要假设 data 数组的顺序与请求一致
        for item in sorted(resp.data, key=lambda x: x.index):
            v = np.asarray(item.embedding, dtype=np.float32)
            # OpenAI 传 dimensions 时服务端已完成 L2 归一化；此处统一归一化以兼容本地手动截断（如 v[:1024]）的 Matryoshka 向量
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
    """labels 中每条都是非空的相关 chunk id 列表，只统计可回答的查询。"""
    recall_sum = hit_sum = mrr_sum = 0.0
    for q, relevant in zip(query_vecs, labels):
        ranked = [doc_ids[i] for i in top_k(doc_vecs, q, k)]
        hits = set(ranked) & set(relevant)
        recall_sum += len(hits) / len(relevant)
        hit_sum += 1.0 if hits else 0.0
        for rank, cid in enumerate(ranked, start=1):
            if cid in relevant:
                mrr_sum += 1.0 / rank
                break
    n = len(labels)
    return {"recall@k": recall_sum / n, "hit@k": hit_sum / n, "mrr@k": mrr_sum / n, "n": n}
```

评测时除了分数，还要记录单条 embedding 的耗时、token 单价、批量大小和重试次数。实际评测里经常出现两个模型 Recall@5 只差零点几个百分点，但其中一个对长查询的延迟高出一倍、单价也更高，这种差异在只看排行榜时完全看不出来。还要把查询侧和文档侧分开跑：很多模型对 query 要求加指令前缀，对 passage 不加，前缀写错时评测数字会莫名其妙地低。无法回答的查询不参与 recall 统计，但要单独记录误召回率，否则模型对无关问题也会硬凑最相似的几块。最好再按查询类型（编号、中文口语、中英混合、超长问题）分桶，看看掉点集中在哪一类。

## 部署方式与容易漏掉的细节

调用 API 还是本地部署，主要看调用量、数据合规和团队运维能力。API 的好处是不用管显卡，按 token 计费，但要做好限流、超时、批大小控制和对返回顺序的校验；本地部署适合数据不出内网、调用量稳定且大的场景，一张推理卡跑 embedding 的吞吐通常很高，主要成本变成机器和运维。无论哪种方式，重嵌入的成本都要算进“换模型”的预算里：模型、切块策略、前缀规则、归一化方式任意一个变了，索引就要重建。

几处容易忽略的地方：

- 索引和查询必须使用同一个模型、同一套预处理、同一种前缀和同一个维度。把模型名、维度、切块版本写进索引元数据，查询时校验，避免灰度期间混用。
- 换模型时新建索引并回填，完成后切别名，不要在旧索引里追加新向量。不同模型即使维度相同，向量空间也完全不通用。
- e5 系列需要给 query 加 `query: `、给 passage 加 `passage: `；bge 中文模型做短查询检索长段落时，查询侧建议加“为这个句子生成表示以用于检索相关文章：”，而且指令只加在查询侧；bge-m3 不需要这类前缀。漏加或加错侧，效果都会明显掉。
- 相似度度量和归一化要对齐。有的模型输出未归一化向量，内积和余弦排序结果不同，入库前统一归一化最省心，本地模型记得打开 `normalize_embeddings=True`。
- 评测集不要从训练或文档里直接抄句子当问题，要包含真实用户说法、错别字和不相关查询；否则分数高、上线后召回差。
- 只靠换更大的 embedding 模型解决不了所有问题。标题拼接、元数据过滤和 rerank 往往花更少钱、收益更直接，调整分块和清洗噪声也常常比升维有效。

## 选型时的默认路径

如果重新搭一个中文为主、数据量中等的检索系统，默认候选可以定在 1024 到 1536 维左右，例如本地部署 bge-m3 或调用 text-embedding-3-small，先用 200 条以上真实查询做离线评测，确认 Recall@5、MRR、延迟和成本都能接受，再决定要不要增加维度或换商用模型。维度只是参数之一，把评测、索引版本管理和重建流程做扎实，比一味追高维更管用。

## 参考文档

- [OpenAI API — Vector Embeddings](https://developers.openai.com/api/docs/guides/embeddings)
- [OpenAI — New Embedding Models and API Updates](https://openai.com/index/new-embedding-models-and-api-updates/)
- [Hugging Face — BAAI/bge-m3 Model Card](https://huggingface.co/BAAI/bge-m3)
- [Hugging Face Blog — MTEB: Massive Text Embedding Benchmark](https://huggingface.co/blog/mteb)
- [arXiv — Matryoshka Representation Learning](https://arxiv.org/abs/2205.13147)
