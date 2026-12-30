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

选向量数据库时最容易犯的错，是拿公开的百万级无过滤基准，去推断自己带租户过滤的业务查询。公开对比通常默认无过滤、单一索引、理想参数，而真实负载里选择性高的过滤条件、删除更新和冷热分布会彻底改变结果。比较稳妥的做法是准备一份接近自己规模和分布的小样本，在同一台机器、同一份查询集上对比。

这组观察来自一个 8 核 32GB 单机测试环境，20 万条 768 维 float32 向量、1 万条查询，召回率用暴力检索算真值，并专门测了不同选择率的过滤条件；这些数字只说明差异的方向和量级，不能当成通用结论。

<!-- more -->

## 三种索引的代价模型

Milvus、Qdrant 默认都提供 HNSW，pgvector 0.6 支持 HNSW 和 IVFFlat。HNSW 的本质是多层近邻图：构建时用 `M` 控制每个节点的边数、`ef_construction` 控制候选队列大小，查询时用 `ef_search` 控制搜索宽度。它召回高、延迟稳定，但图必须常驻内存，删除通常先做标记，频繁增删后要重建或等后台合并。

IVF 系则是先对向量做聚类，查询时只扫描 `nprobe` 个簇，内存能省不少，用 PQ 或 SQ 压缩还能再降一个量级，代价是召回对训练集、`nprobe` 和查询分布很敏感，数据分布变了效果会漂。IVFFlat 还要求建索引时表里已经有足够的代表性数据，空表建出来的聚类没有意义。

pgvector 的特别之处在于索引活在 PostgreSQL 里：0.6.0 加入了 HNSW 并行构建，同时降低了构建内存和 WAL 生成，0.6.2 又修了并行构建时的锁竞争。建 HNSW 索引受 `maintenance_work_mem` 和 `max_parallel_maintenance_workers` 影响，但增量写入和索引维护仍会跟业务表抢资源，大量写入还会放大 WAL。

IVFFlat 的 `lists` 常按行数除以一千估算，查询时 `probes` 越大召回越高，而 HNSW 的 `hnsw.ef_search` 默认只有 40，调参时要显式设置。

Qdrant 用 Rust 写的分段结构，payload 索引、标量量化和二值量化做得比较顺手，标量量化把 float32 压成 int8 后内存约变为四分之一，查询时用 `rescore` 和 `oversampling` 找回精度；它的过滤式 HNSW 会把 payload 索引信息编进图里，但前提是先在空集合上建好 payload 索引再灌数据，先灌数据后建索引往往要重建 HNSW 才能获得过滤优化。

Milvus 2.3 是存算分离架构，单机版需要 etcd 和对象存储（MinIO 或兼容 S3 的服务），消息队列用内嵌的 RocksMQ，集群部署才换成 Pulsar 或 Kafka；集合按分片和段管理，HNSW、IVF 等向量索引齐全，标量索引支持数值型的 `STL_SORT` 和字符串前缀的 `TRIE`，还提供 Partition Key 做分区裁剪，功能最重也最复杂，段合并（compaction）会消耗磁盘和 CPU 并影响写入延迟。

## 过滤查询才是分水岭

如果查询永远是“全库找最相似的 10 条”，三家调好参数后的差距没有想象中大。真正拉开差距的是带条件的检索：`tenant_id = 42 AND status = 'open'`。这里有两种完全不同的执行方式。过滤后置是先用向量索引拿 Top-K 候选，再按条件过滤，选择性一高，最后可能只剩一两条甚至零条；过滤前置是先按条件筛出集合再算距离，如果筛完还有几十万条，暴力计算又太慢。

最难受的是中间选择性：过滤条件既不够严格到能直接暴力扫，又不够宽松到让 HNSW 图正常遍历。向量数据库要解决的就是把过滤信息融入图遍历、分区裁剪或倒排索引。

