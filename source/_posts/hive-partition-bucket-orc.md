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

报表任务扫了近两 T 数据，业务实际只需要一天的分区。排查发现 SQL 写成了 `WHERE to_date(create_time) = '2021-02-20'`，分区列 `dt` 根本没出现在过滤条件里，Hive 只能把所有分区目录都读一遍。Hive 的分区对应 HDFS 目录；缺少分区过滤条件时无法按目录裁剪。排查慢查询与存储开销时，需要同时核对表模型、分区条件和存储格式。

<!-- more -->

## 表模型与分区：目录即分区

Hive 把表映射为 HDFS 目录，表的元数据（列、类型、分区、存储格式、SerDe）存在 Metastore 里。内部表由 Hive 管理数据生命周期，删表会连数据一起删；外部表只删除元数据，底层文件保留。ODS 层接入原始数据一般用外部表，避免误操作把源数据清掉；DWD/DWS 层加工后的表用内部表更方便管理。

普通非事务表里，分区列是虚拟列，值不写进数据文件，只体现在目录名中，例如 `.../order_detail/dt=2021-02-20/part-00000`。

查询时分区裁剪会只读匹配的目录，扫描量和分区粒度直接相关。分区字段的选择要贴合主要过滤条件（日期、业务线、地区），且基数不能太高，否则会产生海量小目录和小文件。分区过细和分区不合理都会拖慢作业：比如按小时分区却只按天查询，分区数量涨了几十倍，每个分区里只有几 MB 文件。

分区有两种写入方式：

- **静态分区**：`INSERT OVERWRITE TABLE t PARTITION (dt='2021-02-20') SELECT ...`，一次写一个已知分区，适合补数和重跑。
- **动态分区**：分区值来自 SELECT 的最后一列，一次写多个分区，SELECT 里动态分区列必须按顺序放在最后。默认 `hive.exec.dynamic.partition.mode=strict`，要求至少有一个静态分区，防止一条语句把全表覆盖；真实使用中通常先开启 `hive.exec.dynamic.partition`，再把 mode 设为 `nonstrict`，同时限制 `hive.exec.max.dynamic.partitions`（默认 1000）和 `hive.exec.max.dynamic.partitions.pernode`（默认 100），避免一个 SQL 生成几十万个分区把 NameNode 打挂。

## 分桶：按哈希固定切分

分桶（Bucketing）是按指定列的哈希值把数据切成固定数量的文件：`CLUSTERED BY (user_id) INTO 32 BUCKETS`。和分区按值切目录不同，分桶数是建表时确定的，写入数据的桶数不会随数据增长自动增加。桶编号由 `(hash(分桶列) & Integer.MAX_VALUE) % 桶数` 决定，最终文件里每个桶对应一个文件，读者不用打开全部数据就能知道哪些 key 可能落在哪个桶。

Hive 0.x/1.x 写入分桶表需要 `hive.enforce.bucketing=true` 和 `hive.enforce.sorting=true`，Hive 2.x 移除了这两个开关，写入时默认强制按桶和排序列组织；另外 Hive 3 新表默认使用 Murmur3 的第二版分桶哈希，老表保留第一版，跨版本或跨引擎读写分桶表时要确认分桶版本一致，否则桶编号会对不上。

分桶主要解决几类问题：一是采样，`TABLESAMPLE(BUCKET 1 OUT OF 32 ON user_id)` 可以只读一个桶做数据探查；二是 Bucket Map Join，两张表按 join key 分桶，且一张表的桶数是另一张表的整数倍（相等也可以），配合 `hive.optimize.bucketmapjoin=true` 和 MAPJOIN 提示，可以在 map 端按桶直接 join，大表不移动，只把对应桶的小表数据加载进来；

三是 Sort-Merge-Bucket（SMB）Join，两侧都按 join key 分桶且桶内按 join key 有序、桶数完全相同，就可以桶对桶归并，省掉 Shuffle，也不受小表必须放进内存的限制。

SMB 需要建表时声明 `SORTED BY`，查询前设置 `hive.optimize.bucketmapjoin=true`、`hive.optimize.bucketmapjoin.sortedmerge=true` 和 `hive.input.format=org.apache.hadoop.hive.ql.io.BucketizedHiveInputFormat`，
不用 hint 时还要确认 `hive.auto.convert.sortmerge.join=true`。

容易误判的地方是以为建了分桶就自动走桶 join：Hive 只检查元数据，不会验证文件是否真的按桶和顺序写好，桶关系或排序不对时轻则退化成普通 join，重则结果错误。可以用 `DESCRIBE FORMATTED` 确认分桶列、桶数和 bucketing_version，再用 `EXPLAIN` 看计划里是否出现对应的 bucket map join 算子。

## ORC：列式存储与索引

ORC（Optimized Row Columnar）是 Hive 里最常用的列式格式。一个 ORC 文件以 `ORC` 魔数开头，主体由若干 stripe 组成，文件尾部依次是元数据、footer 和 postscript：footer 记录所有 stripe 的偏移、行数和每列的 count/min/max/sum 统计，postscript 不压缩，保存压缩算法和 footer 长度等读取入口信息，所以读 ORC 实际上是从文件尾部往前解析。

