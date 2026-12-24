---
title: "Kudu + Impala 实时分析入门"
date: 2021-12-14 23:20:00
description: "从 Kudu 的 Tablet、列式存储与 MemRowSet 结构讲到 Impala 的元数据缓存和执行特点，结合建表、UPSERT 与统计信息示例，对比 HBase 和 ClickHouse 的定位差异与适用边界。"
categories:
  - 大数据
tags:
  - Kudu
  - Impala
  - CDH
cover: /img/covers/kudu-impala-realtime-analytics.svg
---

订单状态明细这类数据有一个典型矛盾：白天客服要按订单号查最新状态，运营又要按小时、按渠道出聚合报表。放 HBase 里按订单号点查很快，但出报表要全表扫出来在应用层算；放 Hive 里报表好写，可数据要等批量任务落分区，刚变更的订单查不到。CDH 集群里的 Kudu + Impala 针对的正是“明细频繁更新，又要 SQL 实时分析”这类场景。

<!-- more -->

## Kudu 的存储模型：Tablet、列存与 MemRowSet

Kudu 是主从架构，Master 负责元数据、表位置和副本调度，Tablet Server 实际存数据。表按主键水平切成若干 Tablet，每个 Tablet 有多个副本，副本之间用 Raft 协议选主并同步日志，默认三副本时能容忍一个节点故障。数据分布由建表时的分区规则决定：可以按主键哈希分区打散写入，也可以按时间范围分区做裁剪，实际业务通常是哈希加范围的组合。

存储层面 Kudu 常被描述为“可变随机访问”和列式扫描的结合，内部结构更接近分层 LSM。写入先进入内存中的 MemRowSet（常缩写为 MRS），它是按主键排序的行式 B-Tree，插入后立即对后续读取可见。MemRowSet 写满后刷盘变成不可变的 DiskRowSet，数据按列存成多个 CFile；Tablet 用区间树定位候选 DiskRowSet，再查每个 RowSet 的主键布隆过滤，最后在 RowSet 内定位 rowid。后续对已落盘行的更新和删除不会原地修改 CFile，而是写进内存中的 DeltaMemStore，定期刷成 DeltaFile，读的时候把基础列数据和增量记录合并；后台 compaction 再把多个 delta 合进基础数据。这个分层决定了 Kudu 的能力边界：按主键点查、更新、删除和中小范围扫描都很合适，但它不是为海量宽表全扫描而生的，大批量历史扫描的性能不如专用列存引擎。

## Impala 的查询路径与元数据缓存

Impala 的每个查询由 Coordinator 节点解析成执行计划片段，分发给各台 Impala Daemon 并行执行，直接读 HDFS 或 Kudu 上的数据块，没有 MapReduce 的作业启动和落盘开销，所以交互式延迟通常能控制在秒级。查 Kudu 表时，Impala 会把过滤条件下推到 Tablet Server，让它只返回满足条件的行和列；catalogd 负责从 Hive Metastore 收集表结构、分区和统计信息，并广播给各 Coordinator 的元数据缓存，StateStore 负责集群成员和健康状态。

元数据缓存是最容易出错的地方。Impala 不会每次查询都去问 Hive Metastore 或 Kudu Master，外部系统改了 HDFS 上的文件、分区或表结构，Impala 未必立刻知道，查询会报“表不存在”或者读不到新分区。这里要分清两条命令的职责：

- `REFRESH events`（或 `REFRESH events PARTITION (...)`）用于外部新增、删除、修改了数据文件或分区，同步重载该表的元数据并广播到所有 Coordinator，开销比全量加载小。
- `INVALIDATE METADATA events` 用于外部执行了 `ALTER TABLE` 等表结构变更，先异步丢弃缓存元数据，下一次查询再重新加载；影响范围大，表多时不要随手执行不带表名的全局语句。

Kudu 表还有一点不同：分区的管理和数据变更由 Kudu 自己维护，直接通过 Kudu API 增删改数据不需要跑 `REFRESH` 或 `INVALIDATE METADATA`，只有改了 Kudu 表结构才需要刷新。另一个关键命令是 `COMPUTE STATS`，没有统计信息时 Impala 只能按默认行数估算 Join 顺序和内存，容易选错广播或 Shuffle，导致内存超限；大批量导入后要执行，分区表还可以考虑 `COMPUTE INCREMENTAL STATS`，只重算变化的分区。

## 建表、写入与查询

建表示例按月做范围分区，再对设备号做哈希分桶。范围分区让查询按时间裁剪，哈希分桶避免单月内所有写入都落到同一个 Tablet：

