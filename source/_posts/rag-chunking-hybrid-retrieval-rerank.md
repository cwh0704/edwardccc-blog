---
title: "RAG 进阶：分块策略、混合检索与重排"
date: 2024-02-23 21:26:00
description: "系统比较固定长度、结构与语义分块，演示 BM25 与向量混合检索的 RRF 融合和 Cross-Encoder 重排，并给出一套分阶段评测方法与优化顺序。"
categories:
  - AI 工程
tags:
  - RAG
  - 检索
cover: /img/covers/rag-chunking-hybrid-retrieval-rerank.svg
---

固定长度分块加单路向量检索的 RAG，在内部演示时通常效果不错，接上真实问题后投诉会集中在三类：答案找不全、引用的文档不相关、同一个问题时对时错。先改提示词往往收效有限，把链路拆开一测，问题多半出在检索：正确段落根本没进候选集，或者被排到了后面，模型看不到自然答不对。

2024 年初做检索增强，把分块、混合检索和重排这三步认真过一遍，就能解释“Demo 能跑”和“问题答得准”之间的主要差距。

<!-- more -->

## 分块：检索的基本单元

分块决定了索引入库的粒度和模型能看到的上下文。固定长度切分实现最简单，比如按 500 个字符一块、相邻重叠 50，但会从句子中间切断，表格和列表尤其惨。重叠能缓解边界信息丢失，代价是索引膨胀和重复召回；块太小时向量语义不完整，块太大时主题被稀释、相似度反而下降，而且超过 embedding 模型的最大输入长度后会被静默截断。

更稳的做法是结构感知的切分：优先按文档结构，从段落、换行到句子逐级切，保留元数据如文档 id、标题、章节路径、页码和更新时间。对说明书、规范类文档，可以用父子块策略：子块切小用于检索，命中后返回它所属的父块给模型，兼顾召回精度和上下文完整性。语义分块通过比较相邻句子 embedding 的距离判断主题边界，成本高、边界不稳定，没有评测集之前不建议直接上。特殊内容单独处理：表格重复表头后按行组切，代码按函数或类切，FAQ 按问答对切。无论哪种方式，给块文本前面拼上文档标题和章节名，能明显减少脱离上下文后的语义漂移。

```python
import re

def split_text(text: str, max_chars: int = 600, overlap: int = 80) -> list[str]:
    """按段落、换行、句子切分；单句仍超长时按字符硬切，相邻块保留尾部重叠。"""
    if overlap >= max_chars:
        raise ValueError("overlap 必须小于 max_chars")

    pieces = [
        p.strip()
        for p in re.split(r"\n{2,}|\n|(?<=[。！？；.!?;])", text)
        if p.strip()
    ]
    chunks, buf = [], ""
    for piece in pieces:
        if len(piece) > max_chars:
            if buf:
                chunks.append(buf)
                buf = ""
            step = max_chars - overlap
            for i in range(0, len(piece), step):
                chunks.append(piece[i:i + max_chars])
                if i + max_chars >= len(piece):
                    break
            continue
        if not buf:
            buf = piece
        elif len(buf) + 1 + len(piece) <= max_chars:
            buf = buf + "\n" + piece
        else:
            chunks.append(buf)
            tail = buf[-overlap:]
            # 重叠部分加上新片段仍然超长时，放弃重叠避免再次越界
            buf = (tail + "\n" + piece) if len(tail) + 1 + len(piece) <= max_chars else piece

    if buf:
        chunks.append(buf)
    return chunks
```

## 混合检索：BM25 与向量的互补

稠密向量擅长语义和同义改写，“怎么重置密码”能召回“修改登录凭据的方法”；但它对型号、错误码、缩写、专有名词不敏感，把“ERR-4021”换成相近编码可能排序就乱了。BM25 正好相反，词项匹配强、可解释，但不懂同义。生产里常用两路召回再融合，各自取前 20 到 50 条，用倒数排名融合（RRF）按名次相加，公式是 `score = Σ 1/(k + rank)`，`k` 一般取 60 左右。RRF 的好处是不用管两路分数量纲，参数少、稳；缺点是丢掉了分数差距信息。如果某一路置信度明显更高，也可以做归一化加权或带权重的 RRF，但要靠评测集调，不能凭感觉设权重。

用 PostgreSQL 的 pgvector 和全文检索做个应用层融合示意。中文全文检索需要额外分词插件，否则 `simple` 配置只能按空格和标点切词；另外 `plainto_tsquery` 会把多个词按 AND 组合，口语化长问题经常一条都匹配不到，实际可以先用 `to_tsquery` 拼 OR 条件或做停用词清洗：

```sql
-- 向量召回与关键词召回各取前 20，再用 RRF 合并（$1 为 query 向量，$2 为 query 文本，$3 为租户）
WITH vec AS (
  SELECT id, ROW_NUMBER() OVER (ORDER BY embedding <=> $1) AS rnk
  FROM doc_chunk
  WHERE tenant_id = $3
  ORDER BY embedding <=> $1
  LIMIT 20
),
lex AS (
  SELECT id, ROW_NUMBER() OVER (
           ORDER BY ts_rank_cd(tokens, plainto_tsquery('simple', $2)) DESC) AS rnk
  FROM doc_chunk
  WHERE tenant_id = $3
    AND tokens @@ plainto_tsquery('simple', $2)
  ORDER BY ts_rank_cd(tokens, plainto_tsquery('simple', $2)) DESC
  LIMIT 20
)
SELECT id, SUM(1.0 / (60 + rnk)) AS rrf_score
FROM (SELECT * FROM vec UNION ALL SELECT * FROM lex) u
GROUP BY id
ORDER BY rrf_score DESC
LIMIT 20;
```

