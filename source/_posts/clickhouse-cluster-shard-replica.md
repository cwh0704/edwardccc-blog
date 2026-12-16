---
title: "ClickHouse 集群：分片、副本与分布式表"
date: 2022-07-09 16:26:00
description: "详解 ClickHouse 集群配置、分片与副本、ReplicatedMergeTree 借助 ZooKeeper 或 Keeper 异步复制，以及 Distributed 表的写入路由、查询扇出、GLOBAL 子查询和扩容时的一致性与去重边界。"
categories:
  - 大数据
tags:
  - ClickHouse
  - 集群
cover: /img/covers/clickhouse-cluster-shard-replica.svg
---

单机 ClickHouse 把一张 MergeTree 表跑到扫描很快，数据量继续涨，磁盘和 CPU 先撑不住了。加一台机器，在第二台节点上用同样语句建表，查询里却只能看到本机写入的那一半数据：ClickHouse 不会自动把表分布到集群，它提供的是积木，包括分片（shard）、副本（replica）、ReplicatedMergeTree 和 Distributed 表，需要自己组合。

<!-- more -->

## 集群配置与分片副本

分片负责水平切分数据，每个分片持有一部分数据；副本是同一分片的完整拷贝，由 `Replicated*MergeTree` 家族借助 ZooKeeper（22.3 起也可以用 ClickHouse Keeper）协调复制。集群拓扑写在每个节点的 `config.xml` 或它 include 的文件里，放在 `remote_servers` 下，所有节点必须看到一致的集群定义：

```xml
<yandex>
  <remote_servers>
    <cluster_a>
      <shard>
        <internal_replication>true</internal_replication>
        <replica><host>10.0.1.11</host><port>9000</port></replica>
        <replica><host>10.0.1.12</host><port>9000</port></replica>
      </shard>
      <shard>
        <internal_replication>true</internal_replication>
        <replica><host>10.0.1.13</host><port>9000</port></replica>
        <replica><host>10.0.1.14</host><port>9000</port></replica>
      </shard>
    </cluster_a>
  </remote_servers>
  <zookeeper>
    <node><host>10.0.1.21</host><port>2181</port></node>
    <node><host>10.0.1.22</host><port>2181</port></node>
    <node><host>10.0.1.23</host><port>2181</port></node>
  </zookeeper>
  <macros>
    <shard>01</shard>     <!-- 每台节点配置自己的分片号 -->
    <replica>node-1</replica>
  </macros>
</yandex>
```

`internal_replication` 默认是 `false`。当底层表是副本表时应该显式设为 `true`：Distributed 表写某个分片时只写其中一个健康副本，其余副本由 ReplicatedMergeTree 自行同步。如果误设为 `false`，Distributed 会把同一批数据写到分片内所有副本，非复制表会多出重复数据，复制表则可能触发去重或放大写入。`macros` 里的 `shard`、`replica` 必须每台节点唯一，建表语句里的 `{shard}`、`{replica}` 就靠它展开；配置了 `<weight>` 的分片按权重比例接收写入，默认权重都是 1。

## 复制表与分布式表

每台节点先建本地表，引擎用 `ReplicatedMergeTree`，参数里指定 ZooKeeper/Keeper 路径和本节点副本名，路径中用宏区分分片：

```sql
-- 在所有节点执行：本地表按 user_id 划分数据，副本由 Keeper/ZooKeeper 协调
CREATE TABLE IF NOT EXISTS events_local ON CLUSTER cluster_a
(
    event_date Date,
    event_time DateTime,
    user_id UInt64,
    event_type LowCardinality(String),
    amount Decimal(18, 2)
)
ENGINE = ReplicatedMergeTree('/clickhouse/tables/{shard}/events_local', '{replica}')
PARTITION BY toYYYYMM(event_date)
ORDER BY (event_date, user_id);

-- 分布式表：查询入口和写入入口，本身不存数据
CREATE TABLE IF NOT EXISTS events ON CLUSTER cluster_a
AS events_local
ENGINE = Distributed('cluster_a', 'default', 'events_local', cityHash64(user_id));
```

写入 `events` 时，Distributed 表按分片键的哈希值对分片总权重取模选择分片，再在该分片选择一个副本写入。注意默认的 Distributed 写入是**异步**的：数据先落到发起节点的本地目录，再由后台转发到各分片，`INSERT` 返回成功并不代表所有分片都已写入；如果发起节点在转发前宕机，本地排队的数据可能丢失，分片长时间不可用时这些待转发文件还会占满磁盘。对可靠性要求高的写入，可以开启 `insert_distributed_sync=1`（新名字是 `distributed_foreground_insert=1`）等待各分片确认，并配合 `insert_quorum` 控制副本写入确认数；代价是延迟上升，分片慢或故障时插入会直接失败。`select_sequential_consistency` 能提供顺序一致读，但它依赖 `insert_quorum_parallel=0` 的语义，开启前要核对服务端设置。

