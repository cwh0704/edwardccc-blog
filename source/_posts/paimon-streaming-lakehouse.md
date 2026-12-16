---
title: "Paimon 入门：流式湖仓存储"
date: 2024-06-22 20:43:00
description: "介绍流式湖仓的 LSM 表结构、主键表与合并引擎、变更日志生成方式，以及用 Flink SQL 做流批读写和 CDC 入湖的实践，总结合并、快照与分桶的坑点。"
categories:
  - 大数据
tags:
  - Paimon
  - 数据湖
cover: /img/covers/paimon-streaming-lakehouse.svg
---

用 Flink 把业务库 CDC 写进 Hive 一直有几个难受的地方：更新一条订单要重写整个分区，小文件越积越多，下游想实时读变化只能再接一条 Kafka 链路，批任务和流任务各维护一份数据。Apache Paimon（前身是 Flink Table Store）想解决的正是这件事：在对象存储或 HDFS 上用 LSM 结构直接存可更新的表，让 Flink 流写、流读、批读都落到同一份数据上。最近拿 0.6/0.7 版本搭了一个小型实时湖仓原型，记一下核心机制和踩过的坑。

<!-- more -->

## LSM 表在对象存储上怎么工作

传统数据湖文件一旦写出就不可变，更新只能追加新文件或合并重写；Paimon 把每个桶（bucket）当成一棵 LSM 树来管理。写入时数据先进入内存缓冲区，缓冲区满或触发检查点时刷成有序的数据文件落到文件系统上，形成 Level 0 的多个有序文件；后台的 compaction 再把它们合并成更大、更有序的文件。主键表在合并时按主键去重，只保留最新版本的记录。因为文件不可变，Paimon 用快照（snapshot）记录某一时刻由哪些 manifest 和文件组成，读请求先取快照再读文件，天然得到快照隔离和时间旅行能力。

表按桶划分，主键经过哈希决定落在哪个桶，因此同一个主键永远落在同一个桶里，去重只需要在桶内局部完成，不需要跨节点比对。桶既是写入并行度的单位，也是读取和 compaction 的单位。建表时必须把桶数想清楚：桶太少，并行度上不去；桶太多，每个桶都产生小文件，compaction 和元数据开销都会变大。经验上让单个桶承载几百 MB 到 1 GB 数据比较合适，而且当时版本不支持随意改桶数，后面要调整只能新建表并做数据迁移。

这也决定了 Paimon 的适用边界：按主键点查或短范围查询很合适，但按非主键列做复杂过滤时，文件只能靠 min/max 等统计信息裁剪，仍要扫描大量数据。它不是替代 OLAP 引擎的即席查询数据库，通常的用法是 Paimon 做 ODS 和部分 DWD，查询再交给 Flink、Spark、Trino 或 Hive 一类引擎。

## 主键表、Changelog 与合并引擎

建一张主键表需要声明 `PRIMARY KEY (...) NOT ENFORCED`，Flink 会按主键和桶把流数据 shuffle 到对应桶。主键表的写入会不断产生更新，如果下游还要以流的方式消费行级的增删改，就需要理解 `changelog-producer` 的几种模式：

| 模式 | 机制 | 代价与适用场景 |
| --- | --- | --- |
| none | 不额外生成完整 changelog 文件 | 只做批读或追加表最省；主键表流读拿不到稳定的 `-U/+U` |
| input | 写入时把输入流里的变更同时写成 changelog 文件 | 写放大，流读延迟低，不依赖 compaction |
| lookup | compaction 时反查旧值，生成 `-U/+U` | compaction 更重，changelog 产出延迟受合并进度影响 |
| full-compaction | 全量合并时对比产出 changelog | 延迟由全量合并周期控制，文件更多 |

我最早被坑的地方就在默认的 none：批读看起来一切正常，接一个 Flink 流作业消费主键表时，发现收到的数据不完整。后来改成 `lookup`，配合异步 compaction 才能稳定拿到行级变更。需要低延迟消费、又能接受写放大的场景可以选 `input`。