```sql
-- Impala 中创建 Kudu 表：主键由时间戳和设备号组成
CREATE TABLE events (
  event_time TIMESTAMP,
  device_id  BIGINT,
  metric     DOUBLE,
  PRIMARY KEY (event_time, device_id)
)
PARTITION BY HASH (device_id) PARTITIONS 8,
RANGE (event_time) (
  PARTITION VALUES < '2021-12-01',
  PARTITION '2021-12-01' <= VALUES < '2022-01-01'
)
STORED AS KUDU
TBLPROPERTIES ('kudu.master_addresses' = 'kudu-master:7051');

-- 有则更新、无则插入；主键列本身不能更新
UPSERT INTO events (event_time, device_id, metric)
VALUES (NOW(), 10001, 36.5);

-- 大批量导入后必须更新统计信息，Impala 的 join 规划依赖它
COMPUTE STATS events;
```

范围分区只声明到 2022-01-01 为止，最后一个分区有上界，也没有兜底的末尾分区，时间越过后写入会直接报找不到分区。生产上需要提前建好下一批月分区，或者用 `ALTER TABLE events ADD RANGE PARTITION ...` 滚动增加；哈希分区数 8 意味着每个月分区会切成 8 个 Tablet（示例中两个范围分区合计 16 个 Tablet），数据保留周期一长，Tablet 总数会持续增长，若改成按天分区更要留意单节点 Tablet 上限，需要按保留周期合理选择范围粒度或定期删除旧分区。在 CDH 集群里 `kudu.master_addresses` 通常由 Impala 的 `--kudu_master_hosts` 统一配置，单条建表时写的 `TBLPROPERTIES` 适合独立测试环境。

查询时尽量让时间条件落在范围分区上，并按需选择列：

```sql
-- 示例查询：最近一天每台设备的峰值指标
SELECT device_id, MAX(metric) AS peak
FROM events
WHERE event_time >= '2021-12-13 00:00:00'
  AND event_time <  '2021-12-14 00:00:00'
GROUP BY device_id
ORDER BY peak DESC
LIMIT 20;
```

Kudu 的主键一旦写入就不能修改，像状态从“待支付”改成“已支付”这种变更，要么把状态放在非主键列里做更新，要么接受每次变更插一行带版本号的记录。`INSERT INTO` 和 `UPSERT INTO` 的差别也在补数时容易踩到：Impala 往 Kudu 表执行 `INSERT` 时，遇到已存在的主键会丢弃新行并给出 warning，不会报错，更不会覆盖旧行；要替换已有行必须显式用 `UPSERT INTO`，而且 `INSERT OVERWRITE` 不能用于 Kudu 表。Kudu 还依赖 WAL 和元数据目录，磁盘写入延迟直接决定提交延迟，容器或虚拟机上如果没有独立的本地盘，性能波动会很明显；Tablet Server 的内存也要预留 block cache 和写入缓冲，不然 compaction 和随机读会互相挤占。

## 和 HBase、ClickHouse 的定位区别

把三者放在一起比较，定位差别很清楚。HBase 是宽列 KV，强在按 RowKey 点查和高并发随机写，但扫描是行式的，没有 SQL 层，做聚合要自己写协处理器或者在外部计算。Kudu 补上了列式扫描和 SQL 支持，同时保留按主键更新，适合“需要频繁变更、又需要 SQL 分析和范围查询”的明细数据。

ClickHouse 则是典型的列式分析引擎，MergeTree 按列压缩、按块合并，百万行聚合非常快，批量导入吞吐也高；但它的更新是异步 mutation，会重写数据部件，`ReplacingMergeTree` 的去重也是后台最终一致，不适合高并发按主键逐条 upsert，join 和大并发点查也不是它的强项。Impala 的查询延迟和 Kudu 的写入延迟仍是这套组合的主要卖点，代价是组件多、元数据需要人工刷新、集群运维要同时盯 HDFS、Kudu 和 Impala 三套状态。如果业务只是“日志只追加、查询做聚合”，直接上 ClickHouse 更省心；如果是“明细经常更新、要实时按主键查”，Kudu + Impala 比 HBase 加自研计算层划算得多。选型时先问数据的更新频率，再问查询是点查还是聚合，这两个答案基本就能把三者分开。

## 参考文档

- [Apache Kudu — Schema Design](https://kudu.apache.org/docs/schema_design.html)
- [Apache Kudu — Using Apache Kudu with Apache Impala](https://kudu.apache.org/docs/kudu_impala_integration.html)
- [Apache Impala — Using Impala to Query Kudu Tables](https://impala.apache.org/docs/build/html/topics/impala_kudu.html)
- [Cloudera Blog — Apache Kudu Read & Write Paths](https://www.cloudera.com/blog/technical/apache-kudu-read-write-paths.html)
- [Apache Kudu Blog — Transparent Hierarchical Storage Management with Apache Kudu and Impala](https://kudu.apache.org/2019/03/05/transparent-hierarchical-storage-management-with-apache-kudu-and-impala.html)
