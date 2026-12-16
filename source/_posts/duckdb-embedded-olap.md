---
title: "DuckDB 与嵌入式分析：轻量 OLAP 的新选择"
date: 2025-10-15 21:44:00
description: "DuckDB 以进程内向量化执行直接查询 Parquet 和 CSV，结合本地分析、数据管道与测试场景，讲清扩展机制、资源限制和并发边界。"
categories:
  - 大数据
tags:
  - DuckDB
  - OLAP
cover: /img/covers/duckdb-embedded-olap.svg
---

本地有一份按天分区的 Parquet 日志，想先按接口统计延迟分位数，再决定要不要上正式任务。为一次探索起一个 Spark 集群太重，用 pandas 全量读进内存又可能把内存打满；`pip install duckdb` 之后一行 `read_parquet` 就能跑完。DuckDB 常出现在这类场景里，不过它的定位并不只是更快的 SQLite 或单机版 ClickHouse：列式存储、向量化执行和完整的事务语义被塞进了一个进程内的库，这决定了它擅长什么，也划出了明确的能力边界。

<!-- more -->

## 进程内执行：省掉的不只是部署

DuckDB 是 C++ 实现的嵌入式分析库，没有独立 server 进程，应用或命令行直接调用库执行 SQL。执行引擎按列组织数据，以向量为单位在算子间传递，默认一个标准向量是 2048 行；聚合、哈希连接、排序都在紧凑的列内存上完成，配合多线程并行扫描，对全表扫描和分组聚合这类 OLAP 负载很友好。向量化带来的好处不只是快，还包括更好的 CPU 缓存局部性和压缩执行，字符串、字典编码列可以在压缩态下直接参与计算。

真正省事的是“零拷贝直查”：Parquet、CSV、JSON 甚至对象存储上的文件都能直接作为表来查，不需要先建表导入。Parquet 的列裁剪、行组统计信息和分区裁剪会被下推，只读需要的列和行组：

```sql
-- 直接查询本地按天分区的 Parquet；hive_partitioning 会自动识别 dt=... 目录
SELECT date_trunc('minute', ts) AS minute,
       count(*) AS reqs,
       quantile_cont(latency_ms, 0.95) AS p95
FROM read_parquet('logs/dt=2025-09-15/*.parquet', hive_partitioning = true)
WHERE dt = DATE '2025-09-15'
  AND service = 'order-api'
GROUP BY 1
ORDER BY 1;
```

查询只涉及少数列、又带分区过滤时，直查通常比先导入更快，因为省掉了写表和解析其余列的开销。遇到反复扫描大部分列的交互式分析，可以先 `CREATE TABLE ... AS SELECT` 或 `COPY ... TO ... (FORMAT parquet)` 落到本地文件；如果过滤集中在某一列，按该列排序后再写入，Hive 分区和行组 min/max 统计能让后续查询跳过更多数据块。点查为主的小表可以建 ART 索引，但普通范围扫描更依赖分区、排序和列裁剪，索引帮不上太多忙。

## 扩展机制与 Python 工作流

DuckDB 把不少能力拆成扩展，按需 `INSTALL` / `LOAD`：`httpfs` 负责 S3、HTTP 和 HTTPS 文件，`iceberg`、`delta` 读写湖表，`postgres_scanner`、`sqlite_scanner` 让本地库与外部数据库做联邦查询，`spatial` 处理地理数据，`json` 处理 JSON 文件。核心扩展通常会自动安装和加载，`autoinstall_known_extensions` 和 `autoload_known_extensions` 默认开启；生产脚本里最好显式 `INSTALL AND LOAD` 并固定 DuckDB 与扩展版本，必要时关闭自动安装，避免运行时从网络拉取未知版本。`duckdb_extensions()` 可以查看当前已安装和已加载的扩展。

2025 年 9 月发布的 1.4.0 是长期支持版本，官方提供一年社区支持，还加入了数据库加密、`MERGE` 语句和 Iceberg 写入，生产环境适合锁定这种 LTS 版本；此前的 1.3 已经结束支持。

在 Python 里它和 Arrow 生态衔接得很好，查询结果可以直接转成 Arrow Table、Polars 或 pandas DataFrame，减少序列化拷贝；反过来也可以直接在 pandas DataFrame 上执行 SQL：