pgvector 0.6 还没有迭代式扫描，带高选择性 `WHERE` 的近似查询很容易返回不足 `LIMIT` 的条数。用 `ef_search=64` 查一个只占 0.5% 数据的租户时，经常只返回 1 到 3 条。可行的绕法有三种：针对大租户建带 `WHERE tenant_id = ...` 的部分索引、按租户分区或拆表、或者把 `ef_search` 提到很大并接受延迟上涨。

部分索引有个容易忽略的限制：谓词里是常量字面量，如果查询是通过预编译语句传入租户参数，规划器生成通用计划时可能匹配不上部分索引，上线前要用 `EXPLAIN` 确认实际执行计划，必要时按租户单独走字面量查询或改用分区。`hnsw.ef_search` 是会话级参数，连接池环境里 `SET` 之后要在请求结束时恢复，或者放在事务里用 `SET LOCAL`，否则下一个请求会继承一个意外的搜索宽度。

pgvector 侧的建表、索引和查询大致是这样：

```sql
CREATE TABLE kb_segments (
    seg_id     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant_id  integer NOT NULL,
    status     smallint NOT NULL DEFAULT 1,
    body       text NOT NULL,
    vec        vector(768) NOT NULL
);

-- pgvector 0.6 支持 HNSW 并行构建，先调高维护内存与并行 worker
SET maintenance_work_mem = '2GB';
SET max_parallel_maintenance_workers = 4;
CREATE INDEX idx_kb_segments_hnsw ON kb_segments
    USING hnsw (vec vector_cosine_ops)
    WITH (m = 16, ef_construction = 64);

-- 头部租户建部分 HNSW 索引；预编译传参走通用计划时可能不命中，需用 EXPLAIN 核对
CREATE INDEX idx_kb_segments_t42_open ON kb_segments
    USING hnsw (vec vector_cosine_ops)
    WHERE tenant_id = 42 AND status = 1;

-- 连接池中用事务级 SET LOCAL 控制搜索宽度，避免污染后续请求
BEGIN;
SET LOCAL hnsw.ef_search = 100;
SELECT seg_id, 1 - (vec <=> $1) AS similarity
FROM kb_segments
WHERE tenant_id = 42 AND status = 1
ORDER BY vec <=> $1
LIMIT 10;
COMMIT;
```

每个大租户一份索引、写入放大，租户数量多时只能给头部租户建，并且写入时的 HNSW 维护成本会上升。

Qdrant 的写法是把过滤条件和向量查询放在同一个请求里，服务端利用 payload 索引裁剪候选：

