---
title: "PostgreSQL 与 pgvector 生产实践"
date: 2026-08-06 22:06:00
description: "介绍 pgvector 的索引选择、过滤查询与迭代扫描、内存参数和备份恢复，结合 SQL 示例讨论关系数据与向量共存的边界及迁移到专用向量库的时机。"
categories:
  - 数据与存储
tags:
  - PostgreSQL
  - pgvector
cover: /img/covers/postgresql-pgvector-production.svg
---

业务已经在用 PostgreSQL，向量检索需求来得又急，最省事的判断是先评估 pgvector 而不是立刻引入独立向量数据库。按本地示例环境压测，百万级向量、单机 16 核加 64GB 内存的 PostgreSQL 配合 HNSW 索引可以支撑在线检索；但索引参数、过滤条件和内存配置只要有一项没配对，延迟和召回率就会给出互相矛盾的结论。

<!-- more -->

## 索引类型与版本能力

pgvector 提供 `vector`、`halfvec`、`sparsevec` 等类型，常用距离包括 L2 `<->`、余弦 `<=>` 和内积 `<#>`。索引主要有两种：IVFFlat 构建快、占空间小，但需要先有数据并调整 lists 与 probes，召回随数据分布变化；HNSW 查询快、召回稳定，代价是构建慢、内存占用高。较新版本里 HNSW 的迭代扫描改善了带过滤条件时召回不足的问题，生产上应确认扩展版本足够新。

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

维度要结合 embedding 模型固定下来，修改维度和换模型意味着全量重算和重建索引。`m` 和 `ef_construction` 越大召回越好，但索引构建时间与内存同步增长，一开始不必追高，先用默认值上线再按评测集调。

## 过滤查询是最容易出问题的地方

纯向量查询容易，难的是「只在某租户、某状态、某时间范围内检索」。HNSW 是近似最近邻索引，如果在遍历图之后再过滤，过滤条件一严，返回数量可能不够，甚至少于 top-k。post-filter 模式下用户看到的召回率下降，查询计划却一切正常，很难发现。

常见解决方式有几种：给高频过滤维度建 B-tree 或组合索引，配合迭代扫描让引擎继续向后找；用分区表按租户或时间切分，缩小每个 HNSW 索引的规模；对固定条件建部分索引；或者在过滤后候选集本来就很少时直接走顺序扫描做精确计算。查询级可以设置 `hnsw.ef_search` 和迭代扫描参数：

```sql
BEGIN;
SET LOCAL hnsw.ef_search = 100;
SET LOCAL hnsw.iterative_scan = relaxed_order;

SELECT id, doc_id, 1 - (embedding <=> $1) AS score
FROM knowledge_chunk
WHERE tenant_id = $2
  AND status = 1
ORDER BY embedding <=> $1
LIMIT 10;
COMMIT;
```

部分索引在条件固定时更省内存，例如 `CREATE INDEX ... USING hnsw (embedding vector_cosine_ops) WHERE status = 1`。但 planner 只有在查询条件能匹配谓词时才用它，写完要用 `EXPLAIN` 确认。混合检索可以先用全文索引 `tsvector` 取候选，再按向量相似度重排，或者做 RRF 融合，SQL 完全能表达，不必为此再引入一套搜索系统。

## 内存参数与索引构建

HNSW 索引常驻内存才够快，索引大小约为向量数据本身加上图结构开销，评估节点内存时要把 `shared_buffers`、连接工作内存和索引一起算。构建索引很吃内存，临时调大 `maintenance_work_mem` 并允许并行维护 worker，能明显缩短构建时间；数据量大时建议低峰期构建，避免影响在线查询。

```sql
ALTER SYSTEM SET shared_buffers = '16GB';
ALTER SYSTEM SET maintenance_work_mem = '4GB';
ALTER SYSTEM SET max_parallel_maintenance_workers = 4;
SELECT pg_reload_conf();

-- 重建索引并观察进度
REINDEX INDEX CONCURRENTLY idx_chunk_embedding;
```

`REINDEX CONCURRENTLY` 对在线服务更友好，但耗时会变长，并占用额外磁盘和 CPU。频繁更新和删除向量会造成 HNSW 图碎片，引发膨胀与召回波动，需要监控索引大小和 autovacuum 状态，按窗口重建。连接池也要配置好，搜索请求的延迟对 CPU 争抢很敏感，不要把所有连接都分给向量查询。

## 备份、复制与边界

逻辑备份 `pg_dump` 会导出表和索引定义，但大数据量下恢复并重建 HNSW 很慢；更现实的是物理备份加 WAL 归档做到任意时间点恢复，副本用于读扩展和故障切换。升级大版本前先在副本上验证扩展兼容性，pgvector 的索引格式可能随版本变化，必要时计划重建。备份恢复演练必须包含计时，别等真故障才发现重建索引要很久。

什么时候该拆到独立向量库？我的经验边界是：向量规模达到数亿、写入更新非常频繁、需要多租户强隔离的分布式分片、单机内存放不下索引，或者需要大量跨节点并行检索时，PostgreSQL 的运维边界会越来越紧。反过来说，如果数据量和过滤模式还在单机可控范围，继续用 PostgreSQL 的好处很实在：事务、权限、join 和备份是一套系统，少一个组件就少一份一致性负担。
