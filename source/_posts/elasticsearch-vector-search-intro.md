---
title: "Elasticsearch 向量检索初探"
date: 2023-04-22 16:34:00
description: "介绍 Elasticsearch 的 dense_vector 映射、HNSW 近邻查询与过滤机制，讨论向量检索和 BM25 的混合方案、召回评估以及内存与存储成本的边界。"
categories:
  - 数据与存储
tags:
  - Elasticsearch
  - 向量检索
cover: /img/covers/elasticsearch-vector-search-intro.svg
---

做知识库搜索时，用户输入“忘记密码怎么处理”，文档标题却是“账号登录凭证重置指引”。两者几乎没有相同的词，BM25 分数很低，但语义上明显相关。这类同义表达、口语化提问一直是全文检索的短板，因此向量检索进入了很多团队的视野。Elasticsearch 8.0 在 `dense_vector` 上支持基于 Lucene HNSW 的近似 kNN 查询，已经在维护 ES 集群的业务不一定非要再引入一套独立的向量数据库。

不过在 ES 里做向量检索和在专用向量库里做是两回事。它的索引构建、过滤、打分方式和集群资源模型都有各自的约束，把向量和全文检索混在一起用时尤其容易出问题。

<!-- more -->

## dense_vector 映射与 HNSW 参数

先建一个演示索引。真实场景下向量通常来自 Embedding 模型，常见维度有 384、768，也有一些模型输出 1536 维；为了把 JSON 写完整，这里用 4 维向量举例，格式完全一样：

```json
PUT /kb_demo
{
  "settings": {
    "number_of_shards": 1,
    "number_of_replicas": 1
  },
  "mappings": {
    "properties": {
      "title": { "type": "text" },
      "content": { "type": "text" },
      "tenant_id": { "type": "keyword" },
      "embedding": {
        "type": "dense_vector",
        "dims": 4,
        "index": true,
        "similarity": "cosine",
        "index_options": {
          "type": "hnsw",
          "m": 16,
          "ef_construction": 100
        }
      }
    }
  }
}
```

维度上限是一个容易忽略的限制：当前版本里开启 `index: true` 的向量字段最多 1024 维，非索引字段最多 2048 维。所以 1536 维的 Embedding 不能直接用来建近似 kNN 索引，要么降维、换 768 维左右的模型，要么先把 `index` 设为 `false`，用 `script_score` 做精确相似度计算。几个映射参数决定了后面的行为：

- `dims` 必须和 Embedding 模型输出严格一致，索引创建后不能修改，换模型基本等于新建索引并重建数据。`dense_vector` 也不能放在 `nested` 映射里，并且不支持聚合和排序。
- `similarity` 支持 `l2_norm`、`cosine`、`dot_product`。`dot_product` 要求文档向量和查询向量都是单位长度，计算更省，适合 Embedding 端已经统一归一化的场景；`cosine` 适合不想改动原始向量的情况，但不允许零向量；`l2_norm` 按欧氏距离计算。三者算出的 `_score` 都做了映射，保证分数越高越相似。
- `index_options.type` 为 `hnsw` 时走近似检索，`m` 控制每个节点的邻居数，`ef_construction` 控制构建时候选列表大小，默认值分别是 16 和 100。两者越大召回越高，但索引构建越慢、占用的内存和磁盘也越多。调大之前先用样本测召回。
- `index` 默认是 `false`，只有需要 kNN 检索时才显式设为 `true` 并指定 `similarity`；只用于存储或后续脚本计算的向量保持 `false`，可以避免白付 HNSW 的构建成本。向量编码默认是 4 字节的 float，也可以选 `byte` 降低索引体积，代价是精度下降。

写入文档时把模型算好的向量放进 `embedding` 字段即可，向量必须是和 `dims` 一致的数值数组，空值、字符串或维度不符会被 mapping 拒绝；使用 `_bulk` 时要检查响应里的 `items` 错误，不能只看 HTTP 状态码。

## kNN 查询参数与 filter 的位置

kNN 请求的关键参数是 `k` 和 `num_candidates`。`k` 是最终返回的最近邻数量，`num_candidates` 是每个分片在 HNSW 图上搜索的候选数量，必须大于等于 `k`：

```json
POST /kb_demo/_search
{
  "knn": {
    "field": "embedding",
    "query_vector": [0.12, -0.35, 0.08, 0.91],
    "k": 5,
    "num_candidates": 50,
    "filter": {
      "term": { "tenant_id": "tenant-a" }
    }
  },
  "_source": ["title", "content", "tenant_id"]
}
```

这里最容易误解的是近似检索的“近似”。HNSW 并不遍历全部文档，它从入口点在图上贪心游走，`num_candidates` 越大，找到真正最近邻的概率越高，代价是延迟上升；如果设得和 `k` 一样大，召回率可能明显下降。评估时不要只看单条请求快不快，准备一批查询，用 `script_score` 暴力计算相似度的结果作为基准，算 recall@k，再决定候选数、`m` 和 `ef_construction`。

过滤条件要分清位置。把 `filter` 放在 `knn` 里时，过滤参与近似搜索过程，ES 会保证返回 k 个满足过滤条件的文档（除非符合条件的文档本身不足 k 个）；这和先把 kNN 结果取出来再过滤的 post-filter 不同，后者可能返回不足 k 条。但过滤条件选择性很高时，查询不一定更快，反而可能变慢：HNSW 需要探索更多图节点才能凑够符合过滤条件的候选。

