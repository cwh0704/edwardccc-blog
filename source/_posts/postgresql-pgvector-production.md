---
title: "PostgreSQL 与 pgvector 生产实践"
date: 2026-08-06 22:06:00
description: "介绍 pgvector 的 HNSW/IVFFlat 索引选择、过滤查询与迭代扫描、内存与构建参数以及备份恢复，结合 SQL 示例讨论关系数据与向量共存的边界和迁移到专用向量库的时机。"
categories:
  - 数据与存储
tags:
  - PostgreSQL
  - pgvector
cover: /img/covers/postgresql-pgvector-production.svg
---

业务已经在用 PostgreSQL，向量检索的需求又来得急，多数团队的第一反应是先评估 pgvector，把引入独立向量库往后放。在百万级向量、单机 16 核加 64GB 内存这类常见规格下，配合 HNSW 索引支撑在线检索没有问题；麻烦的是索引参数、过滤条件和内存配置只要有一项没配对，延迟和召回率就会互相打架，得不出稳定结论。

<!-- more -->

## 类型、距离与索引选择

pgvector 提供 `vector`、`halfvec`、`sparsevec` 和 `bit` 四种类型。常用距离是 L2 `<->`、余弦 `<=>` 和内积 `<#>`，0.7 之后加入了 L1 距离，以及 `bit` 类型的 Hamming、Jaccard 距离。索引主要有两种。IVFFlat 构建快、占空间小，但要求表里先有数据，按 `lists` 聚类，查询时探测 `probes` 个桶，召回率随数据分布波动；HNSW 不需要训练，可以边写边建，查询快、召回稳定，代价是构建慢、内存占用高。

维度上限跟类型绑定：HNSW 和 IVFFlat 对 `vector` 最多支持 2000 维，`halfvec` 可到 4000 维，`bit` 可到 64000 维，`sparsevec` 最多 1000 个非零元素。`halfvec` 用 16 位浮点存一半空间，常见做法是用 `bit` 或 `halfvec` 做粗召回，再用全精度向量重排，换取内存和延迟的平衡。维度由 embedding 模型决定，换模型基本意味着新列或新表、重算全量向量、重建索引，这条迁移路径最好在设计阶段就留出来。

```sql
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE knowledge_chunk (
  id          BIGSERIAL PRIMARY KEY,
  tenant_id   BIGINT NOT NULL,
  doc_id      BIGINT NOT NULL,
  status      SMALLINT NOT NULL DEFAULT 1,
  embedding   vector(1024) NOT NULL,
  content     TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_chunk_embedding ON knowledge_chunk
  USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 100);
```

HNSW 的 `m` 默认 16、`ef_construction` 默认 64，查询候选列表 `hnsw.ef_search` 默认 40。前两个参数越大，召回越好，索引构建时间和内存占用也跟着涨；`ef_search` 是查询级参数，可以按请求临时调高。上线初期先用默认值把链路跑通，再拿评测集逐项调，比一上来把参数拉满更可控。

## 过滤查询与迭代扫描

纯向量查询容易写，难的是带上条件：只在某个租户、某种状态、某个时间范围内检索。HNSW 是近似最近邻索引，PostgreSQL 执行器在很多计划里会先按索引取一批候选，再对候选应用 `WHERE` 过滤。过滤条件一严，返回的行数可能少于 `LIMIT`，甚至只剩几条；执行计划看着正常，召回率已经悄悄掉下去了。

0.8 之后提供了迭代扫描，能在初始候选不够时继续向后扫索引，直到凑够结果或触达上限。查询级可以设置 `hnsw.ef_search`、`hnsw.iterative_scan`（`off`、`relaxed_order`、`strict_order`），以及 `hnsw.max_scan_tuples`（默认 20000）和 `hnsw.scan_mem_multiplier`（默认 1，按 `work_mem` 倍数控制扫描内存）。`relaxed_order` 召回更好，结果却可能略偏离距离顺序；需要严格排序时，可以把查询包进物化 CTE 再排序：

```sql
BEGIN;
SET LOCAL hnsw.ef_search = 100;
SET LOCAL hnsw.iterative_scan = relaxed_order;
SET LOCAL work_mem = '64MB';

SELECT id, doc_id, 1 - (embedding <=> $1) AS score
FROM knowledge_chunk
WHERE tenant_id = $2
  AND status = 1
ORDER BY embedding <=> $1
LIMIT 10;
COMMIT;
```

