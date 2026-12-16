---
title: "向量数据库入门：Milvus 与 pgvector"
date: 2023-05-09 23:19:00
description: "从向量索引与距离度量讲起，对比 Milvus 2.x 与 pgvector 0.4.x 的架构、部署成本、过滤与事务能力，给出不同数据规模下的选型判断和常见使用误区。"
categories:
  - AI 工程
tags:
  - 向量数据库
  - Milvus
cover: /img/covers/vector-database-milvus-pgvector.svg
---

给内部文档问答搭原型时，最省事的做法是把几千条向量放进内存用 numpy 算余弦相似度，进程重启丢数据也能凑合。文档量和并发一上来，暴力扫描的延迟就无法接受，这时才需要向量数据库：要么把向量放进现有的 PostgreSQL，要么单独部署 Milvus。常见说法把选择简化成“小数据 pgvector、大数据 Milvus”，实际影响更大的是过滤能力、事务语义、运维成本和后续迁移代价。

先把检索的基本概念和两个系统的边界摆清楚。

<!-- more -->

## 索引与距离度量：recall 和延迟在换什么

精确检索要拿查询向量和库里的每条向量算一次距离，复杂度随数据量线性增长。近似最近邻（ANN）索引用少量召回损失换取数量级的速度提升，常见有三类：

- IVF 系列：先用 k-means 把向量聚成 `nlist` 个簇（或叫 list），查询时只探测其中 `nprobe` 个簇。`nprobe` 越大召回越高；建索引前需要训练，数据分布变化或数据量远小于预期时质量会下降。IVF_SQ8、IVF_PQ 还会对向量做量化压缩，省内存但多一层精度损失。
- HNSW：多层可导航小世界图，查询从顶层贪心下降到下层。构建参数 `M` 决定每个节点的边数，`efConstruction` 影响构图质量，查询参数 `ef` 控制候选队列大小。延迟和召回在多数数据上比较稳，代价是内存占用大、构建慢，增量插入也要维护图结构。
- 平铺索引：不做近似，直接扫描，数据量小时最准确，也常用来评估 ANN 的召回率。

距离度量必须和 Embedding 模型的训练方式一致，常见的是欧氏距离 L2、内积 IP 和余弦相似度 COSINE。向量已经归一化时，内积和余弦的排序等价，但索引声明的 metric、查询时传的 metric 和代码里对分数方向的解释必须统一：Milvus 建索引和搜索的 `metric_type` 要一致；pgvector 里索引的操作符类要和查询使用的距离操作符匹配，余弦检索用 `vector_cosine_ops` 配 `<=>`，否则索引用不上。很多人遇到“建了索引还是慢”或者“分数方向反了”，根源都在这里。

## Milvus 2.x：计算存储分离的专用集群

Milvus 2.2 的架构把职责拆得很开：接入层（proxy）接收请求；协调层管理元数据和调度；查询节点负责加载段并执行搜索；数据节点负责写入日志并持久化；索引节点异步构建索引。元数据存在 etcd，数据文件和索引文件放在 MinIO/S3 这类对象存储，集群模式的消息队列用 Pulsar 或 Kafka，单机模式内置轻量消息队列，一台机器也能跑起来。

这个架构带来两个直接影响使用习惯的特性。数据写入后先进入 growing segment，驻留内存并支持暴力搜索，落盘封存成 sealed segment 之后才会异步建索引，所以刚写入的数据能否马上搜到，取决于一致性级别和 flush、加载状态。集合还必须先 `load` 到查询节点内存才能搜索，加载时间和内存占用要提前规划，用完记得 `release`。

```python
from pymilvus import connections, Collection, CollectionSchema, FieldSchema, DataType

connections.connect(host="127.0.0.1", port="19530")

fields = [
    FieldSchema(name="id", dtype=DataType.INT64, is_primary=True, auto_id=False),
    FieldSchema(name="tenant_id", dtype=DataType.INT64),
    FieldSchema(name="embedding", dtype=DataType.FLOAT_VECTOR, dim=768),
]
schema = CollectionSchema(fields, description="document chunks")
collection = Collection("doc_chunks", schema)
collection.create_index("embedding", {
    "index_type": "HNSW",
    "metric_type": "IP",
    "params": {"M": 16, "efConstruction": 200},
})
collection.load()
# 这里用常量向量只是演示字段结构，真实数据由 Embedding 模型生成
collection.insert([[1, 2], [1001, 1001], [[0.1] * 768, [0.2] * 768]])
collection.flush()
result = collection.search(
    data=[[0.15] * 768],
    anns_field="embedding",
    param={"metric_type": "IP", "params": {"ef": 64}},
    limit=5,
    expr="tenant_id == 1001",
    output_fields=["tenant_id"],
)
```

Milvus 的过滤通过表达式完成，`tenant_id == 1001` 会和向量检索一起评估；租户隔离要求强时，常见做法是按租户建 partition，把过滤和裁剪交给分区，但 2.2 版本里单个 collection 的 partition 上限是 4096，而且每个 partition 都会带来独立的小 segment、索引和内存开销，租户数量很多时按租户一分区并不划算，更现实的是保留过滤表达式、给标量字段建好索引，或者按租户拆成多个 collection。写语义偏“日志追加”：没有跨行事务，更新靠 upsert 覆盖主键，删除先打标记，等压缩阶段再清理。默认的 Bounded 一致性允许搜索看到略落后的数据，对“刚写完立刻查不到”敏感的业务要切到 Session 或 Strong，并接受相应延迟。索引只在 sealed segment 上构建，频繁手动 flush 会制造大量小段，写入端应该攒批提交，让后台合并和索引构建更高效。