查询 `events` 时，发起节点把查询改写到各分片的本地表，并发拉取结果并在本节点汇总合并。所以 `WHERE` 条件尽量利用 `ORDER BY` 和分区键做裁剪，否则每个分片都要全扫。还有一个典型坑是对分布式表直接做子查询：

```sql
-- 错误直觉：每个分片只在自己本地数据里查 dim_users，结果不完整
SELECT count() FROM events
WHERE user_id IN (SELECT user_id FROM dim_users WHERE level > 3);

-- 正确做法：用 GLOBAL IN，由发起节点先算出子查询结果并下发到各分片
SELECT count() FROM events
WHERE user_id GLOBAL IN (SELECT user_id FROM dim_users WHERE level > 3);
```

普通 `IN` 下推到各分片后，如果右侧 `dim_users` 是本地表，各分片只看得到本地那份数据，结果会莫名偏少；如果右侧也是一张分布式表，就变成双层分布式子查询，默认 `distributed_product_mode=deny` 会直接报错，改成 `local` 仍然只查本地分片，改成 `global` 才会转成 GLOBAL 语义。`GLOBAL IN`/`GLOBAL JOIN` 会先把右侧结果汇总到发起节点再广播，跨表关联时尤其要注意，必要时把 `distributed_product_mode` 设为合适的值并在测试环境验证结果和内存开销。

## 运维、扩容与边界

- **副本状态与延迟**：`system.replicas` 里的 `absolute_delay`、`queue_size`、`is_readonly`，`system.replication_queue` 里的排队任务和失败原因，以及 `system.clusters`、`system.distribution_queue` 都是日常巡检必看项。ZooKeeper/Keeper 本身也要监控，watcher 过多、快照过大都会导致复制卡顿甚至只读；22.3 之后 Keeper 已可用于生产，新集群可以评估直接部署 Keeper 省掉一套组件。
- **插入批次**：MergeTree 家族对同一批次的重试有去重能力，相同 block 只写一次（由服务端 `insert_deduplicate` 控制，默认开启），这依赖块哈希写入 Keeper/ZooKeeper；但频繁小批量插入会产生大量 part，超过 `parts_to_delay_insert`、`parts_to_throw_insert` 阈值后先延迟再拒绝，触发 `Too many parts` 报错并拖慢 merge。通常按秒级或几千行以上攒批写入，避免单次极高频插入。
- **分片键选择**：按 `user_id`、`order_id` 这类高基数字段哈希通常比较均匀；按租户、地区等低基数或分布极不均匀的字段分片，会有单个大租户压垮一个分片。分片数变更或更换分片键后，同一个 key 的数据可能落到不同分片，`ReplacingMergeTree`/`CollapsingMergeTree` 的去重合并只在单分片内有效，跨分片不再保证，这是扩容前必须评估的语义变化。
- **扩容不是自动的**：给集群加新分片后，历史数据不会自动迁移，新写入按新拓扑路由。常见做法是先扩充节点和新分片，用 `INSERT SELECT` 或专门的 reshard 工具按分区回灌历史数据；查询因为分布式表会扇出到所有分片，新旧数据都能读到，但写入压力和 key 的本地性需要规划。
- **查询扇出与可用性**：分片越多，一次查询的连接数和归并压力越大；`skip_unavailable_shards=1` 能在某个分片不可用时返回部分结果，适合看板类查询，但用于计费或对账时会导致静默缺数。大结果集在发起节点合并也很吃内存，聚合尽量先在分片完成，最终归并结果控制好规模。

ClickHouse 集群的复杂度主要不在 SQL，而在拓扑和一致性语义：分片键、副本配置、写入同步方式、分区去重边界和扩容方案想清楚，比盲目加节点更能决定这套集群是否好用。

## 参考文档

- [ClickHouse Documentation — Replicated* Table Engines](https://clickhouse.com/docs/reference/engines/table-engines/mergetree-family/replication)
- [ClickHouse Documentation — Distributed Table Engine](https://clickhouse.com/docs/reference/engines/table-engines/special/distributed)
- [ClickHouse Documentation — Table Shards and Replicas](https://clickhouse.com/docs/guides/oss/deployment-and-scaling/shards)
- [ClickHouse Documentation — ReplacingMergeTree Table Engine](https://clickhouse.com/docs/reference/engines/table-engines/mergetree-family/replacingmergetree)
- [Altinity Blog — ClickHouse Data Distribution](https://altinity.com/blog/2017-6-5-clickhouse-data-distribution)