其他手段要跟着数据形态选。过滤维度一般建组合 B-tree，有时 planner 会先走普通索引再排序；按租户或时间做分区表，可以把每个 HNSW 索引的规模压小；条件固定的查询建部分索引，例如 `... USING hnsw (embedding vector_cosine_ops) WHERE status = 1`，查询谓词必须和索引条件对得上，写完用 `EXPLAIN (ANALYZE, BUFFERS)` 确认索引真的被选中；过滤后候选集本来只有几百行时，顺序扫描精确算距离反而更快。混合检索也可以留在 SQL 里：先用 `tsvector` 全文检索取候选，再按向量距离重排，或者用 RRF 把两路排名融合，不必为此再引入一套搜索系统。

## 内存、构建与维护

HNSW 图在构建时主要放在内存里，能不能塞进 `maintenance_work_mem` 对构建速度影响很大。这个参数默认只有 64MB，图放不下时会打印 `NOTICE: hnsw graph no longer fits into maintenance_work_mem`，之后转为边落盘边构建，耗时明显变长。但也不要把服务器级的 `maintenance_work_mem` 随手调大：autovacuum 的每个 worker 也可能占用同样的额度，并发维护命令撞在一起会把内存吃光。更稳的做法是在建索引的会话里临时设置：

```sql
-- 在同一个会话中设置，只影响本次构建
SET maintenance_work_mem = '8GB';
SET max_parallel_maintenance_workers = 4; -- 默认 2，另需确认 max_parallel_workers
CREATE INDEX CONCURRENTLY idx_chunk_embedding ON knowledge_chunk
  USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 100);

-- 观察构建阶段与进度
SELECT phase, round(100.0 * blocks_done / nullif(blocks_total, 0), 1) AS pct
FROM pg_stat_progress_create_index;
```

并行构建 HNSW 会申请一块大约等于 `maintenance_work_mem` 的动态共享内存。容器里 `/dev/shm` 默认可能只有 64MB，大索引构建会因此失败或退回单进程，需要提前调大。生产上建议用 `CREATE INDEX CONCURRENTLY` 避免阻塞写入；它不能放在事务里、耗时更长，中途失败还可能留下 `indisvalid = false` 的索引，要用 `DROP INDEX CONCURRENTLY` 清掉。

参数生效方式也要分清：`shared_buffers` 只能在服务启动时生效，`ALTER SYSTEM SET` 之后执行 `pg_reload_conf()` 没有作用，必须安排重启；`max_parallel_maintenance_workers` 可以重载生效，但仍受 `max_parallel_workers` 总池限制。频繁更新和删除向量会让 HNSW 图产生碎片和膨胀，平时监控索引大小与 autovacuum 状态，必要时用 `REINDEX INDEX CONCURRENTLY` 后接 `VACUUM`。连接池也要给搜索请求单独限流，向量计算对 CPU 争抢很敏感。

## 备份、升级与拆分时机

逻辑备份 `pg_dump` 会导出表、数据和索引定义，恢复时重新构建 HNSW，数据量大时既慢又阻塞写入。更现实的是物理备份加 WAL 归档，做到时间点恢复；副本用于读扩展和故障切换。如果不得不用逻辑导出，可以只导数据，再单独并行建索引。扩展升级用 `ALTER EXTENSION vector UPDATE`，不同大版本的索引格式可能变化，升级前先在副本上验证是否需要重建索引，并确认查询结果没有回退。

什么时候该拆到独立向量库，边界比较清楚：向量规模到了数亿、更新删除非常频繁导致图难以维护、需要多租户强隔离的分片、单机内存放不下索引，或者需要大规模跨节点并行检索和专用过滤能力。数据量和过滤模式仍在单机可控范围时，继续留在 PostgreSQL 的收益很实在：事务、权限、join、备份本来就是一套系统，少一个组件就少一份一致性和同步负担。判断可以落到两点：单机索引与 `work_mem` 能否在可接受延迟内稳定支撑召回目标，以及写入更新模式是否会让图长期处于高膨胀状态。

## 参考文档

- [pgvector README — HNSW 与 IVFFlat 索引参数](https://github.com/pgvector/pgvector/blob/master/README.md)
- [PostgreSQL Documentation — Index Types](https://www.postgresql.org/docs/current/indexes-types.html)
- [PostgreSQL Documentation — Resource Consumption](https://www.postgresql.org/docs/current/runtime-config-resource.html)
- [Crunchy Data Blog — HNSW Indexes with Postgres and pgvector](https://www.crunchydata.com/blog/hnsw-indexes-with-postgres-and-pgvector)
- [AWS Database Blog — Optimize generative AI applications with pgvector indexing](https://aws.amazon.com/blogs/database/optimize-generative-ai-applications-with-pgvector-indexing-a-deep-dive-into-ivfflat-and-hnsw-techniques/)
