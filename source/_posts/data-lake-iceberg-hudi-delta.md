---
title: "数据湖初探：Iceberg、Hudi 与 Delta Lake"
date: 2021-11-10 22:12:00
description: "从 Hive 表只有目录没有提交协议的痛点出发，对比 Iceberg、Hudi 与 Delta Lake 的元数据组织、更新方式与流批支持，结合 Spark SQL 示例说明选型维度与运维边界。"
categories:
  - 大数据
tags:
  - 数据湖
  - Iceberg
cover: /img/covers/data-lake-iceberg-hudi-delta.svg
---

把业务库 CDC 数据同步到 Hive 的链路里，补数往往比同步本身更头疼。某个分区凌晨跑了一半失败，用户早上查询时会看到半截数据；几天后又来了一批迟到事件，只能把整个分区重写一遍。更麻烦的是业务偶尔要按用户最新状态做覆盖更新，Hive 表只能整分区 `INSERT OVERWRITE`，下游依赖的任务跟着全量重算。

<!-- more -->

## Hive 表的问题不在 SQL，而在目录

Hive 表本质上是一堆目录加 Metastore 里的分区映射。写入时任务直接往 HDFS 目录里放文件，成功了再通过 `ALTER TABLE ADD PARTITION` 让分区可见，其间多个文件之间没有统一的提交点。读者查表时看到的是目录里当前的文件列表，因此会读到写了一半的数据；任务失败后遗留的临时文件也要人工清理。Hive 3 也有事务表，但依赖 ORC、分桶和后台 compaction，跨引擎共享和 schema 演进限制较多，很多团队并不把它当作通用数据湖方案。

另外两个限制在业务里很快暴露出来。Schema 演进在 Hive 里依赖列名/位置和具体引擎实现，在中间加一列、改类型或删列，老 Parquet 文件经常读不对，只能重写数据。分区方式一旦定死，想把按天分区改成按小时分区，等于把历史数据搬一遍。对象存储上的代价更大，每次查询都要靠 `LIST` 枚举文件，文件一多，规划和列举文件的时间比真正扫描还长。这三类问题恰好是 Iceberg、Hudi、Delta Lake 都想解决的。

## 三种格式的核心差异

三者都把“表”从目录约定升级成一份带事务语义的元数据，但实现路线不同。

**Iceberg** 的核心是分层元数据。每次提交生成一个新的 metadata JSON，下面挂 manifest list 和 manifest 文件，manifest 里记录每个数据文件的路径、分区值、列级统计和文件格式；查询时先读元数据裁剪文件，再读数据。它引入了隐藏分区：建表时声明 `PARTITIONED BY (days(ts))`，查询直接写 `WHERE ts >= ...` 就能裁剪，不需要像 Hive 那样在 WHERE 里再写 `dt = ...`，分区可以随版本演进而不用重写旧文件。更新策略以 copy-on-write 为主，0.10 起引入 format v2 和行级删除文件，merge-on-read 在 0.11、0.12 时还比较早期，行级 `UPDATE`、`MERGE INTO` 的能力刚进入实验阶段。

**Hudi** 把重点放在增量更新和流式写入。表由若干 file group 组成，每个 file group 有一个 base file 加若干 log file；写入时先写 log，后台 compaction 再合并成新的 base file。Hudi 用一条 timeline 记录 commit、compaction、clean 等 instant，并维护 index（如布隆过滤器、HBase）来定位主键所在文件。表类型分 COW（写时合并，写放大）和 MOR（读时合并，读放大），天然的 upsert 模型适合从 CDC 同步明细表。0.9 版本还加入了 Spark SQL 的 DDL/DML 和元数据表，不过当时仍标注为实验特性。

**Delta Lake** 把事务日志直接放在数据目录的 `_delta_log` 下：每次提交写入一个 JSON 文件，默认每 10 次提交生成一个 Parquet checkpoint。读者按版本顺序重放日志得到当前文件集合，并发写靠乐观锁与文件级冲突检测，文件系统上的原子 rename 或底层存储的日志锁保证提交不冲突。它和 Spark 结合最紧，schema evolution、时间旅行和 `MERGE INTO` 都比较顺手，Z-Order 也能优化多列过滤，但生态在 2021 年仍主要围绕 Spark。

## 用 Spark SQL 写一遍才算入门

用 Spark 3.1 配合 Iceberg 0.12、Hudi 0.9 分别试一遍，差异会更直观。Iceberg 的隐藏分区、元数据表和时间旅行写法如下：

