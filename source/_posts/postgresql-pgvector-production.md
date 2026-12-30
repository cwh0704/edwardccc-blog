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

关系数据与向量放在同一数据库，可以复用事务、权限和备份，但近似索引会引入新的验收口径。返回数量不足可能来自过滤后候选减少，距离有序也不代表召回完整。上线前应建立精确查询基线，再比较近似查询的结果数量、召回与资源预算，不能凭机器规格给出承载承诺。

<!-- more -->

## 距离、维度与索引选择

距离运算和索引操作类必须一致。欧氏距离、余弦距离和负内积有不同排序含义，内积运算返回负值是为了适配升序索引扫描。维度相同也不代表向量可以混用，不同模型、归一化方式或切分策略产生的数据，应有独立版本标识和评测口径。

近似索引支持的维度与存储类型相关，普通向量索引上限为二千维，半精度类型可支持更多维度。量化可以减少存储，但会改变距离和排序；粗召回再用原向量重排，需要同时保存两份表示并验证端到端召回。维度超过索引限制时，不应通过静默截断绕过校验。

| 索引 | 构建前提 | 查询代价 | 主要维护边界 |
| --- | --- | --- | --- |
| HNSW | 不要求训练样本 | 图搜索与候选列表 | 构建内存与更新膨胀 |
| IVFFlat | 需要代表性数据聚类 | 探测列表与列表内计算 | 分布变化与重建 |
| 精确扫描 | 无近似结构要求 | 过滤后逐条计算距离 | 候选数量与排序内存 |

### 索引参数必须通过基线验收

图索引的连接数默认十六，构建候选默认六十四，查询候选默认四十。提高参数可能改善搜索质量，也会增加构建或查询资源，不能预先保证某个召回数字。聚类索引需要代表性样本，空表或单一批次构建的中心可能无法覆盖后续分布，新增数据后应重新评估。

精确扫描适合建立评测基线，也适合过滤后候选很少的查询。评价近似结果需要固定查询向量、租户条件与数据快照，记录相同数量目标下的交集比例。真实评测还要覆盖重复距离、空值和更新，不能只挑最容易检索的样本验证。

## 过滤后的候选不足

近似索引先找到一批候选，执行器再应用关系过滤时，候选可能被大量排除。限制返回十条并不保证能找到十条满足租户和状态的记录。提高查询候选数可以缓解，但过滤越严格，浪费越大；权限过滤必须保持正确，不能为凑满结果而放宽条件。

零点八提供迭代扫描，可以在初始候选不足时继续探索。严格模式保持距离顺序，宽松模式允许一定乱序；扫描上限和内存倍数限制继续探索的工作量。上限是搜索预算，不能保证达到目标召回；最大访问元组参数还具有近似性质，不是所有阶段的绝对计数硬上限。

### 补排序只改变已有候选的顺序

宽松模式需要严格展示排序时，可以在物化结果外再次排序，但重排不会找回未进入候选的文档。过滤后规模很小时，普通索引过滤加精确计算可能更合适。部分索引适合固定条件，分区适合稳定隔离维度，两者都需要评估索引数量与维护成本。

租户条件还应进入精确基线，不能拿全表最近邻作为过滤查询的正确答案。向量索引不替代权限校验，应用和数据库的租户约束需要一致。若使用行级安全或多层查询，应核对实际执行计划与最终结果，避免把召回问题和权限遗漏混为一谈。

## 六条向量验证精确与近似结果

实验面向 PostgreSQL 十六与 pgvector 零点八点零。只使用三维合成向量，新建专用 schema，事务内调参，完成后删除测试对象；已有扩展不会被卸载。两个其他租户向量和一条停用记录用来验证过滤，距离使用欧氏运算，避免零向量的余弦边界干扰。