```python
from qdrant_client import QdrantClient, models

client = QdrantClient(url="http://127.0.0.1:6333")
client.create_collection(
    collection_name="chunks",
    vectors_config=models.VectorParams(size=768, distance=models.Distance.COSINE),
)
# 在 upsert 数据之前建立 payload 索引，过滤式 HNSW 才能利用这些索引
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

Milvus 2.3 的做法是给数值型过滤字段建 `STL_SORT` 标量索引、给字符串字段建 `TRIE` 索引，再用表达式把过滤条件下推到检索阶段；2.3 还专门优化了 HNSW 在混合检索中的数据过滤策略，避免标量过滤后剩余实体太少导致图索引失效。

多租户场景可以把租户字段设成 Partition Key，插入时按字段哈希落到固定数量的分区，查询带上该字段的等值条件后只扫描相关分区；对分区内仍需匹配的标量字段再补建相应标量索引，避免分区内逐条检查字段值。

## 在这个规模上怎么看差异

200k × 768 × 4 字节约 586 MiB 原始向量，放大到 1000 万条接近 29 GiB，还没算索引图、副本和 payload。在 20 万条这个量级把三种方案的 Recall@10 都调到 0.95 左右，差异集中在几处：

| 维度 | pgvector 0.6 HNSW | Qdrant 1.7 HNSW | Milvus 2.3 HNSW |
| --- | --- | --- | --- |
| 部署与运维 | PostgreSQL 内完成，最省事 | 单二进制容器，较简单 | 单机需 etcd 与对象存储，集群再加 Pulsar/Kafka，最重 |
| 建索引耗时 | 较慢，受 PG 内存和并行参数影响大 | 较快 | 中等 |
| 过滤查询 | 需部分索引或分区绕开 | payload 索引 + Filter，过滤式 HNSW | 标量索引 + 表达式下推，支持 Partition Key |
| 压缩与内存 | 0.6 尚无半精度类型，靠维度/分区控制 | 标量量化成熟，可配重排 | IVF_PQ、IVF_SQ8 等多种选择 |
| 一致性 | 与业务数据同事务，强一致 | 近实时，写入后可查 | 提供 Strong、Session、Bounded、Eventually 等一致性级别 |

在本例数据量和相近召回率下，三者的 p95 延迟处于几十毫秒量级，过滤条件与 payload 索引配置可能比引擎间差异更明显。建索引时应分别检查 pgvector 的内存与并行参数、Qdrant 的增量写入与段合并，以及 Milvus 的 segment、索引和资源配额，避免把部署配置差异归为查询性能差异。

删除与更新需要单独纳入压测。HNSW 对大量删除保留墓碑，Qdrant 与 Milvus 通过段合并或优化流程回收，pgvector 的索引在删除后也不会立即收缩。应比较增删后的索引体积、延迟与维护开销，避免只测写入而遗漏长期负载变化。

## 不同规模下怎么选

按规模来选，大致分三种情况。向量规模在百万以内，业务数据本来就在 PostgreSQL，对事务一致性有要求，团队不想多维护一套存储时，优先 pgvector，把过滤查询的问题处理掉，它足够撑过早期阶段。百万到千万级，过滤和 payload 条件复杂，需要独立扩缩容和较省的运维，Qdrant 是比较均衡的选择，单机可垂直扩容，需要分片时再切分布式部署。

千万级以上，或者需要存算分离下的分布式水平扩展、读写分离、多副本、Partition Key 多租户隔离以及多种索引，Milvus 更合适，但要把 etcd、对象存储、消息队列的运维成本算进项目排期。

只有几万条向量时，可将 PostgreSQL 全表扫描加 `ORDER BY embedding <=> $1` 作为基线，验证几毫秒到几十毫秒的延迟是否满足要求，再决定是否部署专用向量库。规模增长的预期应与实际过滤查询一起评估，既要避免过早增加分布式运维，也要覆盖已确定的查询约束。

## 压测里容易失真或漏测的地方

- 召回真值要用暴力检索在完整集合上算，索引结果和真值都只用同一批查询向量，否则调参调得很高只是自欺欺人。
- 别只测单一 `ef_search` 或 `nprobe`；按 0.90、0.95、0.99 三档召回分别测延迟，看看为了最后几个百分点要付多少延迟。
- 压测前把过滤条件的分布固定下来，包含一个占 90% 数据的大租户和大量占不到 1% 的小租户，两种情况的执行计划完全不同。
- 区分单线程延迟和并发吞吐：单查询几十毫秒不代表 32 并发还能维持，HNSW 查询和索引构建抢 CPU 会让尾延迟抖动，建索引时不要和业务压测混跑。
- 索引构建完成、段合并结束、缓存预热后的稳态数据才有意义；冷启动和刚写入一批数据时的延迟通常差很多。
- 备份恢复也要演练一遍，向量库的备份往往比想象中更占磁盘，恢复后索引可能需要重建，恢复时间要算进 RTO。

## 参考文档

- [Qdrant Documentation — Filtering](https://qdrant.tech/documentation/search/filtering/)
- [Milvus Documentation — HNSW](https://milvus.io/docs/hnsw.md)
- [Supabase Docs — pgvector: Embeddings and Vector Similarity](https://supabase.com/docs/guides/database/extensions/pgvector)
- [Supabase Blog — pgvector 0.6.0: 30x Faster with Parallel Index Builds](https://supabase.com/blog/pgvector-fast-builds)
- [Qdrant Blog — Filterable HNSW Without Recall Loss](https://qdrant.tech/articles/filterable-hnsw/)