```python
import duckdb

con = duckdb.connect(":memory:")
con.execute("SET threads = 4; SET memory_limit = '4GB';")
con.execute("INSTALL httpfs; LOAD httpfs;")
con.execute("SET s3_region = 'ap-east-1';")
# 生产环境建议用 CREATE SECRET 管理凭据，避免把密钥写进 SQL

# 按天汇总后直接交给下游做可视化
table = con.execute("""
    SELECT date_trunc('day', ts) AS dt, count(*) AS failures
    FROM read_parquet('s3://example-bucket/logs/2025-09/*.parquet')
    WHERE status >= 500
    GROUP BY 1 ORDER BY 1
""").fetch_arrow_table()
```

这类结构很适合放进数据管道的单元测试和本地复现：把线上样例脱敏后导出成几十 MB 的 Parquet，在 CI 里用 DuckDB 跑一遍 SQL 转换，断言行数、主键唯一性和关键字段分布；或者把流批两套结果在小样本上做一次对数。它比启动 Spark 本地模式轻得多，也不依赖外部集群。另一个常见用法是处理导出的 CSV 和 JSON 日志，省去先写导入脚本的步骤。

## 边界与坑点

**并发模型。** DuckDB 面向单机分析，同一个数据库文件在同一时间只允许一个读写作进程；多个进程可以同时以只读模式打开同一个文件，但不能跨进程写入。单进程内部支持多线程读写，通过 MVCC 和乐观并发控制处理冲突，并发修改同一行时后提交的事务会得到冲突错误，需要重试。多个连接可以在进程内并发读，读写不会互相阻塞，但这不等于它是高并发 OLTP 库，把它塞进常驻在线服务承接高频点写并不合适。文件放在网络文件系统上时还要留意文件锁行为。

**资源控制。** 默认内存上限大约是物理内存的 80%，线程数默认等于 CPU 核数，临时目录默认是数据库文件同名的 `.tmp` 目录，内存库则是当前目录下的 `.tmp`，这些默认值在容器里往往不合适。显式设置 `memory_limit`、`threads`、`temp_directory` 和 `max_temp_directory_size` 后，内存不足时会落盘完成外存计算；不过同一查询里包含多个阻塞算子（`GROUP BY`、`JOIN`、`ORDER BY`、窗口函数）时仍可能 OOM，`list()`、`string_agg()` 这类聚合和 `PIVOT` 也不支持落盘。大量写入时设置 `preserve_insertion_order = false` 可以降低内存占用。排查查询计划先用 `EXPLAIN ANALYZE` 看扫描量、基数估计和哈希表大小，再决定是否先过滤、预聚合或调整分区。

**数据读取的细节。** `read_csv_auto` 只抽样部分行推断列类型，前几行都是数字、后面混入空串的列就会报错，生产脚本应显式给出 `columns` 或完整读取选项；Hive 分区列会自动推断为 DATE、TIMESTAMP 或 BIGINT，推断不符合预期时用 `hive_types` 指定或用 SQL 显式转换；Parquet 小文件过多会让调度和元数据开销盖过扫描收益，归档时记得合并或按分区重写。另外，多次查询同一个 CSV 会重复解析，导入成原生表或 Parquet 再查更划算。

**能力边界。** DuckDB 没有分布式执行，数据量超过单机内存和磁盘承受范围时，该上 Spark 或分布式数仓还是得上；高并发点查交给 Redis 或 OLTP 数据库更合适。它真正擅长的是单机范围内的分析：ETL 原型、离线对账、日志排查、数据管道测试和嵌入式分析功能。

## 参考文档

- [DuckDB 1.4 Docs — Reading and Writing Parquet Files](https://duckdb.org/docs/1.4/data/parquet/overview.html)
- [DuckDB 1.4 Docs — Concurrency](https://duckdb.org/docs/1.4/connect/concurrency.html)
- [DuckDB 1.4 Docs — Configuration](https://duckdb.org/docs/1.4/configuration/overview.html)
- [DuckDB 1.4 Docs — Extensions](https://duckdb.org/docs/1.4/extensions/overview.html)
- [Why Use DuckDB for Analytics?](https://motherduck.com/blog/six-reasons-duckdb-slaps/)
