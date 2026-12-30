---
title: "向量索引的增量更新与删除一致性"
date: 2026-12-05 21:10:00
description: "讨论向量索引在数据变更下的增量更新与删除一致性，涵盖 CDC/Outbox 链路、幂等 upsert、墓碑与 compaction、过滤查询、模型升级及召回核对。"
categories:
  - 数据与存储
tags:
  - 向量检索
  - 向量数据库
  - 数据一致性
cover: /img/covers/vector-index-incremental-updates.svg
---

文档改了几个分块、下架了一篇公告，检索结果仍能翻出已删除的段落，或者新内容要等几分钟才出现。向量索引是派生数据，源库到索引之间隔着消息队列、批处理和后台合并，任何一段没有对齐，都会以答案过期、返回不足 `LIMIT` 或召回率下滑的形式暴露。

<!-- more -->

## 从源库到向量库的变更链路

业务表和向量库分属两个系统，在请求线程里依次写入都会留下缺口：先提交数据库再调向量库，中途超时漏掉索引；先写向量库再提交事务，回滚后出现源库不存在的幽灵数据。事务性 Outbox 把待重建的文档 ID 写进同一事务，再由 worker 轮询或 CDC 读取 WAL 投递。

Debezium 的 Outbox Event Router 约定 `id`、`aggregatetype`、`aggregateid`、`type`、`payload` 等列，以 `id` 去重、`aggregateid` 作消息 key 让同一文档有序。PostgreSQL 逻辑解码需 `wal_level=logical`，`pgoutput` 从 10 起内置；复制槽停摆时仍保留 WAL，需监控落后量并设置 `max_slot_wal_keep_size`。

轮询方案用 `FOR UPDATE SKIP LOCKED` 分批领取。

```sql
CREATE TABLE embedding_outbox (
  id bigserial PRIMARY KEY, doc_id bigint NOT NULL,
  op text NOT NULL CHECK (op IN ('upsert', 'delete')),
  doc_version bigint NOT NULL,
  claimed_at timestamptz, completed_at timestamptz
);

WITH claimed AS (
  SELECT id FROM embedding_outbox
  WHERE completed_at IS NULL
    AND (claimed_at IS NULL OR claimed_at < now() - interval '5 minutes')
  ORDER BY id LIMIT 32 FOR UPDATE SKIP LOCKED
)
UPDATE embedding_outbox o SET claimed_at = now()
FROM claimed c WHERE o.id = c.id
RETURNING o.id, o.doc_id, o.op, o.doc_version;
```

## 幂等 upsert 与乱序事件

队列和 CDC 多为至少一次投递，重试会让同一事件反复出现，只有 ID 确定时 upsert 才幂等。分块 ID 用 `uuid5` 由租户、文档 ID、分块器版本和分块序号生成：从内容哈希派生会让编辑后留下旧分块，随机 UUID 会在重试时写出重复向量。文档更新时先比对分块哈希，未变化的分块沿用旧向量。

旧事件后到会把新内容覆盖回去。给消息带上递增的 `doc_version`，按文档 ID 分区或加锁保证单写者，写入前比较版本并跳过更旧的事件。Qdrant 集群可用 `ordering=strong` 由 leader 串行写入，故障时写入不可用；`wait=true` 决定接口何时返回完成，Python、TypeScript、.NET、Java 客户端默认开启，REST、Go、Rust 默认只拿到 `acknowledged`。

```python
import uuid
from qdrant_client import QdrantClient, models

client = QdrantClient(url="http://127.0.0.1:6333")

def upsert_chunks(tenant, doc_id, ver, chunker, chunks, embed):
    pts = [models.PointStruct(
        id=str(uuid.uuid5(uuid.NAMESPACE_URL, f"{tenant}:{doc_id}:{chunker}:{i}")),
        vector=embed(t), payload={"doc_id": doc_id, "doc_version": ver})
        for i, t in enumerate(chunks)]
    client.upsert(collection_name="chunks", points=pts, wait=True)
```

写完新分块后，按 `doc_id` 与 `doc_version < ver` 过滤删除旧分块。

## 删除、墓碑与 compaction 的差异

主流 ANN 索引很少在删除时原地摘除节点，先记录删除并让查询跳过，再由后台任务重写段或合并：

- pgvector 的 `DELETE` 留下堆表死元组，HNSW 仍会返回这些 TID，由堆可见性检查丢弃。VACUUM 清理索引要重写受影响的邻居表，建议先 `REINDEX INDEX CONCURRENTLY` 再 `VACUUM`。
- Qdrant 在 segment 内标记删除，vacuum 优化器在删除比例超过 `deleted_threshold`（默认 0.2）且点数不少于 `vacuum_min_vector_number`（默认 1000）时重写该段。不带 `wait=true` 时只是预写日志确认。
- Milvus 的删除写入 delta log，查询时按主键生成过滤位图；段删除比例超过 0.2 或满足小段合并时触发 compaction，空间要等 GC 回收。默认一致性级别是 bounded staleness，删除可能滞后数秒可见，敏感操作应显式用 strong 或 session。
- Elasticsearch 与 Lucene 把更新实现为删除旧文档再索引新文档，删除位保存在 live docs 位图里，段合并时清理。`_forcemerge` 的 `only_expunge_deletes=true` 只处理删除比例超过 `index.merge.policy.expunge_deletes_allowed`（默认 10%）的段，文档提醒只对只读索引执行，否则会生成超过 5GB 的大段。

