---
title: "Paimon 入门：流式湖仓存储"
date: 2024-06-22 20:43:00
description: "介绍流式湖仓的 LSM 表结构、主键表与合并引擎、变更日志生成方式，以及用 Flink SQL 做流批读写和 CDC 入湖的实践，梳理合并、快照和分桶上的常见误区。"
categories:
  - 大数据
tags:
  - Paimon
  - 数据湖
cover: /img/covers/paimon-streaming-lakehouse.svg
---

用 Flink 把业务库 CDC 写进 Hive 一直有几个难受的地方：更新一条订单要重写整个分区，小文件越积越多，下游想实时读变化只能再接一条 Kafka 链路，批任务和流任务各维护一份数据。Apache Paimon（前身是 Flink Table Store）想解决的正是这件事：在对象存储或 HDFS 上用 LSM 结构直接存可更新的表，让 Flink 流写、流读、批读都落到同一份数据上。以 Paimon 0.7 和 Flink 1.18 为例，把核心机制和几个容易配错的参数过一遍。

<!-- more -->

## LSM 表在对象存储上怎么工作

传统数据湖文件一旦写出就不可变，更新只能追加新文件或合并重写；Paimon 把每个桶（bucket）当成一棵 LSM 树来管理。写入时数据先进入内存缓冲区，缓冲区满或触发检查点时刷成有序的数据文件落到文件系统上，形成 Level 0 的多个有序文件；后台的 compaction 再把它们合并成更大、更有序的文件。主键表在合并时按主键去重，只保留最新版本的记录。因为文件不可变，Paimon 用快照（snapshot）记录某一时刻由哪些 manifest 和文件组成，读请求先取快照再读文件，天然得到快照隔离和时间旅行能力。

表按桶划分，固定桶模式下主键经过哈希决定落在哪个桶，因此同一个主键永远落在同一个桶里，去重只需要在桶内局部完成，不需要跨节点比对。桶既是写入并行度的单位，也是读取和 compaction 的单位。Paimon 从 0.6 起把 `bucket` 默认值改成了 `-1`（动态桶模式），按 `dynamic-bucket.target-row-num` 自动扩桶，省去了提前估桶数的麻烦，但它默认只允许单个写入作业，还要维护 key 到桶的索引，内存和本地磁盘都有额外成本。多作业并发写或数据规模可预估时，通常仍显式指定固定桶数：桶太少并行度上不去，桶太多每个桶都产生小文件，compaction 和元数据开销都会变大，经验上让单个桶承载 200MB 到 1GB 数据比较合适。固定桶数也不是建完就定死：可以用 `ALTER TABLE ... SET ('bucket' = 'N')` 改元数据，再用 `INSERT OVERWRITE` 离线重写数据完成 rescale，期间要停掉同一分区的写入。

这也决定了 Paimon 的适用边界：按主键点查或短范围查询很合适，但按非主键列做复杂过滤时，文件只能靠 min/max 等统计信息裁剪，仍要扫描大量数据。它不是替代 OLAP 引擎的即席查询数据库，通常的用法是 Paimon 做 ODS 和部分 DWD，查询再交给 Flink、Spark、Trino 或 Hive 一类引擎。

## 主键表、Changelog 与合并引擎

建一张主键表需要声明 `PRIMARY KEY (...) NOT ENFORCED`，Flink 会按主键和桶把流数据 shuffle 到对应桶。主键表的写入会不断产生更新，如果下游还要以流的方式消费行级的增删改，就需要理解 `changelog-producer` 的几种模式：

| 模式 | 机制 | 代价与适用场景 |
| --- | --- | --- |
| none | 不额外生成 changelog 文件 | 默认模式；下游 Flink 流读要自己维护 normalize 状态补旧值，状态成本高，非 Flink 消费者拿不到稳定 `-U/+U` |
| input | 把上游输入流里的完整变更同时写成 changelog 文件 | 要求上游本身是完整 changelog（CDC 或带状态的 Flink 作业），写放大，流读延迟低 |
| lookup | 提交或合并时反查同一主键的旧值，生成 `-U/+U` | 默认查完才提交，可能拖长 checkpoint；查缓存放内存和本地盘，可改异步降低阻塞 |
| full-compaction | 比较相邻两次全量合并的结果产出 changelog | 产出延迟由全量合并周期决定，文件更多，适合容忍分钟级延迟的流读 |

