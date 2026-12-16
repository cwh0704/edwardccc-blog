---
title: "大模型 Token 与 Embedding：文本如何变成向量"
date: 2023-10-24 12:15:00
description: "解释分词与 Token 计费、Embedding 向量空间和余弦相似度，演示批量生成向量并用 pgvector 做语义检索，同时总结分块、模型一致性与阈值等边界。"
categories:
  - AI 工程
tags:
  - Embedding
  - LLM
cover: /img/covers/token-embedding-text-vector.svg
---

给内部文档做语义搜索，常见的问题有两种：一是把“一段话就调一次 Embedding”写成逐条循环，中文按字数估算长度，结果有的段落超过模型输入上限直接报错，批量回填也慢得离谱；二是把向量相似度当成“模型理解了”的证据。把分词、向量表示和存储检索拆开看，很多问题其实出在基本概念上：Token 不是字，向量不是越长越准，相似度高也不代表答案一定正确。

下面以 2023 年常用的 `text-embedding-ada-002` 为例梳理这三个环节，思路对其他向量模型同样适用。

<!-- more -->

## Token 不是字，也不等于词

大语言模型和 Embedding 模型都不直接读字符串，而是先经过分词器（Tokenizer）把文本转成整数 ID。主流的 BPE（Byte Pair Encoding）从字节或字符开始，反复合并语料中最高频的相邻片段，得到一个词表；常见单词往往是一个 Token，生僻词会被拆成多个子词（subword），再退化到字节级别兜底。像 `cl100k_base` 这样的词表，对英文大约一个单词一两个 Token，对中文则不一定：常见双字词可能合并成一个 Token，生僻字可能占两三个 Token，标点、空格和换行也各算 Token。

这意味着上下文长度、计费和截断都应以 Token 数为准。凭感觉按“一个汉字一个 Token”估算，在混合代码、英文缩写和生僻字时误差会很大。可以用 `tiktoken` 离线精确计算：

```python
import tiktoken

enc = tiktoken.get_encoding("cl100k_base")
text = "ClickHouse 的 AggregatingMergeTree 用状态列做增量聚合。"
ids = enc.encode(text)
print(len(ids), ids)
print([enc.decode([i]) for i in ids])
```

输出能看到中文词被拆成不同片段，数字和英文单词各有自己的切法。把长文档切片时，应该按 Token 数切，而不是按字符数切；同时保留一点重叠（例如每块 300 到 500 Token，重叠 50 Token），避免一句话刚好被切在中间导致语义缺失。

还有一个容易忽视的细节：接口限制不只有单条长度。`text-embedding-ada-002` 单条输入上限是 8191 Token，一次请求最多传 2048 条输入，超过会直接报错而不是自动截断。批量回填时要按条数和 Token 总量分批，不要一次把几千个长段落塞进一个请求。

## 向量空间与余弦相似度

Embedding 模型把一段文本映射成一个固定维度的稠密浮点向量，`text-embedding-ada-002` 输出 1536 维。训练目标让语义相近的文本在向量空间里靠近、无关文本远离，所以“如何重置密码”和“忘记密码怎么办”即使字面不同，向量夹角也会很小。

衡量两个向量有多接近，最常用余弦相似度：

```python
import os
import numpy as np
import openai

openai.api_key = os.environ["OPENAI_API_KEY"]

def embed(texts, batch_size=500):
    vectors = []
    for i in range(0, len(texts), batch_size):
        batch = texts[i:i + batch_size]
        resp = openai.Embedding.create(
            model="text-embedding-ada-002",
            input=batch,
        )
        # 按 index 还原顺序，避免响应顺序与输入不一致
        items = sorted(resp["data"], key=lambda d: d["index"])
        vectors.extend(d["embedding"] for d in items)
    return np.array(vectors, dtype=np.float32)

def cosine(a, b):
    return float(a @ b / (np.linalg.norm(a) * np.linalg.norm(b)))

docs = ["如何重置账号密码", "忘记密码后的找回流程", "ClickHouse 物化视图原理"]
vecs = embed(docs)
query = embed(["密码忘了怎么办"])[0]
for text, v in zip(docs, vecs):
    print(round(cosine(query, v), 4), text)
```

余弦相似度取值在 -1 到 1 之间，越接近 1 越相似。`ada-002` 的输出已经做了 L2 归一化，此时点积就等于余弦值，不过存到自己的库之前仍然建议统一归一化，避免以后换模型时行为不一致。要记住相似度是相对量：同一批文档里排第一的 0.82 可能确实相关，但换一个语料，“最高 0.63”也可能仍是正确结果，不要拿一个拍脑袋的固定阈值判断“有没有答案”。