每个 stripe 内部依次是索引流、按列组织的数据流和 stripe footer；同一列的值连续存放，查询只读涉及的列，压缩率也高。

ORC 为过滤提供了多层帮助。每个 stripe 的索引流里包含每列的 row group 索引，默认每 10000 行（`orc.row.index.stride`）记录一次行位置和该行组的 min/max；数据流本身按压缩块切分，满足条件的块可以不完整解压；

对高基数列还可以通过 `orc.bloom.filter.columns` 开启 Bloom Filter（误判率由 `orc.bloom.filter.fpp` 控制），跳过 min/max 无法区分但实际不匹配的行组。配合 Hive 谓词下推，扫描阶段可以直接跳过不满足条件的 stripe 和 row group。

每列还会按类型选择编码：整型常用 RLE 或增量编码，字符串基数低时用字典编码、基数高时退回直接编码，浮点列在 ORC v1 中则直接按 IEEE 754 原始小端字节存储，再交由外层压缩块压缩。压缩默认使用 ZLIB（`orc.compress` 可选 NONE、ZLIB、SNAPPY 等），SNAPPY 解压更快、压缩率略低，可以按 CPU 和存储的权衡选择；默认 stripe 大小 64MB，stripe 太小会增加打开文件的开销，太大则影响并行度和行组裁剪的收益。

列式格式与 `hive.vectorized.execution.enabled` 向量化执行结合，能一次处理一批 1024 行，降低 JVM 分支预测失败和对象装箱开销。向量化默认值随版本变化：Hive 2.x 默认关闭、需要显式打开，Hive 3.0 起默认开启，并且要求表是 ORC 格式、列类型在支持列表里，遇到不支持的类型会回退到逐行执行。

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

ORC 与 Parquet 怎么选，主要看生态：如果主要查询引擎是 Hive 和 Tez，ORC 的索引、向量化和统计信息支持更完整，Hive 的 ACID 事务表也依赖 ORC 存储；如果还要给 Spark、Presto、Impala 共用，Parquet 的跨引擎兼容性更好。同一个数仓里混用没问题，但同一层的表尽量统一。

## 小文件、倾斜与扫描量异常

小文件是动态分区写入绕不开的问题。每个写入 task 会在每个分区下生成一个文件，分区多、并发高时小文件数量迅速膨胀，拖慢 NameNode 和后续查询。缓解手段包括：写入前按分区键 `DISTRIBUTE BY dt`，让同一个分区的数据集中到少数 reducer，减少每个分区被多个 task 写入的概率；

开启合并参数（`hive.merge.mapfiles` 默认开启，`hive.merge.mapredfiles` 默认关闭需要打开，配合 `hive.merge.size.per.task` 默认 256MB、`hive.merge.smallfiles.avgsize` 默认 16MB）；或者用 Spark 写 Hive 表，配合 AQE 和 `repartition` 控制输出文件数。源头上控制分区粒度和每日增量文件数，比事后合并更有效。

数据倾斜的表现是 join key 含大量 NULL 或少数热点值，个别 reducer 耗时远超其他。处理思路是先把 NULL 过滤或替换成随机值，热点 key 做两阶段聚合或拆表，必要时开启 `hive.groupby.skewindata=true` 让 group by 先随机分发再二次聚合。

join 侧可以打开 `hive.optimize.skewjoin=true`，当同一个 key 的行数超过 `hive.skewjoin.key`（默认 100000）时，将倾斜 key 分离到后续 map join 作业。配置调整后仍需核对 key 分布和热点值的处理方式。

列裁剪与分区过滤也要写对。`SELECT *` 会让 ORC 读取所有列；对分区列使用函数会导致裁剪失败；时间列做范围过滤时用半开区间，别把列包进函数里。排查扫描量异常时，用 `EXPLAIN`（必要时 `EXPLAIN EXTENDED`）看 TableScan 的过滤条件和分区信息，再结合任务实际读取的文件数或 split 数确认裁剪是否发生。另外，分区不是越细越好，按小时分区要权衡小文件数量，必要时用“日期分区 + 分桶”的组合替代过细分区。

小文件导致调度和打开文件的开销时，增加 reducer 内存或调整队列难以减少文件数量，应回到写入端控制输出文件数并合并小文件。

## 参考文档

- [Apache Hive — LanguageManual DDL](https://cwiki.apache.org/confluence/spaces/Hive/pages/27362034/LanguageManual+DDL)
- [Apache Hive — LanguageManual ORC](https://cwiki.apache.org/confluence/spaces/Hive/pages/31818911/LanguageManual+ORC)
- [Apache Hive — Configuration Properties](https://cwiki.apache.org/confluence/spaces/Hive/pages/27842758/Configuration+Properties)
- [Apache ORC — ORC Specification v1](https://orc.apache.org/specification/ORCv1/)
- [ORCFile in HDP 2: Better Compression, Better Performance](https://www.cloudera.com/blog/technical/orcfile-in-hdp-2-better-compression-better-performance.html)
