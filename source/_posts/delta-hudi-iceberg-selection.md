---
title: "Delta Lake / Hudi / Iceberg：数据湖选型"
date: 2023-09-07 20:45:00
description: "从事务日志、索引与更新机制、流批写入和多引擎生态对比 Delta Lake、Hudi、Iceberg 三种表格式，并给出中小团队的选型思路与常见治理坑点。"
categories:
  - 大数据
tags:
  - 数据湖
  - 选型
cover: /img/covers/delta-hudi-iceberg-selection.svg
---

用 Hive 外部表做数仓时，最怕两件事：作业写到一半失败，下游读到一堆残缺的 Parquet 文件；业务要求把昨天的订单状态回刷进事实表，只能整分区重写，数据量一大就得等到天亮。数据湖表格式要解决的正是这类问题：在不放弃对象存储或 HDFS 上廉价文件的前提下，给表加上事务、快照、更新和小文件治理。

2023 年下半年，讨论最多的是 Delta Lake 2.4、Apache Hudi 0.13 和 Apache Iceberg 1.3。三者的目标相似，但元数据组织、写入路径和引擎生态差别很大，只看功能清单选型很容易忽略长期运维成本。

<!-- more -->

## 三者如何记录“哪些文件属于这张表”

**Delta Lake** 的核心是表根目录下的 `_delta_log` 事务日志。每次提交生成一个按顺序编号的 JSON 文件，记录本次新增（add）和删除（remove）了哪些数据文件以及 schema、分区等元信息；默认每 10 次提交生成一个 Parquet 格式的 checkpoint，并把最新 checkpoint 的位置写到 `_last_checkpoint`。读表时从最近的 checkpoint 往后重放日志就能得到某个版本的快照，时间旅行据此实现。并发控制依赖乐观并发：写入方先读最新版本、准备提交、原子地写入下一个版本号文件；在 HDFS 上靠 rename 的原子性，在 S3 这类对象存储上需要依赖对象存储的强一致 put 或额外的日志存储来协调多写入方。日常维护靠 `OPTIMIZE` 合并小文件、`ZORDER` 调整数据聚簇、`VACUUM` 清理过期文件（默认保留 7 天）。

**Apache Hudi** 用一条时间线（timeline）管理操作，元数据目录下有 commit、deltacommit、compaction、clean 等 instant 文件，每个 instant 有 requested、inflight、completed 几个状态。Hudi 最突出的能力是更新和索引：它内置 Bloom Filter、Simple、HBase 等索引（也支持自定义索引）快速定位记录所在文件，支持写时复制（COW）和读时合并（MOR）两种表类型。COW 更新时重写整个基础文件，读性能好；MOR 把更新写进 delta log 文件，后台再异步 compaction 合并成新的基础文件，写放大更小，适合近实时写入。Hudi 还提供 incremental query，通过 `hoodie.datasource.query.type=incremental` 和起止 instant time 只拉取某个时间点之后变化的记录，是做 ODS 到 DWD 增量加工的利器。表服务（compaction、clean、归档）是 Hudi 运维的重点：异步 compaction 做不好，MOR 的读延迟会越来越差；cleaner 忘了配，旧文件会一直堆在存储上。

**Apache Iceberg** 采用三层元数据：`metadata.json` 记录表结构、分区规范和当前快照；manifest list 列出本次快照涉及的 manifest 文件；manifest 文件里记录了每个数据文件的路径、分区值和列级统计信息（min/max、null 数）。查询时通过 manifest 上的统计直接裁剪文件，不必打开数据文件。Iceberg 的分区由表定义中的 transform 推导，支持隐藏分区，比如按 `days(event_time)` 分区，查询直接写 `event_time >= ...` 就能裁剪，不需要在查询里显式引用分区列；分区可以在表生命周期内演化，旧数据仍按旧规范读取。V2 规范支持行级删除文件，位置删除适合记录 id 已知的删除，等值删除按主键匹配，Flink 流式 upsert 就是靠等值删除实现的：表要声明主键并设置 `write.upsert.enabled=true`，写时产生删除文件，读时合并。它把计算引擎和表格式解耦，Spark、Flink、Trino、Presto、Hive 都能通过对应连接器读写，Catalog 则决定了并发提交怎么协调。

## 用一张表看核心差异

| 维度 | Delta Lake | Apache Hudi | Apache Iceberg |
| --- | --- | --- | --- |
| 元数据组织 | JSON 事务日志 + Parquet checkpoint | 时间线 instant + 可选元数据表 | metadata + manifest list + manifest |
| Upsert 与索引 | 依赖文件级裁剪，需要 merge 逻辑 | 内置多种索引，upsert 最成熟 | 依赖 join 或删除文件，更新开销较高 |
| 流式写入 | Spark Structured Streaming 为主 | Spark、Flink 集成早 | Flink 1.16/1.17 写入已可用，但配置项多 |
| 多引擎查询 | 以 Spark 为主，其他引擎支持较弱 | Spark、Presto/Trino 通过 Hive 或原生 Hudi 连接器（主要支持 COW 快照和 MOR 的 read-optimized 读） | 引擎中立性最好，Trino/Presto 体验好 |
| 分区演化 | 支持，能力逐步完善 | 支持变更，但历史路径处理需谨慎 | 原生的分区演化与隐藏分区 |
| 典型运维负担 | OPTIMIZE、VACUUM、日志清理 | compaction、clean、归档与索引维护 | 小文件重写、manifest 合并、快照过期 |

## 中小团队怎么选

