---
title: "向量数据库入门：Milvus 与 pgvector"
date: 2023-05-09 23:19:00
description: "从向量索引与距离度量讲起，对比 Milvus 与 pgvector 的架构、部署成本、过滤与事务能力，给出不同数据规模下的选型判断和常见使用误区。"
categories:
  - AI 工程
tags:
  - 向量数据库
  - Milvus
cover: /img/covers/vector-database-milvus-pgvector.svg
---

给一个内部文档问答做原型时，最省事的做法是把几千条向量放进内存用 numpy 算余弦相似度，进程一重启数据没了，再加个持久化也能凑合。但文档量和并发一上来，暴力扫描的延迟就不可接受了，这时候才需要真正的向量数据库：要么把向量塞进现有的 PostgreSQL，要么单独部署 Milvus。这两个选择在 2023 年的讨论里经常被简化成“小数据 pgvector、大数据 Milvus”，实际要考虑的维度更多的是过滤能力、事务、运维成本和一致性语义。

先把向量检索的基本概念摆清楚，再看两条技术路线，选择会清晰很多。

<!-- more -->

## 索引与距离度量：先搞懂 recall 和延迟在换什么

精确的向量检索就是拿查询向量和库里的每条向量算一次距离，复杂度随数据量线性增长。近似最近邻（ANN）索引用少量召回损失换取数量级的速度提升，主流有几类：

- IVF 系列：先用 k-means 把向量聚成 `nlist` 个簇，查询时只探测其中 `nprobe` 个簇。`nprobe` 越大召回越高；建索引前需要训练，数据分布变化后质量会下降。IVF_SQ8、IVF_PQ 还会对向量做量化压缩，用内存换精度。
- HNSW：多层可导航小世界图，查询从顶层贪心下降到下层。构建参数 `M`（节点边数）和 `efConstruction`，查询参数 `ef`（候选队列大小）。延迟和召回通常比 IVF 更稳，代价是内存占用大、构建慢、增量插入也需要维护图结构。
- 平铺索引：不做近似，直接扫描，数据量小时最准确，也是评估 ANN 召回率的基准。

距离度量必须和 Embedding 模型的训练方式一致。常见的有欧氏距离 L2、内积 IP 和余弦相似度 COSINE。如果向量已经归一化，内积和余弦单调等价，但索引声明的 metric、查询时用的 metric 和代码里算出来的分数解释必须统一：在 Milvus 里搜索的 `metric_type` 要和建索引时一致；在 pgvector 里，索引的操作符类要和查询使用的距离操作符匹配，否则索引不会被用上。很多人遇到“建了索引还是慢”或者“分数方向反了”，根源都在这里。

## Milvus 2.x：计算存储分离的专用集群

Milvus 2.x 的架构把职责拆得很开：接入层（proxy）接收请求；协调层管理元数据和调度；查询节点负责加载段并执行搜索；数据节点负责写入日志并持久化；索引节点异步构建索引。元数据存在 etcd，数据文件和索引文件放在 MinIO/S3 这类对象存储，消息队列在集群模式用 Pulsar 或 Kafka，单机模式内置轻量消息队列，一台机器就能跑起来。

这个架构带来两个直接影响使用习惯的特性。第一是数据写入后先进入 growing segment，驻留内存并支持暴力搜索，落盘、封存成 sealed segment 之后才会异步建索引；所以刚写入的数据能否马上搜到，取决于一致性级别配置和 flush/加载状态。第二是集合必须先 `load` 到查询节点内存才能搜索，加载时间和内存占用要提前规划。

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

Milvus 的过滤通过表达式完成，`tenant_id == 1001` 会和向量检索一起评估；如果租户隔离要求强且数据量大，更常见的做法是按租户建 partition，把过滤和裁剪交给分区。需要留意的是 Milvus 的写语义偏“日志追加”：没有跨行事务，更新靠 upsert 覆盖主键，删除是打标记等压缩阶段清理；默认的 Bounded 一致性允许搜索看到略落后的数据，对“刚写完立刻按 id 查不到”敏感的业务要选 Session 或 Strong 一致性，并为此付出延迟。