Lucene 在每个 segment 上有兜底策略，如果过滤后的文档数不超过 `num_candidates`，会绕过 HNSW 直接对过滤结果做暴力扫描；图探索的节点数超过过滤集大小时，也会切换成暴力搜索。所以按租户过滤时，如果单个租户的数据量很小，实际可能退化为只扫该租户的文档；如果租户数据量不小，则要为图搜索的额外开销留余量。

实践里通常按租户拆索引或用 routing 把数据收敛到少数分片，再给足 `num_candidates`，极端情况下宁可先按标量条件筛出较小集合，再用 `script_score` 做精确相似度计算，具体效果要用真实数据验证。

## 混合检索：向量和全文各管一段

向量检索擅长语义相近，对精确匹配反而可能不敏感：错误码、订单号、产品型号、人名这类 token，Embedding 模型经常把它们映射到差不多的位置，用户搜 `ERR_1024` 时排第一的可能是 `ERR_1025`。而 BM25 恰恰相反，关键词命中和 IDF 加权对专有名词很准，对同义改写的召回弱。所以实际系统里更稳的做法是混合检索。

原始余弦相似度可能为负；kNN 的余弦评分经过映射后在 0 到 1 之间。BM25 没有固定上界，分数随查询和语料变化，直接加权会混合不同尺度。可以分别取两路排名，用 Reciprocal Rank Fusion（RRF）融合，避免将评分映射与原始相似度混为一谈：

```python
def reciprocal_rank_fusion(bm25_hits, knn_hits, k=60):
    scores = {}
    for hit in bm25_hits:
        scores[hit["id"]] = scores.get(hit["id"], 0.0) + 1.0 / (k + hit["rank"])
    for hit in knn_hits:
        scores[hit["id"]] = scores.get(hit["id"], 0.0) + 1.0 / (k + hit["rank"])
    return sorted(scores.items(), key=lambda x: x[1], reverse=True)
```

`k=60` 是 RRF 论文里的常用取值，作用是平滑头部排名的差距；两路都命中的文档会累加分数，`rank` 从 1 开始。这个融合可以在应用层做，也可以让 ES 分别执行全文查询和 kNN 查询，再把两边的 `_id` 和排名拼起来。ES 8.x 支持在同一个搜索请求里同时带 `query` 和 `knn`，两路命中按析取合并、分数相加，并可以用各自的 `boost` 调权重，省掉一次网络往返；但这仍然是原始分数量纲的直接加权，解决不了分数尺度不一致的问题。

只要涉及自定义加权、RRF 或其他融合规则，应用层实现反而更容易调参、做 A/B 对比，也方便单独观察两路各自的召回。

## 内存与存储成本怎么估算

向量索引的存储成本经常被低估。一个 1536 维的 float32 向量原始数据约 6KB，100 万条文档光向量就接近 6GB；加上 HNSW 图的邻居连接、Lucene 段文件结构，实际占用会更高。如果 `_source` 里还保留原始向量，JSON 文本会再占一份甚至更大，常见做法是在 mapping 里用 `_source.excludes` 排除向量字段，需要脚本读取原向量时再权衡。

kNN 检索需要把向量数据和图结构放进节点的页缓存才能保持性能，否则会大量走磁盘，所以容量规划要按“热数据向量 + 图 + 索引 + 其他字段”一起算内存。ES 的向量索引构建会占用 CPU，首次全量写入时如果 bulk 太大，容易出现段合并慢、查询延迟抖动，最好分批写入并延长客户端超时。

选型时可以分三种情况判断：团队已使用 ES 做全文检索、文档量在百万级以内，且需要“关键词加语义”的混合搜索时，可先评估复用 `dense_vector`，沿用已有过滤和权限字段，减少额外系统的维护。如果核心诉求是上亿向量的高并发 ANN 查询、需要多种索引压缩策略或独立扩缩容，专用向量数据库在架构上更合适；而如果只是几千条数据做原型验证，甚至内存里用 numpy 暴力算就够了，没必要急着上集群。

上线前还有两个必做的检查：Embedding 模型升级时建立新索引并切换别名，不要在原索引上混用不同模型生成的向量；定期用样本查询计算 recall@k 和端到端延迟，把 `num_candidates`、`m`、`ef_construction` 当成需要回归测试的配置，而不是设完就不管的常量。还有一点，维度变化只能通过重建索引解决，别名切换和 reindex 流程要提前演练。

## 参考文档

- [Elasticsearch 8.7 Reference — Dense Vector Field Type](https://www.elastic.co/guide/en/elasticsearch/reference/8.7/dense-vector.html)
- [Elasticsearch 8.7 Reference — k-Nearest Neighbor (kNN) Search](https://www.elastic.co/guide/en/elasticsearch/reference/8.7/knn-search.html)
- [Elastic Blog — Introducing Approximate Nearest Neighbor Search in Elasticsearch 8.0](https://www.elastic.co/blog/introducing-approximate-nearest-neighbor-search-in-elasticsearch-8-0)
- [Cormack et al. (SIGIR 2009) — Reciprocal Rank Fusion Outperforms Condorcet and Individual Rank Learning Methods](https://cormack.uwaterloo.ca/cormacksigir09-rrf.pdf)