如果团队的技术栈主要是 Spark 批处理，偶尔有从 MySQL 同步过来的 CDC 数据需要 upsert，并且已经有 HDFS 或对象存储，**Hudi 的落地成本往往最低**。它的写入工具封装完整，MOR 表配合 Flink 或 Spark Streaming 可以做到分钟级可见；incremental query 让下游不必每次全量扫分区。代价是要有人盯着 compaction 和 clean，表类型、索引类型、字段配置组合多，第一次接入容易配错；Flink 和 Spark 的版本支持矩阵也要和集群版本对齐。

如果团队有多个查询引擎，比如 Flink 入湖、Spark 做加工、Trino 给 BI 做即席查询，**Iceberg 更合适**。它最大的价值是引擎中立和隐藏分区：同一个表被不同引擎读取不会因为分区写法不一致而扫全表，分区演化也不需要重写历史文件。代价是写入侧对并发提交依赖 Catalog 的原子性，Hive Catalog 下并发写要谨慎，REST Catalog 或多写入协调方案要提前选好；Flink 写入的参数和 checkpoint 设计需要花时间调，小文件也需要定期用 `rewrite_data_files` 合并。读多写少、更新不频繁的表，用 COW 模式或定期 compaction 的 MOR 模式会比长期挂着等值删除文件更好查。

如果已经重度使用 Spark、希望改动最少，**Delta Lake 是最顺滑的选择**。日志模型简单，时间旅行和 `OPTIMIZE`、`ZORDER` 的体验成熟，文档和社区示例大多围绕 Spark。短板是跨引擎能力相对弱一些，如果后续要接 Trino 做交互查询，需要验证连接器对当前版本表协议的支持程度，尤其是 schema 变更后的表。

```scala
// Iceberg：按天分区建表，再用存储过程合并小文件
spark.sql("""
  CREATE TABLE lake.dwd.orders (
    order_id BIGINT,
    user_id  BIGINT,
    amount   DECIMAL(18, 2),
    dt       DATE
  ) USING iceberg
  PARTITIONED BY (days(dt))
""")

spark.sql("""
  CALL lake.system.rewrite_data_files(
    table => 'dwd.orders',
    options => map('target-file-size-bytes', '134217728')
  )
""")
```

```scala
// Hudi：以 MOR 表做 upsert，record key 和预合并字段必须指定
df.write.format("hudi")
  .option("hoodie.table.name", "orders")
  .option("hoodie.datasource.write.table.type", "MERGE_ON_READ")
  .option("hoodie.datasource.write.recordkey.field", "order_id")
  .option("hoodie.datasource.write.precombine.field", "updated_at")
  .option("hoodie.datasource.write.partitionpath.field", "dt")
  .option("hoodie.datasource.write.operation", "upsert")
  .mode("append")
  .save("hdfs:///warehouse/dwd/orders")
```

提交 Spark 作业时要带上与 Spark 版本匹配的 hudi-spark bundle，使用 Hudi SQL 时还需要配置 Hudi 的 SparkSessionExtension；表在 Catalog 中登记后，Spark SQL 和 Flink SQL 才能直接按表名访问。选型最终是在选一套你愿意长期维护的运维流程：如果团队只有一两个人维护数据平台，优先选和现有计算引擎结合最紧、社区资料最多的那一个，没必要把三种都引进来看效果。

## 容易忽略的坑

- **小文件是所有表格式的共同敌人**。表格式只提供治理工具，不负责自动治理。写入端并行度高、checkpoint 间隔短、频繁小批量提交，都会迅速积累小文件。需要按表配置压缩策略并监控文件数。
- **并发写的边界不同**。Hudi 默认的单写入方模式（`SINGLE_WRITER`）吞吐最好，多写需要切换到乐观并发控制并配置锁提供者（例如 ZooKeeper），而且该模式在当时仍是实验特性，多个写入方碰到同一组文件时只有一个能成功。Delta 和 Iceberg 的乐观并发在冲突时可能让提交失败重试，跨 Flink 和 Spark 同时写同一张表时，先小流量验证冲突行为。
- **Schema 演化不能只看“支持”**。Iceberg 基于列 ID，重命名和删除列比较安全；Delta 要不重写历史文件就重命名或删除列，需要开启 column mapping；Hudi 修改 schema 后可能影响旧文件的读取。涉及删列或类型收窄时，务必先在测试环境跑一遍历史分区读取。
- **引擎版本匹配**。Iceberg、Hudi、Delta 的读写依赖运行时 jar 和 Spark/Flink 版本，升级计算引擎前要先确认格式库的兼容矩阵，别让一个 Spark 小版本升级把入湖链路搞挂。
- **元数据也会膨胀**。Iceberg 每次提交都生成新的 manifest，Delta 的日志文件也需要 checkpoint，Hudi 时间线过长会拖慢操作。快照过期（`expire_snapshots`）、日志清理和 Hudi 归档这些维护任务要纳入日常调度，而不是等查询变慢才想起来。

别指望表格式解决所有数据质量问题。分区规范、主键约束、幂等写入和指标口径，仍要由调度与数据契约来保证；表格式只是让部分写入、并发读写和回溯重算这几个底层问题变得可控。

## 参考文档

- [Apache Hudi Documentation — Table Types](https://hudi.apache.org/docs/table_types/)
- [Apache Hudi Documentation — Concurrency Control](https://hudi.apache.org/docs/concurrency_control/)
- [Apache Iceberg Spec — Table Metadata](https://iceberg.apache.org/spec/#table-metadata)
- [Delta Lake Protocol — Delta Transaction Log Protocol](https://raw.githubusercontent.com/delta-io/delta/master/PROTOCOL.md)
- [AWS Big Data Blog — Choosing an open table format for your transactional data lake on AWS](https://aws.amazon.com/blogs/big-data/choosing-an-open-table-format-for-your-transactional-data-lake-on-aws/)