默认的 `none` 最容易出问题：批读看起来一切正常，接一个 Flink 流作业消费主键表时，Paimon source 只能给出跨快照合并后的结果，拿不到被更新记录的旧值。Flink 会在下游自动插入 normalize 算子，按主键把旧值保存在状态里再补齐 `-U/+U`，key 一多状态就会膨胀，而其他不走 Flink normalize 的消费者拿不到完整变更。需要稳定的行级变更时，上游本来就是完整 CDC 可以选 `input`，否则用 `lookup`；0.7 里 lookup 默认在 checkpoint 时等待完成，会拉长 checkpoint，除了调大 `execution.checkpointing.max-concurrent-checkpoints`，也可以设 `changelog-producer.lookup-wait = 'false'` 改异步，代价是 changelog 可见延迟变长。如果写入任务开了 `write-only`，lookup 会放到单独的 compaction 作业里做，延迟取决于 compaction 调度周期。

`merge-engine` 决定同一主键多条记录怎么合并。默认的 `deduplicate` 保留最后一条，配合 `sequence.field` 可以按业务时间字段而非到达顺序判断新旧，处理 CDC 乱序或重放特别有用，前提是这个字段单调且类型可比较。宽表拼接常用 `partial-update`：多条流分别更新用户资料的不同字段，值为 null 的列不覆盖已有值；但它不天然解决乱序，迟到的旧数据仍可能覆盖新值，需要序列字段或上游保证顺序。`aggregation` 适合只增不减的累计值，例如用 `sum` 累加金额，如果业务更新会回撤或改小，就不要指望它自动修正。`first-row` 则保留第一条记录，适合只取首次出现的明细。把这些语义想清楚，比背参数更重要。

## 用 Flink SQL 做流批读写

用 Flink 1.18 和 Paimon 0.7 的语法建一张订单表。订单 CDC 从 Kafka 的 canal-json 主题进来，入湖表按订单号主键去重，按 `updated_at` 判断新旧，并开启 lookup 模式的 changelog：

```sql
CREATE CATALOG paimon_catalog WITH (
    'type' = 'paimon',
    'warehouse' = 's3://warehouse/paimon'
);
CREATE DATABASE IF NOT EXISTS paimon_catalog.ods;

CREATE TABLE paimon_catalog.ods.orders (
    order_id    BIGINT,
    user_id     BIGINT,
    amount      DECIMAL(10, 2),
    status      STRING,
    updated_at  TIMESTAMP(3),
    PRIMARY KEY (order_id) NOT ENFORCED
) WITH (
    'bucket' = '4',
    'merge-engine' = 'deduplicate',
    'sequence.field' = 'updated_at',
    'changelog-producer' = 'lookup',
    'snapshot.num-retained.min' = '5',
    'snapshot.num-retained.max' = '50'
);

-- 'connector' = 'kafka' 搭配 canal-json 自动产出 changelog 流，不支持在源表声明 PRIMARY KEY（仅 upsert-kafka 支持）
CREATE TABLE src_orders (
    order_id    BIGINT,
    user_id     BIGINT,
    amount      DECIMAL(10, 2),
    status      STRING,
    updated_at  TIMESTAMP(3)
) WITH (
    'connector' = 'kafka',
    'topic' = 'orders_cdc',
    'properties.bootstrap.servers' = '10.0.0.1:9092',
    'properties.group.id' = 'paimon-orders-job',
    'scan.startup.mode' = 'group-offsets',
    'format' = 'canal-json'
);

INSERT INTO paimon_catalog.ods.orders
SELECT order_id, user_id, amount, status, updated_at
FROM default_catalog.default_database.src_orders;
```

注意 `src_orders` 使用 `'connector' = 'kafka'` 搭配 `canal-json` 时会自动产出 changelog 流，普通 Kafka 源表不支持声明 `PRIMARY KEY`，只有 `upsert-kafka` 连接器才支持主键声明。warehouse 放在 S3 时还需要在 catalog 或 flink-conf 里配 `s3.endpoint`、`s3.access-key`、`s3.secret-key`（或使用实例角色），并确认对应版本的 S3 FileIO 依赖在 classpath 里。写入作业的提交时机由 Flink 检查点决定：每次 checkpoint 成功时 Paimon 才提交新的快照，下游看到数据的时间粒度大致等于 checkpoint 间隔；checkpoint 失败或作业挂掉时未提交的数据会回滚，配合 Flink 的两阶段提交保证一致。间隙设成 1 分钟，数据可见延迟就是分钟级；间隙太长排查问题会很难受，太短又会产生大量小文件。写入并行度和桶数也要匹配：桶数小于写入并行度时多出来的 subtask 空转，桶数多又增加小文件和元数据压力。

批模式读取可以直接查最新快照，也可以指定历史快照做时间旅行，动态表选项的 hint 需要对应版本支持：