融合时两个小细节会影响效果：同一文档的多个相邻块同时命中时，最好按文档去重或丢掉重复块，否则上下文会被同一段话占满，其他文档就挤不进来了；权限和版本过滤必须在两路召回里都做，不能等合并后再过滤，否则高选择性条件下候选集会被直接掏空。如果检索后端是 Elasticsearch，8.8 之后已经提供内置的 RRF 融合能力，可以在一次请求里把 kNN 和 BM25 的结果合并，`rank_constant` 默认就是 60，参与融合的窗口大小和 kNN 的 `num_candidates` 要按召回和延迟权衡着调；当时这项能力还带技术预览性质，参数名以所用版本为准。权限过滤同样要在召回阶段完成，不能交给模型判断。

## 重排：Cross-Encoder 精排

召回阶段用的双塔模型（bi-encoder）分别编码问题和文档，可以离线建索引、查询快，但交互信息弱。重排用交叉编码器（cross-encoder）把问题和候选块拼接后联合打分，相关性判断准得多，代价是每条候选都要过一次模型，无法预计算。所以典型流程是召回 30 到 50 条，重排取前 5 条以内送给生成模型。开源方案如 bge-reranker-base、ms-marco-MiniLM，也有托管重排 API，中文和领域语料上要实测选型。

```python
from sentence_transformers import CrossEncoder

reranker = CrossEncoder("BAAI/bge-reranker-base", max_length=512)

def rerank(question: str, candidates: list[dict], top_n: int = 5):
    pairs = [(question, c["text"]) for c in candidates]
    scores = reranker.predict(pairs, batch_size=16)
    ranked = sorted(zip(candidates, scores), key=lambda x: x[1], reverse=True)
    return [dict(c, rerank_score=float(s)) for c, s in ranked[:top_n]]
```

重排模型的输出通常是未经校准的 logits，不同模型之间分数不可比，想用它判断“没有答案”必须在自己的评测集上找阈值。`max_length=512` 会把问题和候选块一起截断，块本身太长时，关键条件可能落在截断线外，所以前面分块不能切太大。延迟方面，CPU 上一次重排几十条通常要几百毫秒，GPU 会快很多，块长度和候选数都要控制；如果延迟预算很紧，可以只对向量和 BM25 名次分歧较大的候选做重排。

## 分段评测与优化顺序

不要只看端到端答案对不对，要分段评测：检索层用带标注的问题集统计 Hit@k、Recall@k、MRR；排序层看重排前后正确块的名次变化；生成层看答案正确性、引用是否支持结论、该拒答时是否拒答。按问题类型分桶（单跳事实、多跳、汇总类、无法回答）能暴露结构性问题。重排前后对比往往最有说服力：很多情况下召回没问题，只是排序太差。无法回答的问题也要单独建一组，用来测检索阈值和生成拒答。

还有几类反复出现的问题：块里丢失表格结构和页码，导致答案对但引用错；换了 embedding 模型却没有全量重建索引，新旧向量不可比，查询结果会悄悄变差；把召回数量调大当作提效手段，实际上引入噪声、增加 token 成本和首次响应时间，还可能触发长上下文中间的注意力衰减，最好把最相关的片段放在上下文开头和结尾；中文 BM25 没配分词器，关键词路等于没有；元数据（版本、权限、生效时间）过滤缺失，把过期文档召回来；多查询改写（multi-query）能提高召回，但成倍增加延迟，要放在重排前并限制改写数量；召回内容里的指令注入也会影响生成，文档内容要在提示词里明确标成不可信数据。

比较稳妥的优化顺序是：先把文档解析和分块做好，再补混合召回，然后上重排，最后调生成提示词；每一步都在评测集上验证，再决定要不要换向量库或模型。跳过评测直接堆组件，通常只是把问题搬到了别处。

## 参考文档

- [PostgreSQL 16 Documentation — Controlling Text Search](https://www.postgresql.org/docs/16/textsearch-controls.html)
- [Elasticsearch 8.12 Reference — Reciprocal Rank Fusion](https://www.elastic.co/guide/en/elasticsearch/reference/8.12/rrf.html)
- [Sentence Transformers Documentation — Cross-Encoder Usage](https://www.sbert.net/docs/cross_encoder/usage/usage.html)
- [Elasticsearch Labs — Improving Information Retrieval: Hybrid Retrieval](https://www.elastic.co/search-labs/blog/improving-information-retrieval-elastic-stack-hybrid)
- [Microsoft Tech Community — Azure AI Search: Hybrid Retrieval and Reranking](https://techcommunity.microsoft.com/blog/azure-ai-foundry-blog/azure-ai-search-outperforming-vector-search-with-hybrid-retrieval-and-reranking/3929167)