批量删除后在低峰期重写，观察 `pg_stat_user_tables.n_dead_tup`、索引大小和 compaction 队列。

```sql
REINDEX INDEX CONCURRENTLY idx_chunk_embedding;
VACUUM (ANALYZE) knowledge_chunk;

BEGIN;
SET LOCAL hnsw.ef_search = 100;
SET LOCAL hnsw.max_scan_tuples = 40000;
SET LOCAL hnsw.iterative_scan = relaxed_order;
SELECT id, content FROM knowledge_chunk
WHERE tenant_id = $2
ORDER BY embedding <=> $1
LIMIT 10;
COMMIT;
```

## 过滤查询遇到墓碑和旧段

带条件的检索会叠加两个问题：候选不够，墓碑又占名额。pgvector 在过滤严格或刚删除后可能返回少于 `LIMIT` 的行；0.8.0 起的迭代索引扫描会在初始候选不足时继续沿图搜索，直到凑够结果或触及 `hnsw.max_scan_tuples`（默认 20000）和 `work_mem * hnsw.scan_mem_multiplier` 的限制，默认关闭，需在事务里设置 `hnsw.iterative_scan`。

`relaxed_order` 召回更好但顺序可能略偏，需要严格排序时用物化 CTE 包一层。过滤选择性高时，按租户分区或建部分索引更划算。

Qdrant 的过滤和删除标记都会减少可返回的点；新写入进入没有 HNSW 的可追加段，优化器跟不上时还要扫描未索引段，`prevent_unoptimized` 或 `indexed_only` 可挡住未索引数据，代价是新内容延迟可见。Milvus 在 sealed segment 上结合 delta log 位图过滤，一致性级别决定刚删除的数据能否被看到，删除确认可单独用 strong。

Elasticsearch 的 kNN 应把条件放进 `knn.filter`；Lucene 在单段过滤后文档数不超过 `num_candidates` 时退化为暴力扫描。

先看返回条数是否等于 `limit`，再看同一过滤集在删除前后的延迟与首名分数；条数不足多半是墓碑或未合并段，延迟突升常来自 compaction 或 vacuum。

## 模型升级：版本化、双读与回滚

换 embedding 模型无法在旧向量上增量修改。两个模型维度相同也不可比，混用会让检索结果变成噪声。pgvector 可增加 `embedding_v2` 列并用 `CREATE INDEX CONCURRENTLY` 建索引，维度超过 2000 时改用 `halfvec`（HNSW 上限 4000 维，`vector` 上限 2000 维）；Qdrant 可新建集合做蓝绿迁移，或用命名向量同时保存新旧向量。

蓝绿方案先建新集合，worker 对每条 upsert 双写，后台 scroll 重新嵌入历史数据，完成后切换别名并保留双写作为回滚窗口。Qdrant 迁移教程指出蓝绿方案只覆盖纯 upsert，删除和部分更新在回填期间要暂停，或给回填加版本与墓碑判断。命名向量需要 1.18 及以上版本且集合已启用多向量，回填期间更新和删除同样要暂停。

pgvector 同样加版本列：双写两列、按 `doc_version` 分批回填、用评测集比较结果、切换读路径，旧列和索引保留数天。回填与实时写入并行时，更新语句要带条件，只更新 `doc_version <= excluded.doc_version` 的行；删除可先写墓碑或抬高水位，回填只处理水位前的快照。查询模型和索引版本必须同时切换，只切一边召回率会跌到接近零。

## 删除确认与召回漂移核对

合规删除要确认的不只是搜索不到，还包括按 ID 取回、带过滤枚举、副本、缓存、备份和快照。向量库的墓碑在 compaction 前仍占磁盘，Milvus 要等 compaction 与 GC 清掉逻辑删除的数据，pgvector 要等 `VACUUM` 清掉死元组，有快照的还要检查快照是否仍引用旧段。应用侧记录删除回执的 `doc_id`，在各副本按 ID 和内容哈希抽查，并核对租户维度的数量差。

核对任务分两类：对账按租户和来源比较源表与向量库的文档数、分块数、最新 `doc_version` 和内容哈希，找出漏索引、孤儿点和版本落后；运行指标查 outbox 深度、复制槽落后、同步延迟和段删除比例。删除或批量更新后，用固定查询集统计 `Recall@k`、返回不足 k 条的比例、结果中已删 ID 或过期版本的比例，并按存活文档重算真值。排名漂移通常先出现在刚更新的租户和文档上，按这两类切片看更容易定位。

## 参考文档

- [pgvector v0.8.7 README — HNSW 索引、迭代扫描与 Vacuuming](https://github.com/pgvector/pgvector/blob/v0.8.7/README.md)
- [Qdrant Documentation — Optimizer](https://qdrant.tech/documentation/ops-optimization/optimizer/)
- [Milvus Documentation — Consistency](https://milvus.io/docs/consistency.md)
- [Elasticsearch 8.19 Reference — Force merge API](https://www.elastic.co/guide/en/elasticsearch/reference/8.19/indices-forcemerge.html)
- [Debezium Documentation — Outbox Event Router](https://debezium.io/documentation/reference/stable/transformations/outbox-event-router.html)
- [Dang Giang — The Write Path of Vector Databases: Insert Cost, Unindexed Data, Deletes and Consistency](https://dangvngiang.dev/blog/the-write-path-of-vector-databases-insert-cost-unindexed-data-deletes-and-consistency)
