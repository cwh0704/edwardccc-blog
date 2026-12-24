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

## Hive 表把目录当作提交点

Hive 表在存储上只是一组目录配合 Metastore 里的分区映射。写入任务直接向 HDFS 目录落盘数据文件，完成后再执行 `ALTER TABLE ADD PARTITION` 让分区可见，多个文件之间缺乏统一的原子提交点。

查询端读取时依赖目录里当前枚举出的文件集合，因此在任务写入中途很容易读到半截数据，作业失败后残留在目录里的临时文件也需要额外脚本清理。Hive 3 虽然提供了 ACID 事务表，但强绑定 ORC 格式、分桶设计与后台 Compaction，跨计算引擎共享和 Schema 演进限制较多，很多团队并不会把它当作通用数据湖底座。

### 目录模型的三类硬约束

实际业务里很快会撞上三处瓶颈。Hive 的 Schema 演进依赖列名或列序约定，在表中间插列、删列或改类型时，历史 Parquet 文件经常读错位，只能全量重写。

分区规则一旦写死同样难以变更，把按天分区调整为按小时分区，几乎等于把所有历史数据搬迁一遍。落到对象存储后开销更明显，每次查询规划都要通过 `LIST` 枚举成千上万个对象，元数据列举时间动辄超过真正的扫描耗时。Iceberg、Hudi 与 Delta Lake 都是在文件与引擎之间补上一层带事务语义的表元数据，只是各自走了不同路线。

## 三种表格式的架构对比

三者都支持 ACID 事务、时间旅行和 Schema 演进，但元数据组织方式、并发控制机制和行级更新路径差异很大。按 2021 年底主流版本（Iceberg 0.12、Hudi 0.9、Delta Lake 1.0）横向对照，能更清晰地看清各自边界：

| 对比维度 | Apache Iceberg 0.12 | Apache Hudi 0.9 | Delta Lake 1.0 |
| :--- | :--- | :--- | :--- |
| 元数据组织 | 分层树：Metadata JSON -> Manifest List -> Manifest | Timeline 日志目录（`.hoodie/`）+ File Group 划分 | `_delta_log/` 线性 JSON 日志 + 每 10 次提交写 Parquet Checkpoint |
| 并发控制 | 乐观并发，靠 Catalog 原子切换 Metadata 指针 | 乐观并发（0.8+ 引入，需外部锁服务如 ZK/HMS） | 乐观并发，靠原子 rename 或底层存储锁做文件级冲突检测 |
| 更新模式 | 0.12 以 COW 为主，Format v2 MOR 处于早期阶段 | 原生区分 COW（写时合并）与 MOR（读时合并） | 开源 1.0 以 COW 为主，`MERGE INTO` 重写受影响文件 |
| 小文件与删除机制 | 快照过期、Manifest 合并；v2 引入 Position/Equality Delete | 后台 Compaction 合并 Log 与 Base File，Clean 清理旧版本 | 开源 1.0 靠 `repartition` + `dataChange=false` 重写合并小文件，`VACUUM` 清理过期文件 |
| 引擎绑定度 | 规范开放，Spark、Flink、Trino、Hive 均有较深适配 | Spark 写路径最成熟，Flink 集成在 0.9 快速完善中 | 2021 年仍重度绑定 Spark，其他引擎多以只读或连接器为主 |

### Iceberg 分层元数据树与行级删除文件

Iceberg 彻底抛开了目录列举，把整张表在任意时刻的文件集合固定在一棵不可变的元数据树上。每次提交只生成新的 `metadata.json` 并由 Catalog 原子更新当前指针，查询引擎按树逐层裁剪不需要扫描的文件：