```sql
-- catalog lake 使用 HiveCatalog，指向同一个 Hive Metastore
CREATE TABLE lake.orders (
  order_id BIGINT,
  user_id  BIGINT,
  amount   DECIMAL(12,2),
  ts       TIMESTAMP
) USING iceberg
PARTITIONED BY (days(ts));

INSERT INTO lake.orders
VALUES (1001, 42, 19.90, TIMESTAMP '2021-11-01 10:00:00');

-- 查看这个表产生过的快照
SELECT snapshot_id, committed_at, operation FROM lake.orders.snapshots;
```

在这个版本组合里，Spark SQL 还没有可用的 `VERSION AS OF` 语法，时间旅行得用读取选项指定快照或时间点：

```java
Dataset<Row> history = spark.read()
        .format("iceberg")
        .option("snapshot-id", snapshotId)
        .load("lake.orders");
long oldCount = history.count();
```

如果用时间点回看，把选项换成 `as-of-timestamp`（毫秒）。元数据表 `snapshots`、`history`、`files` 在 Spark 3.0 以后就可以通过 `lake.orders.snapshots` 这种写法查询，用来定位快照、检查小文件和删除文件数量很方便。`UPDATE`、`DELETE`、`MERGE INTO` 在 0.12 里已经能执行，但生产上更稳的仍是批量追加或整分区覆盖。

Hudi 这边走 MOR 表，0.9 里用 Spark SQL 的 DDL 建表后再 `MERGE INTO` 模拟每日增量：

```sql
CREATE TABLE hudi_orders (
  order_id BIGINT,
  user_id  BIGINT,
  amount   DECIMAL(12,2),
  ts       TIMESTAMP,
  dt       DATE
) USING hudi
OPTIONS (
  type = 'mor',
  primaryKey = 'order_id',
  preCombineField = 'ts'
)
PARTITIONED BY (dt);

INSERT INTO hudi_orders
SELECT order_id, user_id, amount, ts, to_date(ts) FROM ods.orders;

MERGE INTO hudi_orders t
USING ods.orders_updates u
ON t.order_id = u.order_id
WHEN MATCHED THEN UPDATE SET *
WHEN NOT MATCHED THEN INSERT *;
```

同理，Delta 可以执行 `DESCRIBE HISTORY` 查看每次提交，用 `VERSION AS OF 2` 做时间旅行。三段 SQL 看起来相似，但跑起来观察到的写入延迟和读放大差别明显：同样的更新量，Hudi MOR 的写入最快，但读一张未 compaction 的表要合并 log；Iceberg 每次提交产生新文件，快照多了以后元数据文件数量增长很快，需要定期执行快照过期和 manifest 合并；Delta 的小文件问题则要靠 `OPTIMIZE` 和定期 checkpoint 控制。

## 怎么选：先看查询引擎和更新模式

选型可以拆成几个维度。如果数据以批量追加为主、偶尔整批修正，三者都行，优先选和现有查询引擎绑定最深的那个。如果要从 CDC 或消息队列持续做低延迟 upsert，Hudi 的 MOR 与 index 设计更成熟，尤其是 Spark Structured Streaming 写入路径，配合增量拉取和 compaction 调度比较顺手。如果同时有 Spark、Flink、Hive 等多个计算引擎查同一张表，并且很在意分区演进、隐藏分区和文件级统计裁剪，Iceberg 的开放规范更有优势。如果团队重度使用 Spark 和围绕它构建的商业发行版工具，Delta 的学习成本最低。

还要看运维成本。数据湖表不是建完就结束：small file 要靠 compaction 合并；Iceberg 要定期清理旧快照和孤儿文件，否则元数据拖慢查询；Hudi 要调 compaction 与 clean 的触发频率，MOR 表读放大和压缩延迟需要监控；Delta 要处理 checkpoint 和 `OPTIMIZE`。对象存储上的并发写还需要额外锁或元数据服务，HDFS 的 rename 是原子的，对象存储不是，两个任务同时写同一张表时必须确认 catalog 或存储层能提供原子提交，否则可能互相覆盖。2021 年这些项目的版本迭代都很快，小版本之间的行为差异和引擎适配必须用真实数据压一遍再定。

不要把 Lakehouse 当成替换数仓的银弹。如果表每天只追加一次、查询以固定报表为主，Hive 分区表加调度重跑仍然够用；当业务开始要求行级更新、频繁补数、多引擎共享和审计回溯时，才值得引入这些表格式。选型时先问清“谁在写、多久写一次、谁在读、是否要回看历史”，答案往往比社区热度更有用。

## 参考文档

- [Apache Iceberg Table Spec](https://github.com/apache/iceberg/blob/main/format/spec.md)
- [Apache Hudi Documentation — Table & Query Types](https://hudi.apache.org/docs/table_types/)
- [Delta Lake Protocol Specification](https://github.com/delta-io/delta/blob/master/PROTOCOL.md)
- [Databricks Blog — Open Sourcing Delta Lake](https://www.databricks.com/blog/2019/04/24/open-sourcing-delta-lake.html)
