---
title: "向量数据库性能对比：Milvus、Qdrant 与 pgvector"
date: 2024-03-20 20:52:00
description: "在相同样本数据上比较 Milvus、Qdrant 与 pgvector 的索引、过滤查询、召回、内存和运维成本，分析过滤为何是选型分水岭，并给出不同规模下的取舍。"
categories:
  - AI 工程
tags:
  - 向量数据库
  - 性能
cover: /img/covers/vector-db-milvus-qdrant-pgvector.svg
---

选向量数据库时最容易犯的错，是拿公开的百万级无过滤基准，去推断自己带租户过滤的业务查询。我前阵子差点就按一篇对比文的结论定了方案，后来还是把三种候选拉到本地同一份数据上重跑了一遍：20 万条 768 维 float32 向量、1 万条查询，召回率用暴力检索算真值，并专门测了不同选择率的过滤条件。需要说明的是，下面的数字都来自这台 8 核 32GB 的本地示例环境，只能用来说明差异的量级和方向，不能当成通用结论。

<!-- more -->

## 三种索引的代价模型

Milvus、Qdrant 默认都提供 HNSW，pgvector 0.6 支持 HNSW 和 IVFFlat。HNSW 的本质是多层近邻图：构建时用 `M` 控制每个节点的边数、`ef_construction` 控制候选队列大小，查询时用 `ef_search` 控制搜索宽度。它召回高、延迟稳定，但图必须常驻内存，删除通常先做标记，频繁增删后要重建或等后台合并。IVF 系则是先对向量做聚类，查询时只扫描 `nprobe` 个簇，内存能省不少，用 PQ 或 SQ 压缩还能再降一个量级，代价是召回对训练集和 `nprobe` 很敏感，数据分布变了效果会漂。

pgvector 的特别之处在于索引活在 PostgreSQL 里：建 HNSW 索引受 `maintenance_work_mem` 和并行构建参数影响，0.6 支持并行建索引，但增量写入和索引维护仍会跟业务表抢资源。Qdrant 用 Rust 写的分段结构，payload 索引和标量量化做得比较顺手；Milvus 2.3 是存算分离架构，单机版也依赖 etcd 和对象存储，集合按分片和段管理，HNSW、IVF 以及多种标量索引齐全，功能最重也最复杂。

## 过滤查询才是分水岭

如果查询永远是“全库找最相似的 10 条”，三家调好参数后的差距没有想象中大。真正拉开差距的是带条件的检索：`tenant_id = 42 AND status = 'open'`。这里有两种完全不同的执行方式。过滤后置是先用向量索引拿 Top-K 候选，再按条件过滤，选择性一高，最后可能只剩一两条甚至零条；过滤前置是先按条件筛出集合再算距离，如果筛完还有几十万条，暴力计算又太慢。向量数据库要解决的是把过滤信息融入图遍历或倒排索引。

pgvector 0.6 还没有迭代式扫描，带高选择性 `WHERE` 的近似查询很容易返回不足 `LIMIT` 的条数。我本地测一个租户只占 0.5% 的数据时，`ef_search=64` 经常只返回 1 到 3 条。可行的绕法有三种：针对大租户建带 `WHERE tenant_id = ...` 的部分索引、按租户分区或拆表、或者把 `ef_search` 提到很大并接受延迟上涨。Qdrant 可以给 `tenant_id` 建 payload 索引并在搜索时带 `Filter`，Milvus 可以对低基数字段建 BITMAP 标量索引，再用表达式把过滤下推到检索阶段。选型时一定要用自己真实的过滤条件和分布去测，而不是只看无条件基准。

```sql
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE doc_chunks (
    id         bigserial PRIMARY KEY,
    tenant_id  bigint NOT NULL,
    content    text NOT NULL,
    embedding  vector(768) NOT NULL
);

-- 建索引前调大工作内存，否则 HNSW 构建容易变慢
SET maintenance_work_mem = '1GB';
SET max_parallel_maintenance_workers = 4;
CREATE INDEX idx_chunks_embedding ON doc_chunks
    USING hnsw (embedding vector_cosine_ops)
    WITH (m = 16, ef_construction = 64);

-- 注意：带高选择性过滤时，这个查询可能返回少于 10 行
SET hnsw.ef_search = 100;
SELECT id, 1 - (embedding <=> $1) AS cosine_sim
FROM doc_chunks
WHERE tenant_id = 42
ORDER BY embedding <=> $1
LIMIT 10;
```