```text
Catalog (Hive Metastore / Hadoop / JDBC)
  └─ 原子指向最新表元数据指针: v12.metadata.json
       ├─ schema、partition spec (支持隐藏分区演进)、snapshots 列表
       └─ 当前快照 -> snap-849201.avro (Manifest List)
            ├─ 记录各 Manifest 路径与分区值上下界 (规划期先做分区裁剪)
            └─ manifest-a10f.avro (Manifest File)
                 ├─ 记录单个数据文件的路径、行数、各列 min/max 与 null 计数
                 ├─ Data Files   : 00001-a10f.parquet, 00002-a10f.parquet
                 └─ Delete Files : pos-del-01.parquet / eq-del-01.parquet (Format v2)
```

基于这层元数据，Iceberg 实现了隐藏分区：建表声明 `PARTITIONED BY (days(ts))`，业务查询直接写 `WHERE ts >= TIMESTAMP '2021-11-01 00:00:00'`，引擎会自动把时间条件转换成天级分区裁剪，不再要求把 `dt` 分区列硬编码到每条 SQL 里。

Format v2（从 0.10 引入）为 MOR 引入了两类删除文件。Position Delete 记录被删行的 `(file_path, pos)` 精确位置，读表时合并开销低，但写入端必须先定位到具体数据文件和行号。

Equality Delete 则直接记录主键值或相等条件，流式写入端无需先读旧文件即可快速落盘删除记录，代价是查询端必须做等值关联过滤，读取放大明显。在 0.12 版本里，Format v2 的行级 `UPDATE` 与 `MERGE INTO` 仍偏早期，很多场景依然以 COW 批量写入为主。

### Hudi Timeline 状态机与 Index 选型

Hudi 的设计重心落在增量更新和近实时 CDC 入湖。每张表由若干 File Group 组成，每个 File Group 包含基础列存文件（Base File，通常为 Parquet）和增量行存日志（Log File，Avro 格式）。所有操作都按时间戳顺序登记在 `.hoodie/` 下的 Timeline 中，每个操作（Instant）严格走三态流转：

```text
[操作开始]                      [写入落盘中]                     [原子可见]
t1.requested  ──────────────>  t1.inflight  ──────────────>  t1.commit (COW)
                                                             t1.deltacommit (MOR)
                                                                  │
  后台异步维护任务:                                                ▼
  t2.compaction.requested -> t2.compaction.inflight -> t2.commit (Log 合并进新 Base File)
  t3.clean.requested      -> t3.clean.inflight      -> t3.clean  (按保留策略删旧版本文件)
```

流转过程中如果任务崩溃，状态停留在 `.inflight`，下次写入会自动回滚未完成的脏文件，读者则永远只看已达到 `.commit` 或 `.deltacommit` 的 Instant。

Hudi 做 upsert 必须先判断主键落在哪个 File Group，这一步由 Index 决定。默认的 `BLOOM` 索引利用 Parquet Footer 里的布隆过滤器和键值范围裁剪，适合按时间分区且更新集中在近期数据的事实表；如果历史任意分区都会被随机更新，布隆过滤器命中率下降，可以改用 `SIMPLE` 索引直接与存储文件做全量键关联；面对百亿级全局主键且要求毫秒级点查定位的场景，则通常外接 `HBASE` 索引，换取稳定延迟的同时多出一套运维组件。

### Delta Lake 事务日志与乐观并发

Delta Lake 把提交日志放在表根目录的 `_delta_log/` 下，每次提交按递增版本号生成 `00000000000000000001.json`，记录本次 `add` 和 `remove` 的数据文件及元数据变更。为了防止重放上千个 JSON 拖慢规划速度，引擎默认每 10 次提交写出一个 Parquet 格式的 Checkpoint 文件。并发写入采用乐观并发控制，若两个事务修改的文件集合互不相交则双双提交成功，出现冲突时由后提交方报错重试。

## Spark SQL 三方实操对照

在本地 Spark 3.1 测试环境下，分别挂载 Iceberg 0.12、Hudi 0.9 和 Delta Lake 1.0 运行同一张订单表的建表、更新与历史回看，能直接体会三者接口成熟度与行为差异。

