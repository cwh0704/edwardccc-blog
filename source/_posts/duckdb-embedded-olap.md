---
title: "DuckDB 与嵌入式分析：轻量 OLAP 的新选择"
date: 2025-10-15 21:44:00
description: "DuckDB 以进程内向量化执行直接查询 Parquet 和 CSV，本文结合本地分析与数据管道场景，讲清扩展机制、资源限制和不适合高并发多写的边界。"
categories:
  - 大数据
tags:
  - DuckDB
  - OLAP
cover: /img/covers/duckdb-embedded-olap.svg
---

本地目录里躺着一份按天分区的 Parquet 日志，想先按接口统计延迟分位数，再决定要不要上正式任务。为了这一下起一个 Spark 集群太重，用 pandas 全量读进内存又会爆；`pip install duckdb` 之后一行 `read_parquet` 就能跑完，这大概是我最近两年最顺手的本地分析工具。

不过用久了会发现，DuckDB 的定位不是“更快的 SQLite”，也不是“单机版 ClickHouse”那么简单。它把列式存储、向量化执行和数据库事务塞进了一个进程内的库，这决定了它擅长什么，也划出了明确的能力边界。

<!-- more -->

## 进程内执行：省掉的不只是部署

DuckDB 是一个 C++ 实现的嵌入式分析库，没有独立 server 进程，应用直接通过库调用执行 SQL。它的执行引擎按列组织数据，以向量（默认约两千行一批）为单位在算子间传递，聚合、哈希连接、排序都尽量在紧凑的列内存上完成，配合多线程并行扫描，对 OLAP 式的全表扫描和分组聚合很友好。

真正省事的是“零拷贝直查”：Parquet、CSV、JSON 甚至对象存储上的文件都可以直接作为表来查，不需要先建表导入。Parquet 的列裁剪和 row group 统计信息会被下推，只读需要的列和分区：

```sql
-- 直接查询本地按天分区的 Parquet，无需先导入
SELECT date_trunc('minute', ts) AS minute,
       count(*) AS reqs,
       quantile_cont(latency_ms, 0.95) AS p95
FROM read_parquet('logs/dt=2025-09-15/*.parquet')
WHERE service = 'order-api'
GROUP BY 1
ORDER BY 1;
```

我对比过“导入后再查”和直接查 Parquet：对于只涉及两三列、按分区过滤的查询，直查往往更快，因为省掉了写表和解析多列的开销；但对于反复扫描大部分列的交互式分析，先 `COPY` 成 DuckDB 原生格式再建索引会更稳。

## 扩展机制与 Python 工作流

DuckDB 把很多能力拆成扩展，按需 `INSTALL` / `LOAD`：`httpfs` 负责 S3 和 HTTP 文件，`iceberg`、`delta` 读湖表，`postgres_scanner`、`sqlite_scanner` 让本地库和线上库做联邦查询，`spatial` 处理地理数据。扩展有官方和社区之分，生产脚本里最好固定版本与来源，不要依赖运行时自动下载。

在 Python 里它和 Arrow 生态衔接得很好，查询结果可以直接转成 Arrow Table 或 pandas DataFrame，几乎不需要序列化拷贝：

```python
import duckdb

con = duckdb.connect(":memory:")
con.execute("SET threads = 4; SET memory_limit = '4GB';")
con.execute("INSTALL httpfs; LOAD httpfs;")
con.execute("SET s3_region = 'ap-east-1';")

# 示例：按天汇总后直接交给下游做可视化
table = con.execute("""
    SELECT date_trunc('day', ts) AS dt, count(*) AS failures
    FROM read_parquet('s3://example-bucket/logs/2025-09/*.parquet')
    WHERE status >= 500
    GROUP BY 1 ORDER BY 1
""").fetch_arrow_table()
```

我还习惯把它用在数据管道的单测和本地复现里：把线上样例（脱敏后的几十 MB）导出成 Parquet，在 CI 里用 DuckDB 跑一遍 SQL 转换，断言行数和关键字段；或者对流批两套结果做一次对数。它比启动 Spark 本地模式快得多，也避免测试依赖外部集群。

## 边界与坑点

首先是并发模型。DuckDB 面向单机分析，写事务只有一个进程能持有，同一进程内可以通过多连接并发读、配合 MVCC 实现读写不互相阻塞，但不要把它当成高并发 OLTP 库塞进常驻服务。多个进程同时写同一个数据库文件会出现锁冲突，应用里应保证单一写入方。

其次是资源控制。默认内存上限并不适合容器环境，复杂连接或 `ORDER BY` 可能把内存打满。显式设置 `memory_limit`、`threads`、`temp_directory` 后它会落盘，但落盘后的性能下降明显，表连接的选择性差时仍可能触发大量中间结果。我的经验是先看 `EXPLAIN ANALYZE` 确认扫描量和哈希表大小，再决定是否先过滤、预聚合或改数据结构。

另外几个容易踩的点：`read_csv_auto` 只抽样推断列类型，遇到前几行都是数字、后面混入空串的列就会报错，生产脚本应显式给出 `columns`；Hive 分区字段的类型推断有时不符合预期，最好在路径里写明并在 SQL 中转换；Parquet 小文件过多会让调度开销盖过扫描收益，归档时记得合并。

最后是能力边界：它没有分布式执行，数据量到单机内存和磁盘都吃不消时，该上 Spark 还是得上 Spark；高并发点查优先考虑 Redis 或 OLTP 库。DuckDB 的价值在于“单机范围内把分析做得足够快、足够轻”，很多 ETL 原型、离线对账、本地探索和测试场景，确实不需要更重的东西。