## 把向量存进 pgvector 做检索

演示环境里先用 `doc_chunk` 表存文本块和向量。pgvector 0.5 从 2023 年 8 月开始支持 HNSW 索引：

```sql
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE doc_chunk (
    id        BIGSERIAL PRIMARY KEY,
    doc_id    BIGINT NOT NULL,
    content   TEXT NOT NULL,
    embedding vector(1536) NOT NULL
);

-- m 默认 16，ef_construction 默认 64
CREATE INDEX ON doc_chunk USING hnsw (embedding vector_cosine_ops)
    WITH (m = 16, ef_construction = 64);

-- <=> 是余弦距离，按距离升序即相似度降序
SELECT id, content, 1 - (embedding <=> $1::vector) AS similarity
FROM doc_chunk
ORDER BY embedding <=> $1::vector
LIMIT 5;
```

`<=>` 是余弦距离（1 减余弦相似度），`<->` 是欧氏距离，`<#>` 是负内积，索引的 operator class 必须和查询用的距离一致，否则索引用不上。HNSW 查询快但属于近似检索，召回率受 `hnsw.ef_search` 影响，默认值是 40，可以在事务里用 `SET LOCAL hnsw.ef_search = 100` 针对单次查询调高；数据量在一两万条以内时，直接顺序扫描往往也够快，先不建索引反而省去了调参。每条 1536 维向量约占 `4 * 1536 + 8` 字节，一万条原始向量就有约 60MB，HNSW 索引还会额外占内存，容量规划时要把这两部分都算上。pgvector 0.5 的索引对维度上限是 2000，1536 维刚好能建索引，维度再高就要考虑降维。

如果向量已经归一化，理论上用负内积 `<#>` 配 `vector_ip_ops` 会更快，查询排序也更直接；但换模型后向量不一定保持归一化，用余弦距离更稳妥。洗数据阶段还应该把 `doc_id`、标题、章节路径、更新时间、权限标签一起存下来，检索命中后既要能拼出完整上下文，也要能在查询时按权限过滤，避免把无权限的片段送进回答。

## 检索效果不好时先查这几件事

- 查询和文档必须用同一个模型、同一套预处理。入库用 `ada-002`，查询换成别的模型或不同版本，向量空间不一致，相似度没有意义。模型升级时要整库重算，并在表里记录模型名或版本。
- 切块策略决定上限。块太小会丢上下文，块太大则主题被稀释、Embedding 表达不清。按标题和段落切，再按 Token 上限兜底，检索时取相邻块或父块做补充，通常比机械定长切分效果好。
- 精确词和海量长尾要混合检索。向量擅长语义近义，但对错误码、订单号、产品型号这类字面精确匹配并不敏感。把关键词检索（BM25 或数据库全文索引）结果与向量结果合并，因为两路分数不可直接比较，可以用 RRF（Reciprocal Rank Fusion）按名次融合，再统一截断。
- 中文与多语言。`ada-002` 对中英文都有一定支持，但混合语种、方言或专业术语时未必理想。如果业务以中文为主，值得准备一组真实查询和标注结果做离线评估，比较 recall@k，而不是只看演示样例。
- 输入限制与速率。批量回填时按 Token 总量和请求频率分批，给 429 限流留重试和指数退避，单条内容先检查长度再提交。Embedding 价格相对生成便宜，但一次全量重算仍可能产生可观费用，变更模型前算好成本。
- 检索内容不可信。检索到的文档可能包含过期信息甚至恶意指令。拼接进提示词时要明确区分“检索到的内容”和“系统指令”，不要把文档内容直接当作可执行的要求。

把 Token、向量和索引这三层分开理解后，语义检索就从“调个接口”变成了可度量的工程问题：切块有指标，召回可评估，模型版本可追踪，费用和延迟也可控。固定好切块与 Token 预算、模型版本和评估集，再调 HNSW 参数，后面的问答效果才有稳定的地基。

## 参考文档

- [OpenAI API — Vector embeddings](https://developers.openai.com/api/docs/guides/embeddings)
- [tiktoken README](https://github.com/openai/tiktoken/blob/main/README.md)
- [pgvector README](https://github.com/pgvector/pgvector/blob/master/README.md)
- [Supabase Docs — pgvector: Embeddings and vector similarity](https://supabase.com/docs/guides/database/extensions/pgvector)
- [Supabase Blog — Storing OpenAI embeddings in Postgres with pgvector](https://supabase.com/blog/openai-embeddings-postgres-vector)