### Iceberg 0.12 隐藏分区与快照回看

```sql
-- catalog lake 绑定 HiveCatalog，元数据注册到 Hive Metastore
CREATE TABLE lake.orders (
  order_id BIGINT,
  user_id  BIGINT,
  amount   DECIMAL(12,2),
  ts       TIMESTAMP
) USING iceberg
PARTITIONED BY (days(ts));

INSERT INTO lake.orders
VALUES (1001, 42, 19.90, TIMESTAMP '2021-11-01 10:00:00');

-- 通过内置元数据表查看快照演进
SELECT snapshot_id, committed_at, operation FROM lake.orders.snapshots;
```

在 Spark 3.1 搭配 Iceberg 0.12 时，SQL 语法层还不支持 `VERSION AS OF`，时间旅行需通过 DataFrame 读取选项传入 `snapshot-id` 或毫秒级 `as-of-timestamp`：

```java
Dataset<Row> history = spark.read()
        .format("iceberg")
        .option("snapshot-id", snapshotId)
        .load("lake.orders");
long oldCount = history.count();
```

### Hudi 0.9 MOR 表与流式增量更新

Hudi 0.9 加入了实验性的 Spark SQL DDL 与 DML 支持，建 MOR 表后即可用 `MERGE INTO` 模拟每日增量覆盖：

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

### Delta Lake 1.0 建表、MERGE 与时间旅行

Delta Lake 1.0 在 Spark 3.1 里的 DML 体验较为连贯，建表、`MERGE INTO` 和提交历史审计都可以直接用 SQL 完成：

```sql
CREATE TABLE delta_orders (
  order_id BIGINT,
  user_id  BIGINT,
  amount   DECIMAL(12,2),
  ts       TIMESTAMP,
  dt       DATE
) USING delta
PARTITIONED BY (dt);

INSERT INTO delta_orders
VALUES (1001, 42, 19.90, TIMESTAMP '2021-11-01 10:00:00', DATE '2021-11-01'),
       (1002, 55, 88.50, TIMESTAMP '2021-11-01 11:20:00', DATE '2021-11-01');

MERGE INTO delta_orders t
USING (
  SELECT 1001 AS order_id, 42 AS user_id, 29.90 AS amount,
         TIMESTAMP '2021-11-01 12:00:00' AS ts, DATE '2021-11-01' AS dt
) u
ON t.order_id = u.order_id AND t.dt = u.dt
WHEN MATCHED THEN UPDATE SET t.amount = u.amount, t.ts = u.ts
WHEN NOT MATCHED THEN INSERT *;

-- 查看提交历史
DESCRIBE HISTORY delta_orders;
```

在本地 Spark 3.1 测试会话中执行 `DESCRIBE HISTORY delta_orders`，返回的版本审计输出清晰记录了每次操作及指标：

```text
+-------+-----------------------+---------+----------------------------------+----------------------------------------------------+
|version|timestamp              |operation|operationParameters               |operationMetrics                                    |
+-------+-----------------------+---------+----------------------------------+----------------------------------------------------+
|2      |2021-11-08 14:22:18.412|MERGE    |{predicate -> ((t.order_id = ...)}|{numTargetRowsUpdated -> 1, numTargetFilesAdded -> 1}|
|1      |2021-11-08 14:21:05.109|WRITE    |{mode -> Append}                  |{numFiles -> 1, numOutputRows -> 2}                 |
|0      |2021-11-08 14:20:11.003|CREATE...|{partitionBy -> ["dt"]}           |{}                                                  |
+-------+-----------------------+---------+----------------------------------+----------------------------------------------------+
```