## pgvector：把向量当成关系表的一列

pgvector 是 PostgreSQL 扩展，安装后新增 `vector(n)` 类型，向量就是普通表的一列，参与 SQL 过滤、连接、事务和权限体系。当前 0.4.x 版本的近似索引只有 ivfflat 一种，HNSW 还没有发布；在中小规模、过滤维度多的场景下已经够用。

```sql
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE doc_chunks (
  id bigserial PRIMARY KEY,
  tenant_id bigint NOT NULL,
  content text NOT NULL,
  embedding vector(768) NOT NULL
);

-- ivfflat 建索引时要用已有数据训练聚类中心，先灌一批数据再建索引
CREATE INDEX idx_chunks_embedding ON doc_chunks
USING ivfflat (embedding vector_cosine_ops)
WITH (lists = 100);

SET ivfflat.probes = 10;

-- $1 是应用传入的查询向量，实际使用中通过预编译参数绑定
SELECT id, content, 1 - (embedding <=> $1::vector) AS score
FROM doc_chunks
WHERE tenant_id = 1001
ORDER BY embedding <=> $1::vector
LIMIT 5;
```

`lists` 默认 100，一个常见起点是百万行以内按 `rows / 1000`、更大的表按 `sqrt(rows)` 来设；`probes` 默认是 1，调大能提高召回但扫描的 list 更多、延迟更高，可以先从 `lists / 10` 或 `sqrt(lists)` 试起，单条查询还可以用 `SET LOCAL ivfflat.probes` 临时覆盖。ivfflat 先选离查询最近的若干个 list 再扫里面的向量，数据太少时建索引、或者 lists 相对数据量太大，会出现“加了索引反而查不全”的情况，通常要删掉索引等数据够了再重建。

pgvector 的优势很明确：不用新增组件，备份就是普通的 `pg_dump` 或物理备份，事务和唯一约束直接可用，向量检索还能和业务表 JOIN 做权限校验、去重、按时间过滤。团队已经熟悉 PostgreSQL 时，额外运维成本很低。

边界也很硬。向量直接存在表的行里，表大小随行数乘以维度线性增长，ivfflat 索引除了聚类中心还会存一份向量条目，数据量上来后磁盘和内存压力都不小，单机纵向扩容总有上限。建索引的 k-means 阶段受 `maintenance_work_mem` 限制，设得太小会明显变慢。更隐蔽的是过滤和 ANN 的相互作用：上面的 SQL 带 `WHERE tenant_id = 1001`，优化器可能先走 ivfflat 索引取最近若干候选行，再按租户过滤，如果该租户数据占比很低，最终可能返回不足 5 条；0.4.x 没有在索引扫描层补足结果的机制，常见绕法是给大租户建带 `WHERE tenant_id = ...` 的部分索引、按租户分区，或者加大 LIMIT 后再过滤并接受召回损失。向量维度和向量类型在定义列时固定，0.4.x 的索引最多支持 2000 维，换 Embedding 模型导致维度变化时，需要新增列或新表回填，不能原地 `ALTER`。

## 怎么选：按约束排序而不是按数据量拍脑袋

| 维度 | pgvector 0.4.x | Milvus 2.x |
| --- | --- | --- |
| 部署成本 | 一个扩展，复用现有 PG | 独立集群，etcd、对象存储、消息队列、协调节点 |
| 事务与关联查询 | 完整 SQL 事务、JOIN、外键 | 无跨行事务，关联需应用层拼接 |
| 弹性扩展 | 单机为主，读写分离有限 | 查询、索引、数据节点可分别横向扩展 |
| 一致性 | 与事务一致，写完即可查 | 可调一致性级别，默认 Bounded 有轻微延迟 |
| 索引选项 | ivfflat（0.4.x） | 多种 IVF 变体、HNSW、量化压缩等 |
| 适合规模 | 百万级以内通常顺手 | 千万到亿级、写入量大或需要独立扩缩容 |

更实际的建议是先用 pgvector 起步：数据量在百万级以内、过滤维度多、团队不想多维护一套分布式系统时，它足够撑起第一版产品。把向量访问收敛到一个接口后面，例如 `VectorStore` 的 `upsert/search/delete`，等到出现这些信号再迁 Milvus：单表或索引膨胀导致内存吃紧、写入吞吐拖慢主库、需要按向量规模独立扩容，或者业务上必须用磁盘索引和多副本分片。

无论选哪个，两个基础工作都别省：一是维护向量和源数据的一致，文档更新、删除时按主键覆盖或删除对应向量，并记录 Embedding 模型版本；二是留一套离线评估集，定期计算 recall@k 和延迟分布，索引参数以及 `probes`、`ef` 这类查询参数都应该通过评估集确定，而不是上线后临时拍一个值。

## 参考文档

- [Milvus Documentation — IVF_FLAT Index](https://milvus.io/docs/ivf-flat.md)
- [Milvus Documentation — Consistency](https://milvus.io/docs/consistency.md)
- [Milvus Documentation — Data Processing](https://milvus.io/docs/data_processing.md)
- [pgvector v0.4.0 README — IVFFlat and Vector Operators](https://github.com/pgvector/pgvector/blob/v0.4.0/README.md)
- [Zilliz Blog — Milvus Support for Multiple Index Types](https://zilliz.com/blog/Milvus-Index-Types-Supported)