## pgvector：把向量当成关系表的一列

pgvector 是 PostgreSQL 扩展，安装后新增 `vector(n)` 类型，向量就是普通表的一列，参与 SQL 过滤、连接、事务和权限体系。它的 0.4.x 版本已经同时支持 ivfflat 和 hnsw 两种索引，中小规模下足够使用：

```sql
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE doc_chunks (
  id bigserial PRIMARY KEY,
  tenant_id bigint NOT NULL,
  content text NOT NULL,
  embedding vector(768) NOT NULL
);

-- 余弦距离使用 vector_cosine_ops，查询时也必须使用 <=> 操作符
CREATE INDEX idx_chunks_embedding ON doc_chunks
USING hnsw (embedding vector_cosine_ops)
WITH (m = 16, ef_construction = 64);

SET hnsw.ef_search = 64;

-- $1 是应用传入的查询向量，实际使用中通过预编译参数绑定
SELECT id, content, 1 - (embedding <=> $1::vector) AS score
FROM doc_chunks
WHERE tenant_id = 1001
ORDER BY embedding <=> $1::vector
LIMIT 5;
```

pgvector 的优势很明确：不用新增组件，备份就是普通的 `pg_dump` 或物理备份，事务和唯一约束直接可用，向量检索还能和业务表 JOIN 做权限校验、去重、按时间过滤。如果团队已经熟悉 PostgreSQL，运维成本几乎为零。

但它的边界也很硬。ANN 索引是在内存里构建和访问的，HNSW 索引体积会随行数和维度膨胀，单机纵向扩容总有上限；建索引期间受 `maintenance_work_mem` 限制，数据量大时要预留足够内存，部分索引场景甚至需要调大后重建。更隐蔽的是过滤和 ANN 的相互作用：上面的 SQL 带 `WHERE tenant_id = 1001`，优化器可能先用 HNSW 取出最近的若干行再按租户过滤，如果该租户数据占比很低，可能返回不足 5 条。0.4.x 还没有迭代式索引扫描，常见绕法是给大租户建带 `WHERE tenant_id = ...` 的部分索引、按租户分区，或者加大 `LIMIT` 后再过滤，并接受召回损失。向量维度在定义列时就固定，0.4.x 的索引对维度也有上限，换 Embedding 模型维度变化时需要新增列或新表回填，不能原地 `ALTER`。

## 怎么选：按约束排序而不是按数据量拍脑袋

| 维度 | pgvector | Milvus 2.x |
| --- | --- | --- |
| 部署成本 | 一个扩展，复用现有 PG | 独立集群，etcd、对象存储、消息队列、协调节点 |
| 事务与关联查询 | 完整 SQL 事务、JOIN、外键 | 无跨行事务，关联需应用层拼接 |
| 弹性扩展 | 单机为主，读写分离有限 | 查询、索引、数据节点可分别横向扩展 |
| 一致性 | 与事务一致，写完即可查 | 可调一致性级别，默认有轻微延迟 |
| 索引丰富度 | ivfflat、hnsw | 多种 IVF 变体、HNSW、量化压缩等 |
| 适合规模 | 百万级以内通常顺手 | 千万到亿级、写入量大或需要独立扩缩容 |

我的建议是先用 pgvector 起步，数据量在百万级以内、过滤维度多、团队不想多维护一套分布式系统时，它足够撑起第一版产品。把向量访问收敛到一个接口后面，例如 `VectorStore` 的 `upsert/search/delete`，等到出现这些信号再迁 Milvus：单表或索引膨胀导致内存吃紧、写入吞吐拖慢主库、需要按向量规模独立扩容、或者业务上必须使用磁盘索引和多副本分片。

无论选哪个，两个基础工作都别省：一是维护向量和源数据的一致，文档更新、删除时要按主键覆盖或删除对应向量，记录 Embedding 模型版本；二是留一套离线评估集，定期计算 recall@k 和延迟分布，索引参数和 `ef` 这类查询参数都应该通过评估集确定，而不是上线后临时拍一个值。