开源 Delta Lake 1.0 搭配 Spark 3.1 时，SQL 语法层尚不支持 `VERSION AS OF`，按版本回查快照需通过 DataFrame API 传入 `versionAsOf` 或 `timestampAsOf`。小文件合并在开源 1.0 中也没有内置命令，通常按分区读取后以 `repartition` 配合 `option("dataChange", "false")` 重写合并，再由 `VACUUM` 清理超出保留窗口的旧文件：

```scala
val history = spark.read
  .format("delta")
  .option("versionAsOf", 1)
  .load("/warehouse/delta_orders")

// 开源 1.0 按分区重写合并小文件，dataChange=false 避免下游流读误判为数据变更
spark.read
  .format("delta")
  .load("/warehouse/delta_orders")
  .where("dt = '2021-11-01'")
  .repartition(4)
  .write
  .format("delta")
  .mode("overwrite")
  .option("replaceWhere", "dt = '2021-11-01'")
  .option("dataChange", "false")
  .save("/warehouse/delta_orders")
```

对照执行耗时可以发现三者取向非常鲜明：同等更新量下，Hudi MOR 写入延迟最低，但未触发 Compaction 前读取端要实时合并 Log 文件；Delta Lake 的 `MERGE INTO` 写法顺手，由于开源 1.0 采用写时重写整文件，热点分区频繁更新会产生可观的写放大；Iceberg 元数据裁剪能力强，高频提交后若不定期做快照过期与 Manifest 合并，规划耗时也会慢慢抬头。

## 选型维度与日常运维边界

表格式选型要先看写入特征和消费引擎矩阵。如果链路以每日批量追加、偶发整批重跑为主，三者都能胜任，优先选择与现有计算引擎衔接最紧密的方案。面对来自业务库 CDC 或消息队列的持续低延迟 upsert，Hudi 的 MOR 表配合 Index 与增量拉取机制最为成熟。

当同一份数据需要同时被 Spark、Flink、Trino 和 Hive 读取，且业务高度依赖隐藏分区演进和列级统计裁剪时，Iceberg 的开放表规范更有长期优势。团队如果重度围绕 Spark 及配套商业工具构建数仓，Delta Lake 的上手与迁移成本最低。

### 避不开的后台维护任务

数据湖表建好只是起点，日常维护如果缺失，查询性能往往在几周内退化：

- 小文件治理：高频微批写入很快攒出大量几十 KB 的碎文件，Iceberg 需要定时跑 `rewriteDataFiles` 与 `rewriteManifests`，Hudi 要合理配置 Compaction 调度周期，Delta 开源 1.0 需按分区用 `repartition` 配合 `option("dataChange", "false")` 重写合并。
- 历史版本清理：时间旅行依赖保留历史快照与旧数据文件，存储成本会持续累加，Iceberg 需定时执行快照过期与孤儿文件清理，Hudi 依赖 Clean 策略，Delta 则需规划 `VACUUM` 保留窗口。
- 对象存储并发提交：HDFS 的 `rename` 具备原子性，S3、OSS 等对象存储却不具备目录级原子重命名，多作业并发写同一张表时必须核实 Catalog 或外部锁服务（如 Hive Metastore 锁、DynamoDB/ZooKeeper 锁）是否启用，防止两个提交互相覆盖元数据。

数据湖并不是替代传统数仓的万能方案。对于每天只追加一次、下游全为固定 T+1 报表的离线表，普通 Hive 分区表加调度重跑依然简单稳定；只有当行级更新、迟到补数、多引擎共享和审计回溯成为刚需时，引入这些表格式才划算。

## 参考文档

- [Apache Iceberg Table Spec](https://github.com/apache/iceberg/blob/main/format/spec.md)
- [Apache Hudi Documentation — Table & Query Types](https://hudi.apache.org/docs/table_types/)
- [Delta Lake Protocol Specification](https://github.com/delta-io/delta/blob/master/PROTOCOL.md)
- [Databricks Blog — Open Sourcing Delta Lake](https://www.databricks.com/blog/2019/04/24/open-sourcing-delta-lake.html)