`merge-engine` 决定同一主键多条记录怎么合并。默认的 `deduplicate` 保留最后一条，配合 `sequence.field` 可以按业务时间字段而非到达顺序判断新旧，处理 CDC 乱序或重放特别有用，前提是这个字段单调且类型可比较。宽表拼接常用 `partial-update`：多条流分别更新用户资料的不同字段，值为 null 的列不覆盖已有值；但它不天然解决乱序，迟到的旧数据仍可能覆盖新值，需要序列字段或上游保证顺序。`aggregation` 适合只增不减的累计值，如果业务更新会回撤或改小，就不要指望它自动修正。把这些语义想清楚，比背参数更重要。

## 用 Flink SQL 做流批读写

下面用 Flink 1.18 和 Paimon 0.6/0.7 的语法演示一张订单表。订单 CDC 从 Kafka 的 canal-json 主题进来，入湖表按订单号主键去重，按 `updated_at` 判断新旧，并开启 lookup 模式的 changelog：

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

CREATE TABLE src_orders (
    order_id    BIGINT,
    user_id     BIGINT,
    amount      DECIMAL(10, 2),
    status      STRING,
    updated_at  TIMESTAMP(3),
    PRIMARY KEY (order_id) NOT ENFORCED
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

写入作业的提交时机由 Flink 检查点决定：每次 checkpoint 成功时，Paimon 才会提交新的快照，所以下游看到数据的时间粒度大致等于 checkpoint 间隔。间隙设成 1 分钟，数据可见延迟就是分钟级；间隙太长排查问题会很难受，太短又会产生大量小文件。批模式读取可以直接查最新快照，也可以指定历史快照做时间旅行，动态表选项的 hint 需要对应版本支持：

```sql
-- 批读某个历史快照，snapshot id 可在表的 snapshot 目录或系统表里查到
SELECT COUNT(*)
FROM paimon_catalog.ods.orders
/*+ OPTIONS('scan.mode' = 'from-snapshot', 'scan.snapshot-id' = '12') */;
```

## 运维重点：合并、快照和文件

流式写入频繁产生小文件，compaction 如果由写入任务顺手做，可能和正常写入抢资源，延迟抖动明显。数据量大时我会把表设成只写模式（`write-only = 'true'`），让写入任务只负责落文件，再单独提交一个定时 compaction 作业，例如每十分钟跑一次。仓库提供的 `paimon-flink-action` 可以直接提交 merge 动作，jar 名称和路径按实际版本替换：

```bash
flink run /opt/paimon/paimon-flink-action-0.7.0.jar compact \
  --warehouse s3://warehouse/paimon \
  --database ods \
  --table orders
```

快照保留策略也要显式设置。默认按时间保留的窗口不长，如果还有 T+1 的批任务或排查问题需要回溯昨天的快照，必须把 `snapshot.time-retained` 或 `snapshot.num-retained.min/max` 调大；但保留太多快照会推迟文件清理，存储成本上升。我一般保留最近若干小时内足够密的快照，再加少量按天快照，并在监控里看快照数量、文件数和 compaction 积压。

其他容易忽略的点包括：写入任务并行度和桶数的关系，桶数不够时增加并行度也不会提升写入吞吐；`write-buffer-size` 过小会加速刷盘产生更多小文件；元数据存储选文件系统还是 Hive Metastore 要想好，多个引擎共享表时 Hive Metastore 更常见；升级 Paimon 版本前确认 Flink 兼容矩阵和表格式兼容性。

## 和 Iceberg、Hudi 怎么选

2024 年这个时间点，三者各有主场。Iceberg 的批处理和跨引擎生态最成熟，很多团队用 Flink 或 Spark 写、Trino 和 Spark 读；Hudi 在 HDFS 上的 upsert 和增量拉取积累较深，Spark 生态用户多；Paimon 的优势是原生围绕 Flink 流式更新设计，LSM 加主键表做高频 CDC 入湖更顺手，流读的语义也清晰。如果团队已经有整套 Flink 实时链路，主数据是持续更新的业务表，Paimon 值得优先评估；如果以 Spark 批处理为主、查询引擎多，Iceberg 往往更稳妥。Paimon 当时仍在快速迭代，版本升级、参数默认值和生态集成都需要验证，不要默认它和成熟数仓组件一样省心。

最后提醒一句：数据湖存储解决的是“一份数据流批共用”，不是“什么问题都不用想”。快照可见性受 checkpoint 影响、changelog 模式决定下游能读到什么、合并策略决定数据正确性、桶数决定扩展性，这几件事在上线前要在测试环境里按真实更新频率压一遍，而不是只看 Demo 跑通。