```sql
-- 批读某个历史快照，snapshot id 可在表的 snapshot 目录或系统表里查到
SELECT COUNT(*)
FROM paimon_catalog.ods.orders
/*+ OPTIONS('scan.mode' = 'from-snapshot', 'scan.snapshot-id' = '12') */;

-- Flink 1.18+ 也可以直接用 SQL 时间旅行语法
SELECT * FROM paimon_catalog.ods.orders
FOR SYSTEM_TIME AS OF TIMESTAMP '2024-06-01 00:00:00';
```

## 合并作业与快照保留

流式写入频繁产生小文件，compaction 如果由写入任务顺手做，可能和正常写入抢资源，延迟抖动明显。数据量大时可以把表设成只写模式（`write-only = 'true'`），让写入任务只负责落文件，再单独提交一个定时 compaction 作业，例如每十分钟跑一次。不过只写模式会跳过写入端的 compaction 和快照过期：lookup changelog 要等独立 compaction 提交后才产出，流读延迟会跟着 compaction 周期走；同时要确认独立 compaction 作业或额外策略会清理过期快照，否则快照和旧文件会持续堆积。仓库提供的 `paimon-flink-action` 可以直接提交 compact 动作，jar 名称和路径按实际版本替换：

```bash
flink run /opt/paimon/paimon-flink-action-0.7.0.jar compact \
  --warehouse s3://warehouse/paimon \
  --database ods \
  --table orders
```

快照保留策略也要显式设置。快照默认按 `snapshot.time-retained` 保留约 1 小时，并由 `snapshot.num-retained.min` 保底若干份，如果还有 T+1 的批任务或排查问题需要回溯昨天的快照，仅靠默认窗口肯定不够，必须把 `snapshot.time-retained` 或 `snapshot.num-retained.min` 调大，或者定期打 tag；保留太多快照会推迟旧文件和 manifest 清理，存储成本上升，单次过期数量还受 `snapshot.expire.limit` 限制，避免提交时卡太久。我一般保留最近若干小时内足够密的快照，再加少量按天快照，并在监控里看快照数量、文件数和 compaction 积压。定时 compaction 任务还要防止上一轮没跑完就起下一轮，否则多个作业同时合并同一张表会互相干扰并放大资源消耗。

其他容易忽略的点包括：写入任务并行度和桶数的关系，桶数不够时增加并行度也不会提升写入吞吐；`write-buffer-size` 过小会加速刷盘产生更多小文件，默认 256MB 在多数场景够用，内存紧张或 S3 写入慢时再调；元数据存储选文件系统还是 Hive Metastore 要想好，多个引擎共享表时 Hive Metastore 更常见，但 Hive 侧兼容性依赖版本，查询通常仍走 Flink、Spark 或 Trino；升级 Paimon 版本前确认 Flink 兼容矩阵和表格式兼容性，必要时先备份元数据目录。

## 和 Iceberg、Hudi 怎么选

2024 年这个时间点，三者各有主场。Iceberg 的批处理和跨引擎支持最成熟，很多团队用 Flink 或 Spark 写、Trino 和 Spark 读；Hudi 在 HDFS 上的 upsert 和增量拉取积累较深，Spark 用户多；Paimon 的优势是原生围绕 Flink 流式更新设计，LSM 加主键表做高频 CDC 入湖更顺手，流读的语义也清晰。如果团队已经有整套 Flink 实时链路，主数据是持续更新的业务表，Paimon 值得优先评估；如果以 Spark 批处理为主、查询引擎多，Iceberg 往往更稳妥。Paimon 版本迭代很快，0.7 之后的 0.8 又带来了一批改动，升级时参数默认值和生态集成都需要按目标版本重新验证，不要默认它和成熟数仓组件一样省心。

数据湖存储解决的是“一份数据流批共用”，并不能替你做业务建模。快照可见性受 checkpoint 影响、changelog 模式决定下游能读到什么、合并策略决定数据正确性、桶数决定扩展性，这几件事在上线前要在测试环境里按真实更新频率压一遍，不要只看 Demo 跑通。

## 参考文档

- [Apache Paimon 0.8 — Changelog Producer](https://paimon.apache.org/docs/0.8/primary-key-table/changelog-producer/)
- [Apache Paimon 0.8 — Merge Engine](https://paimon.apache.org/docs/0.8/primary-key-table/merge-engine/)
- [Apache Paimon 0.8 — Manage Snapshots](https://paimon.apache.org/docs/0.8/maintenance/manage-snapshots/)
- [Apache Paimon 0.8 — Dedicated Compaction](https://paimon.apache.org/docs/0.8/maintenance/dedicated-compaction/)
- [Ververica — Apache Paimon: the Streaming Lakehouse](https://www.ververica.com/developers/apache-paimon-the-streaming-lakehouse)
