---
title: "Hive 数据仓库入门：分区、分桶与 ORC"
date: 2021-02-23 12:16:00
description: "从一次误写日期函数导致全表扫描的报表事故说起，讲清 Hive 分区与分桶的物理含义、ORC 列式格式的索引与压缩机制，以及动态分区小文件、数据倾斜等数仓日常问题。"
categories:
  - 大数据
tags:
  - Hive
  - 数据仓库
cover: /img/covers/hive-partition-bucket-orc.svg
---

凌晨的报表任务扫了近两 T 数据，而实际只需要一天的分区。排查发现 SQL 写成了 `WHERE to_date(create_time) = '2021-02-20'`，分区列 `dt` 根本没出现在过滤条件里。Hive 的分区就是 HDFS 上的目录，查询不写分区条件，优化器只能把所有目录都读一遍。理解表模型和存储格式，是使用 Hive 时最基础也最值钱的一课。

<!-- more -->

## 表模型与分区：目录即分区

Hive 把表映射为 HDFS 目录，表的元数据（列、类型、分区、存储格式、SerDe）存在 Metastore 里。内部表由 Hive 管理数据生命周期，删表会连数据一起删；外部表只删除元数据，底层文件保留。ODS 层接入原始数据一般用外部表，避免误操作把源数据清掉；DWD/DWS 层加工后的表用内部表更方便管理。

分区列是虚拟列，不出现在数据文件里，而是体现在目录名中，例如 `.../order_detail/dt=2021-02-20/part-00000`。查询时分区裁剪会只读匹配的目录，扫描量和分区粒度直接相关。分区字段的选择要贴合主要过滤条件（日期、业务线、地区），且基数不能太高，否则会产生海量小目录和小文件。

分区有两种写入方式：

- **静态分区**：`INSERT OVERWRITE TABLE t PARTITION (dt='2021-02-20') SELECT ...`，一次写一个已知分区，适合补数和重跑。
- **动态分区**：分区值来自 SELECT 的最后一列，一次写多个分区。默认 `hive.exec.dynamic.partition.mode=strict`，要求至少有一个静态分区，防止全表覆盖；真实使用中通常设为 `nonstrict`，同时限制 `hive.exec.max.dynamic.partitions`，避免一个 SQL 生成几十万个分区。

## 分桶：按哈希固定切分

分桶（Bucketing）是按指定列的哈希值把数据切成固定数量的文件：`CLUSTERED BY (user_id) INTO 32 BUCKETS`。和分区按值切目录不同，分桶数是建表时确定的，写入数据的桶数不会随数据增长自动增加（普通表需要自己维护）。

分桶主要解决几类问题：一是采样，`TABLESAMPLE(BUCKET 1 OUT OF 32 ON user_id)` 可以只读一个桶做数据探查；二是 Bucket Map Join，小表的桶数是大表分桶基数的整数倍时，可以在 map 端按桶直接 join；三是 Sort-Merge-Bucket（SMB）Join，两侧都按 join key 分桶且有序时，可以桶对桶归并，省掉 Shuffle。后者需要表在建表时 `SORTED BY` 或在写入时保证顺序，日常最容易踩的坑是以为建了分桶就自动走桶 join，实际上还要 `hive.optimize.bucketmapjoin`、`hive.optimize.bucketmapjoin.sortedmerge` 等配置配合，且桶数关系必须满足。分桶还有倾斜风险：join key 分布不均会让某个桶特别大，和分区一样需要关注数据分布。

## ORC：列式存储与索引

ORC（Optimized Row Columnar）是 Hive 生态里最常用的列式格式。一个 ORC 文件由若干 stripe 组成，每个 stripe 包含索引区和数据区；数据按列组织，同一列的值连续存放，因此查询只读涉及的列，压缩率也高。每列根据类型选择编码：整型常用 RLE 或增量编码，字符串用字典编码，浮点用 Gorilla 之类的编码；压缩默认 ZLIB，也可以选 SNAPPY 换取更快的解压速度。

ORC 为过滤提供了三层帮助：每个 stripe 和 row group（默认 10000 行）记录列级的 min/max 统计；stripe 底部有轻量索引；还可以为列开启 Bloom Filter。配合 Hive 谓词下推，扫描时能跳过明显不满足条件的 stripe 和 row group。列式格式与 `hive.vectorized.execution.enabled` 向量化执行结合，能一次处理一批行，降低 JVM 分支预测失败和对象装箱开销。

```sql
CREATE EXTERNAL TABLE dwd_order_detail (
  order_id   BIGINT,
  user_id    BIGINT,
  amount     DECIMAL(12,2),
  status     STRING
)
PARTITIONED BY (dt STRING)
CLUSTERED BY (user_id) INTO 32 BUCKETS
STORED AS ORC
LOCATION 'hdfs:///warehouse/dwd/order_detail';

SET hive.exec.dynamic.partition=true;
SET hive.exec.dynamic.partition.mode=nonstrict;
SET hive.exec.max.dynamic.partitions=2000;
SET hive.exec.max.dynamic.partitions.pernode=500;

INSERT OVERWRITE TABLE dwd_order_detail PARTITION (dt)
SELECT order_id, user_id, amount, status, to_date(create_time) AS dt
FROM ods_order
WHERE create_time >= '2021-02-01 00:00:00';
```

ORC 与 Parquet 怎么选，主要看生态：如果主要查询引擎是 Hive 和 Tez，ORC 的索引、向量化和统计信息支持更完整；如果还要给 Spark、Presto、Impala 共用，Parquet 的跨引擎兼容性更好。同一个数仓里混用没问题，但同一层的表尽量统一。

## 日常坑点与排查

**小文件。** 动态分区写入时，每个写入 task 会在每个分区下生成一个文件，分区多、并发高时小文件数量迅速膨胀，拖慢 NameNode 和后续查询。缓解手段包括：写入前按分区键 `DISTRIBUTE BY dt` 减少每个分区被多个 reducer 写入的概率；开启合并参数（`hive.merge.mapfiles`、`hive.merge.mapredfiles`、`hive.merge.size.per.task`）；或者用 Spark 写 Hive 表，配合 AQE 和 `repartition` 控制输出文件数。

**数据倾斜。** join key 含大量 NULL 或少数热点值会让个别 reducer 耗时远超其他。处理思路是先把 NULL 过滤或替换成随机值，热点 key 做两阶段聚合或拆表，必要时开启 `hive.groupby.skewindata=true` 让 group by 先随机分发再二次聚合。框架配置只能缓解，根治还是要从数据分布入手。

**列裁剪与分区过滤要写对。** `SELECT *` 会让 ORC 读取所有列；对分区列使用函数会导致裁剪失败；`EXPLAIN` 里可以直接看到读取的分区列表和 operator 树，排查扫描量大时先看它。另外，分区不是越细越好，按小时分区要权衡小文件数量，必要时用“日期 + 分桶”组合替代过细分区。
