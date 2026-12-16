---
title: "Kudu + Impala 实时分析入门"
date: 2021-12-14 23:20:00
description: "从 Kudu 的 Tablet、列式存储与 MRS 模型讲到 Impala 的元数据缓存和执行特点，结合建表、UPSERT 与统计信息等命令示例，对比 HBase 和 ClickHouse 的定位差异与适用边界。"
categories:
  - 大数据
tags:
  - Kudu
  - Impala
  - CDH
cover: /img/covers/kudu-impala-realtime-analytics.svg
---

之前有一张订单状态明细表，上游持续推送状态变更，白天客服要按订单号查最新状态，运营又要按小时、按渠道出聚合报表。放 HBase 里按订单号点查很快，但出报表要全表扫出来在应用层算；放 Hive 里报表好写，可数据要等批量任务落分区，刚变更的订单查不到。CDH 6.x 集群里已经有 Kudu 和 Impala，我花了两周做了一个小范围原型，把两者的边界摸了一遍。

<!-- more -->

## Kudu 的存储模型：Tablet、列存与 MRS

Kudu 是主从架构，Master 负责元数据、表位置和副本调度，Tablet Server 实际存数据。表按主键水平切成若干 Tablet，每个 Tablet 有多个副本，副本之间用 Raft 协议选主并同步日志，默认三副本时能容忍一个节点故障。数据分布由建表时的分区规则决定：可以按主键哈希分区打散写入，也可以按时间范围分区做裁剪，实际业务通常是哈希加范围的组合。

存储层面 Kudu 常被称作 MRS（Mutable Random-access Storage，可变随机访问存储）：它既支持按主键随机读取和更新，也按列组织数据供大范围扫描。写入先进入内存中的 MemRowSet，一个按主键排序的行式结构；MemRowSet 刷盘后变成不可变的 DiskRowSet，按列存成多个 CFile，并附带布隆过滤和最小最大索引。后续的更新和删除不会原地改 CFile，而是写进 DeltaMemStore，定期刷成 DeltaFile，由后台 compaction 把基础列数据和增量合并。这个模型决定了 Kudu 的能力边界：按主键点查、更新、删除和中小范围扫描都很合适，但它不是为海量宽表聚合而生的，大量历史全扫描的性能不如专用列存引擎。

## Impala 的查询路径与元数据问题

Impala 的每个查询由 Coordinator 节点解析成执行计划片段，分发给各台 Impala Daemon 并行执行，直接读 HDFS 或 Kudu 上的数据块，没有 MapReduce 的作业启动和落盘开销，所以交互式延迟通常能控制在秒级。查 Kudu 表时，Impala 会把过滤条件下推给 Tablet Server，让它只返回满足条件的行和列。

真正容易踩坑的是元数据。Impala 自己有一层元数据缓存，表结构、分区列表和统计信息来自 catalogd，而不是每次查询都去问 Hive Metastore 或 Kudu Master。外部系统改了表结构或加删分区，Impala 未必立刻知道，查询会报“表不存在”或者读不到新分区。这时需要执行 `INVALIDATE METADATA 表名` 让指定表失效重载，或者在表很多、确认影响可控时刷新单表或单分区。另一个关键命令是 `COMPUTE STATS`，没有统计信息时 Impala 只能按默认行数估算 join 顺序和内存，容易选错广播或 shuffle，出现内存超限。

## 建表、写入与查询

下面的例子按天做范围分区，再对设备号做哈希分桶。范围分区让查询按时间裁剪，哈希分桶避免某一天内所有写入都落到同一个 Tablet：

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

要注意 Kudu 的主键一旦写入就不能修改，像状态从“待支付”改成“已支付”这种变更，要么把状态放在非主键列里做更新，要么接受每次变更插一行带版本号的记录。表的分区数也不是越多越好，Tablet 太多会加重 Master 的调度和客户端元数据开销；分区太少又会出现读写热点。Kudu 还依赖 WAL 和元数据目录，磁盘写入延迟直接决定提交延迟，容器或虚拟机上如果没有独立的本地盘，性能波动会很明显。

## 和 HBase、ClickHouse 的定位区别

把三者放在一起比较，定位差别很清楚。HBase 是宽列 KV，强在按 RowKey 点查和高并发随机写，但扫描是行式的，没有 SQL 层，做聚合要自己写协处理器或者在外部计算。Kudu 补上了列式扫描和 SQL 支持，同时保留按主键更新，适合“需要频繁变更、又需要 SQL 分析和范围查询”的明细数据。

ClickHouse 则是典型的列式分析引擎，MergeTree 按列压缩、按块合并，百万行聚合非常快，批量导入吞吐也高；但它的更新是异步 mutation，不适合高并发按主键逐条 upsert，join 和大并发点查也不是它的强项。到了 2021 年，Impala 的查询延迟和 Kudu 的写入延迟仍然是这套组合的主要卖点，代价是组件多、元数据需要人工刷新、集群运维要同时盯 HDFS、Kudu 和 Impala 三套状态。如果业务只是“日志只追加、查询做聚合”，直接上 ClickHouse 更省心；如果是“明细经常更新、要实时按主键查”，Kudu + Impala 比 HBase 加自研计算层划算得多。选型时我会先问数据的更新频率，再问查询是点查还是聚合，这两个答案基本就能把三者分开。
