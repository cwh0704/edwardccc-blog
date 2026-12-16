---
title: "Elasticsearch 向量检索初探"
date: 2023-04-22 16:34:00
description: "介绍 Elasticsearch 的 dense_vector 映射、HNSW 近邻查询与混合检索，比较向量检索和全文检索的适用场景，并讨论过滤、召回率与存储成本的边界。"
categories:
  - 数据与存储
tags:
  - Elasticsearch
  - 向量检索
cover: /img/covers/elasticsearch-vector-search-intro.svg
---

做知识库搜索时，用户输入“忘记密码怎么处理”，文档标题却是“账号登录凭证重置指引”。两者几乎没有相同的词，BM25 分数很低，但语义上明显相关。这类同义表达、口语化提问一直是全文检索的短板，于是很多团队开始关注向量检索。Elasticsearch 从 8.0 开始在 `dense_vector` 上支持近似 kNN 查询，底层用 Lucene 的 HNSW 实现，这意味着已经维护着 ES 集群的业务，不一定非要再引入一套独立的向量数据库。

不过在 ES 里做向量检索和在专用向量库里做是两回事。它的索引构建、过滤、打分方式和集群资源模型都有自己的脾气，尤其是把向量和全文检索混在一起用时，踩坑的概率不低。

<!-- more -->

## dense_vector 映射与 HNSW 参数

先建一个演示索引。真实场景下向量通常来自 Embedding 模型，维度是 768 或 1536；为了把 JSON 写完整，这里用 4 维向量举例，格式完全一样：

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

几个字段决定了后面的行为：

- `dims` 必须和 Embedding 模型输出严格一致，索引创建后不能修改。换模型基本等于重建索引。
- `similarity` 支持 `cosine`、`l2`、`dot_product`。`dot_product` 计算最省，但要求向量已经归一化，否则排序结果和余弦相似度不等价；Embedding 端没有统一归一化时，选 `cosine` 更稳妥。
- `index_options.type` 为 `hnsw` 时走近似检索，`m` 控制每个节点的邻居数，`ef_construction` 控制构建时候选列表大小。两者越大召回越高，但索引构建越慢、占用的内存和磁盘也越多。默认值 16 和 100 对大多数中小规模场景够用，调大之前先用样本测召回。
- 不需要检索、只用于存储或后续脚本计算的向量可以设 `index: false`，避免白付 HNSW 的构建成本。

写入文档时把模型算好的向量放进 `embedding` 字段即可，注意向量必须是归一化或按模型约定处理过的浮点数组，不能把空值、字符串或维度不符的数组塞进去，否则整次批量写入可能失败。

## kNN 查询与过滤的边界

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

这里最容易误解的是近似检索的“近似”。HNSW 不是遍历全部文档，而是从入口点在图上贪心游走，`num_candidates` 越大，找到真正最近邻的概率越高，代价是延迟线性上升；如果设得和 `k` 一样大，召回率可能明显下降。评估方式不是看单条请求快不快，而是准备一批查询，用暴力计算余弦相似度的结果作为基准，算 recall@k，再决定候选数。

过滤条件是另一个常见坑。向量索引本质上是按相似度找邻居，标量过滤条件如果选择性很高，比如某个 tenant 只占全部文档的千分之一，图搜索过程中符合条件的候选会很少，最终返回数可能不足 `k`，或者在扩大候选时延迟飙升。实践里通常按租户拆索引或使用 routing 把数据收敛到少数分片，再给足 `num_candidates`；极端情况下宁可先按标量条件筛出一个较小的集合，再用 `script_score` 做精确相似度计算。`filter` 放在 `knn` 里而不是外面单独加 `query`，语义上是希望先约束范围再找近邻，但具体效果仍然要用真实数据验证。

## 混合检索：向量和全文各管一段

向量检索擅长语义相近，对精确匹配反而可能不敏感：错误码、订单号、产品型号、人名这类 token，Embedding 模型经常把它们映射到差不多的位置，用户搜 `ERR_1024` 时排第一的可能是 `ERR_1025`。而 BM25 恰恰相反，关键词命中和 IDF 加权对专有名词很准，对同义改写的召回弱。所以实际系统里更稳的做法是混合检索。

一个直接的坑是把两边的分数直接相加：BM25 分数没有固定上界，随查询和语料变化，余弦相似度一般在 0 到 1 之间，直接加权会被其中一方支配。更可解释的做法是分别取两路结果的排名，用 Reciprocal Rank Fusion（RRF）融合：

```python
def reciprocal_rank_fusion(bm25_hits, knn_hits, k=60):
    scores = {}
    for hit in bm25_hits:
        scores[hit["id"]] = scores.get(hit["id"], 0.0) + 1.0 / (k + hit["rank"])
    for hit in knn_hits:
        scores[hit["id"]] = scores.get(hit["id"], 0.0) + 1.0 / (k + hit["rank"])
    return sorted(scores.items(), key=lambda x: x[1], reverse=True)
```

`k=60` 是 RRF 论文里的常用取值，作用是平滑头部排名的差距。这个融合可以在应用层做，也可以先让 ES 分别执行全文查询和 kNN 查询，再把两边的 `_id` 和排名拼起来。ES 8.x 支持在同一个搜索请求里同时带 `query` 和 `knn`，省掉一次网络往返，但只要涉及自定义权重或融合规则，应用层实现反而更容易调参和做 A/B 对比。

## 资源成本与选型判断

向量索引的存储成本经常被低估。一个 1536 维的 float32 向量原始数据约 6KB，加上 HNSW 图的邻居连接和 Lucene 段文件结构，实际占用会更高；100 万条文档光向量就可能吃掉数 GB 内存和磁盘（这是按单个向量尺寸做的估算，不是某次压测结果）。ES 的向量索引构建会占用 CPU 和堆外/文件缓存，首次全量写入时如果 bulk 太大，容易出现段合并慢、查询延迟抖动。

因此我的判断是：如果团队已经在用 ES 做全文检索，文档量在百万级以内，并且需要“关键词加语义”的混合搜索，直接复用 ES 的 `dense_vector` 很划算，少维护一个系统，过滤和权限字段也现成。如果核心诉求是上亿向量的高并发 ANN 查询、需要多种索引压缩策略或独立扩缩容，专用向量数据库在架构上更合适；而如果只是几千条数据做原型验证，甚至内存里用 numpy 暴力算就够了，没必要急着上集群。

最后提醒两个上线前必做的检查：Embedding 模型升级时建立新索引并切换别名，不要在原索引上混用不同模型生成的向量；定期用样本查询计算 recall@k 和端到端延迟，把 `num_candidates`、`m`、`ef_construction` 当成需要回归测试的配置，而不是设完就不管的常量。