```sql
CREATE EXTENSION IF NOT EXISTS vector;
BEGIN;
CREATE SCHEMA lab_vector_2026;
SET LOCAL search_path = lab_vector_2026, public;
SET LOCAL maintenance_work_mem = '32MB';
CREATE TABLE knowledge_chunk (
  id BIGINT PRIMARY KEY,
  tenant_id BIGINT NOT NULL,
  status SMALLINT NOT NULL,
  embedding vector(3) NOT NULL,
  content TEXT NOT NULL
);
INSERT INTO knowledge_chunk VALUES
  (1,1,1,'[0,0,0]','a'),(2,2,1,'[0.01,0,0]','b'),
  (3,1,1,'[0.1,0,0]','c'),(4,1,0,'[0.2,0,0]','d'),
  (5,1,1,'[0.3,0,0]','e'),(6,2,1,'[0.4,0,0]','f');
CREATE INDEX idx_chunk_embedding ON knowledge_chunk
USING hnsw (embedding vector_l2_ops) WITH (m = 16, ef_construction = 64);
ANALYZE knowledge_chunk;
SET LOCAL enable_indexscan = off;
SET LOCAL enable_bitmapscan = off;
CREATE TEMP TABLE exact_result ON COMMIT DROP AS
SELECT id, embedding <-> '[0,0,0]' AS distance
FROM knowledge_chunk WHERE tenant_id = 1 AND status = 1
ORDER BY embedding <-> '[0,0,0]' LIMIT 2;
SET LOCAL enable_indexscan = on;
SET LOCAL enable_seqscan = off;
SET LOCAL hnsw.ef_search = 40;
SET LOCAL hnsw.iterative_scan = strict_order;
CREATE TEMP TABLE ann_result ON COMMIT DROP AS
SELECT id, embedding <-> '[0,0,0]' AS distance
FROM knowledge_chunk WHERE tenant_id = 1 AND status = 1
ORDER BY embedding <-> '[0,0,0]' LIMIT 2;
SELECT id, round(distance::numeric, 3) AS distance FROM exact_result ORDER BY id;
SELECT id, round(distance::numeric, 3) AS distance FROM ann_result ORDER BY id;
SELECT (SELECT count(*) FROM ann_result) AS returned,
       round((SELECT count(*) FROM exact_result JOIN ann_result USING (id))::numeric
         / NULLIF((SELECT count(*) FROM exact_result), 0), 3) AS recall_at_2;
EXPLAIN (ANALYZE, BUFFERS)
SELECT id FROM knowledge_chunk WHERE tenant_id = 1 AND status = 1
ORDER BY embedding <-> '[0,0,0]' LIMIT 2;
COMMIT;
DROP SCHEMA lab_vector_2026 CASCADE;
```

本地测试环境实际输出的确定性结果与计划摘录为：

```text
精确结果：id=1，distance=0.000；id=3，distance=0.100
近似结果：id=1，distance=0.000；id=3，distance=0.100
returned  recall_at_2
2         1.000
Index Scan using idx_chunk_embedding
Rows Removed by Filter: 1
```

本次计划使用图索引，关系过滤保留并排除了一条候选。强制关闭顺序扫描只用于小样本验证索引路径，不能作为正式调优配置。六条向量不足以制造严苛过滤下的候选耗尽，也不能证明百万级数据的召回与延迟；本次计划和计数仅验证小样本，无法替代服务级评测。

## 构建内存与维护失败

构建图需要维护工作内存，图超过预算后可能转为更慢的构建路径。默认维护内存为六十四兆字节，调高应限制在构建会话，并与其他维护任务共同计算峰值。查询工作内存按算子与并发叠加，也不能把单个配置值当成整个服务的内存上限。

容器共享内存、系统内存与维护预算是不同约束，并行构建需要同时满足。提高并行度可能加快构建，也可能争抢 CPU 与磁盘。应观察构建进度、临时资源和在线查询，避免把索引构建当成与业务读写无关的后台任务。

### 并发构建失败可能留下无效索引

正式环境可以评估并发构建，降低阻塞写入的范围，但它不能放在普通事务中，失败可能留下无效索引。应检查索引有效性、清理失败对象并确认旧索引仍可用，再重试；只看到索引名存在不足以判断查询已经使用它。

频繁更新和删除会增加图维护与清理成本，索引大小、死元组和清理任务需要持续监控。重建与清理也有磁盘峰值和并发限制，不能等磁盘已经耗尽再处理。使用新索引或新表灰度时，保留旧查询路径，出现回归先恢复读取，再安排重建或参数调整。

## 备份、模型升级与拆分条件

逻辑恢复需要重新构建索引，恢复耗时与构建内存应纳入演练。物理备份和日志归档保留另一条恢复路径，但扩展文件与数据库版本必须匹配。恢复成功还应检查扩展版本、索引有效性、关键向量数量和抽样查询，不仅确认数据库能够启动。

模型更换会改变维度或距离分布，需要新列或新表、重新计算和独立评测。双写期间应保存模型版本，避免新旧向量混合检索；切换后仍保留旧表示与检查点，回滚时确认增量数据在旧链路中完整。扩展升级也需要验证索引格式和查询结果，不能仅执行升级语句。

过滤模式、更新频率、峰值内存和恢复预算比单一向量总量更适合决定是否拆分。需要跨节点扩展或强隔离时，可评估专用系统，同时承担同步与删除一致性成本。在单机边界内，关系查询与向量共存能够减少组件，但仍要以精确基线和失败预算为验收条件。

## 参考文档

- [pgvector 0.8.0 README — HNSW 与 IVFFlat 索引参数](https://github.com/pgvector/pgvector/blob/v0.8.0/README.md)
- [PostgreSQL 16 Documentation — Index Types](https://www.postgresql.org/docs/16/indexes-types.html)
- [PostgreSQL 16 Documentation — Resource Consumption](https://www.postgresql.org/docs/16/runtime-config-resource.html)
- [Crunchy Data Blog — HNSW Indexes with Postgres and pgvector](https://www.crunchydata.com/blog/hnsw-indexes-with-postgres-and-pgvector)
- [AWS Database Blog — Optimize generative AI applications with pgvector indexing](https://aws.amazon.com/blogs/database/optimize-generative-ai-applications-with-pgvector-indexing-a-deep-dive-into-ivfflat-and-hnsw-techniques/)