如果确定某个大租户占了大部分数据，可以给它单独建部分索引，例如 `CREATE INDEX ... ON doc_chunks USING hnsw (embedding vector_cosine_ops) WHERE tenant_id = 42`，规划器命中部分索引后就不会被其他租户的向量稀释候选。代价是每个大租户一份索引、写入放大，租户数量多时要限制只给头部租户建。

Qdrant 的写法是把过滤条件和向量查询放在同一个请求里，服务端利用 payload 索引裁剪候选：

```python
from qdrant_client import QdrantClient, models

client = QdrantClient(url="http://127.0.0.1:6333")
client.create_collection(
    collection_name="chunks",
    vectors_config=models.VectorParams(size=768, distance=models.Distance.COSINE),
)
client.create_payload_index(
    collection_name="chunks",
    field_name="tenant_id",
    field_schema=models.PayloadSchemaType.INTEGER,
)

hits = client.search(
    collection_name="chunks",
    query_vector=[0.01] * 768,  # 示例向量，实际用 embedding 模型生成
    query_filter=models.Filter(
        must=[models.FieldCondition(key="tenant_id", match=models.MatchValue(value=42))]
    ),
    limit=10,
)
```

## 本地对比结果怎么读

200k × 768 × 4 字节约 586 MiB 原始向量，放大到 1000 万条接近 29 GiB，还没算索引图、副本和 payload。本地把三种方案的 Recall@10 都调到 0.95 左右后，我观察到的差异大致是这样的：

| 维度 | pgvector 0.6 HNSW | Qdrant 1.7 HNSW | Milvus 2.3 HNSW |
| --- | --- | --- | --- |
| 部署与运维 | PostgreSQL 内完成，最省事 | 单二进制容器，较简单 | 依赖 etcd、对象存储、消息队列，最重 |
| 建索引耗时 | 较慢，受 PG 参数影响大 | 较快 | 中等 |
| 过滤查询 | 需部分索引或分区绕开 | payload 索引 + Filter，较自然 | 标量索引 + 表达式下推 |
| 压缩与内存 | 0.6 尚无半精度类型，靠维度/分区控制 | 标量量化成熟，可配重排 | IVF_PQ、IVF_SQ8 等多种选择 |
| 一致性 | 与业务数据同事务，强一致 | 近实时，写入后可查 | 提供多种一致性级别 |

在同一台机器上，三者的 p95 延迟都落在几十毫秒量级，差距远小于“过滤条件写错”带来的差距。建索引那一步 pgvector 明显更吃内存和参数，Qdrant 的增量写入和删除合并体验最好，Milvus 最麻烦的是把集群跑起来以及调好 segment、索引和资源配额。另一个容易被忽略的点是删除和更新：HNSW 对大量删除要留墓碑，Qdrant 和 Milvus 都有段合并或优化流程，压测时只测写入不测删除，很容易在上线两周后被真实流量打脸。

## 不同规模下怎么选

我的判断标准比较朴素：

- 向量规模在百万以内，业务数据本来就在 PostgreSQL，对事务一致性有要求，团队不想多维护一套存储：优先 pgvector。把过滤查询的坑处理掉，它足够撑过早期阶段。
- 百万到千万级，过滤和 payload 条件复杂，需要独立扩缩容和较省的运维：Qdrant 是比较均衡的选择，单机可垂直扩容，需要分片时再切分布式部署。
- 千万级以上，或者同时需要稠密、稀疏、多向量混合检索，需要多副本和多种索引：Milvus 更合适，但要把 etcd、对象存储、消息队列的运维成本算进项目排期。

如果真的只有几万条向量，直接用 PostgreSQL 全表扫描加 `ORDER BY embedding <=> $1` 有时也有几毫秒到几十毫秒，根本不用上专门的向量库。数据库选型最怕为了“以后可能变大”提前背上复杂架构，也怕为了省事忽略已经确定会出现的过滤查询。

## 压测时的几个坑

第一，召回真值一定要用暴力检索在完整集合上算，索引结果和真值都只用同一批查询向量，否则调参调得很高只是自欺欺人。第二，别只测单一 `ef_search`；应按 0.90、0.95、0.99 三档召回分别测延迟，看看为了最后几个百分点要付多少延迟。第三，压测前把过滤条件的分布固定下来，包含一个占 90% 数据的大租户和大量占不到 1% 的小租户，两种情况的执行计划完全不同。第四，索引构建和查询争取在同一台机器之外不要混跑，pgvector 建索引时业务写入、Milvus 的 compaction 都会让延迟抖动。最后，备份恢复也要演练一遍，向量库的备份往往比想象中更占磁盘。
