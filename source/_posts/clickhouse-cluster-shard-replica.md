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

## 集群拓扑配置与分片副本

分片负责水平切分数据，每个分片只保存全量数据的一个子集；副本是同一分片内的完整拷贝，由 `Replicated*MergeTree` 引擎家族借助 ZooKeeper（22.3 起也可以用内置的 ClickHouse Keeper）完成元数据协同与数据复制。

集群拓扑声明在每台节点的 `config.xml` 或 `config.d/` 拆分文件里，统一挂在 `remote_servers` 节点下。所有参与集群的机器必须看到完全一致的分片与副本列表，同时通过各机独立的 `macros` 区分自身身份：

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

`internal_replication` 默认值为 `false`。底层使用 `ReplicatedMergeTree` 时必须显式改成 `true`：Distributed 表路由到目标分片后，只向该分片内一个健康副本写入数据，同分片其他副本由复制引擎自行拉取同步。

如果漏改而沿用 `false`，Distributed 表会把同一批次同时发给分片内所有副本。底层若是普通 `MergeTree`，副本间直接产生重复数据；底层若是复制表，虽然块去重可能拦住部分重复，仍会成倍放大网络带宽与协调器压力。

## ReplicatedMergeTree 复制全链路

先在集群所有节点创建本地复制表，引擎参数中的 ZooKeeper 路径用 `{shard}` 区分分片，第二个参数用 `{replica}` 标识本节点副本名，随后创建仅充当路由入口的 Distributed 表：

```sql
-- 在所有节点执行：本地表按 user_id 排序，副本由 ZooKeeper/Keeper 协调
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

-- 分布式表：只负责查询扇出与写入路由，自身不存数据
CREATE TABLE IF NOT EXISTS events ON CLUSTER cluster_a
AS events_local
ENGINE = Distributed('cluster_a', 'default', 'events_local', cityHash64(user_id));
```

### 写入、拉取与合并协同路径

`ReplicatedMergeTree` 并不经过 ZooKeeper 传输原始业务数据，ZooKeeper/Keeper 只充当轻量级日志协调者与锁服务，真正的数据块传输走节点间的 HTTP 9009 端口（`interserver_http_port`）。一次写入和合并在双副本分片里的完整路径拆开来看：

```text
Client INSERT (batch)
  │
  ▼
Replica A (10.0.1.11)
  ├─ 1. 排序并写入本地临时目录 tmp_insert_* -> 原子重命名为 active part (202207_1_1_0)
  ├─ 2. 写块哈希到 ZK /blocks/<hash> 做幂等去重 (由 insert_deduplicate=1 控制)
  └─ 3. 追加操作日志到 ZK /log/log-0000000421 (GET_PART: 202207_1_1_0, source=node-1)
            │
            ▼ (ZooKeeper / ClickHouse Keeper Watch 通知)
Replica B (10.0.1.12)
  ├─ 4. 监听 /log 变化，把日志条目拉入本机内存与磁盘队列 (system.replication_queue)
  ├─ 5. 后台线程通过 HTTP :9009 向 10.0.1.11 拉取 202207_1_1_0 压缩文件与校验和
  └─ 6. 校验通过后挂载为本地 active part，更新 /replicas/node-2/log_pointer

后台 Merge 协同:
  选定协调节点在 ZK /log 写入 MERGE_PARTS 任务 -> 各副本领取任务本地合并，
  若某副本缺少源 part 或落后过多，直接通过 :9009 拉取已合并好的目标 part。
```

### 高频小批量写入为何打爆协调器

顺着这条链路就能明白为什么 ClickHouse 极度忌讳高频小批量插入。每次 `INSERT` 哪怕只有几行，都会在磁盘生成一个独立 part，同时对 ZooKeeper/Keeper 发起多次串行写操作：创建 `/blocks` 去重节点、追加 `/log` 条目、触发分片内所有副本的 Watcher 回调，紧接着后台为了消化暴增的小 part，又不断抢锁、写 `MERGE_PARTS` 日志并更新副本指针。

ZooKeeper 本身只适合低频元数据协同，每秒数百次小批次写入会把事务日志和快照撑大，延迟飙升后引发会话超时，副本节点随即进入 `is_readonly = 1` 保护状态，同时写入端撞上 `parts_to_delay_insert` 和 `parts_to_throw_insert` 阈值，直接抛出 `Too many parts` 拒绝写入。工程上通常在客户端或消费端按秒级、每批数千至数万行攒批写入，把单表每秒插入频率压在个位数以内。

## 写入路径取舍与分布式查询

集群写入有两条常见路径：直接写各节点的本地表，或统一写 Distributed 表由服务端代为路由。两者在吞吐、磁盘占用和一致性语义上差别很大：

| 对比维度 | 直写本地表（客户端/代理分片轮询） | 写 Distributed 表（默认异步） | 写 Distributed 表（同步模式） |
| :--- | :--- | :--- | :--- |
| 写入路径 | 客户端按哈希或轮询直连分片副本 | 先落发起节点本地目录，后台异步转发 | 发起节点拆分批次并等待所有分片落盘确认 |
| 发起节点开销 | 无中转节点瓶颈，带宽分散 | 发起节点磁盘与网卡翻倍，易积压爆盘 | 无本地落盘积压，但连接与内存占用升高 |
| 写入延迟 | 最低，单跳落盘 | 返回最快，但不保证目标分片已落盘 | 较高，受最慢分片拖累 |
| 故障与丢数风险 | 客户端感知失败并重试，块哈希保障幂等 | 发起节点宕机将丢失待转发目录中的文件 | 任一分片不可用时整批报错失败 |
| 适用场景 | 高吞吐日志、指标写入，生产最常用 | 容忍少量丢失的轻量测试或低流量接入 | 强校验小规模汇总写入，常配 `insert_quorum` |

同步写入通过 `insert_distributed_sync=1`（22.x 中也对应 `distributed_foreground_insert=1`）开启；若同时要求多数副本确认落盘才返回成功，需要额外设置 `insert_quorum`（例如双副本设为 `2`）。

强一致读参数 `select_sequential_consistency` 依赖关闭并行 quorum 写入（`insert_quorum_parallel=0`），启用前必须先评估吞吐下降幅度。

### 查询扇出与 GLOBAL 子查询陷阱

查询 `events` 分布式表时，发起节点会把语句改写并扇出到每个分片的其中一个健康副本，各分片本地执行过滤与局部聚合，再把中间结果回传给发起节点做最终归并。查询条件尽量命中分区键与 `ORDER BY` 前缀列，并把聚合尽量下推到分片内完成，防止海量明细涌回发起节点把内存打爆。

对分布式表做 `IN` 或 `JOIN` 子查询时，漏写 `GLOBAL` 是最高频的语义错误：

```sql
-- 错误写法：各分片只在各自本地的 dim_users 里查条件，结果残缺或报错
SELECT count() FROM events
WHERE user_id IN (SELECT user_id FROM dim_users WHERE level > 3);

-- 正确写法：由发起节点先算完右侧子查询，再以临时表形式下发各分片
SELECT count() FROM events
WHERE user_id GLOBAL IN (SELECT user_id FROM dim_users WHERE level > 3);
```

如果右侧 `dim_users` 是每个分片只存了一部分的本地表，普通 `IN` 下推后各分片只能看到本机那一份，统计结果会静默偏少；如果右侧本身也是一张分布式表，就构成了双层分布式查询，服务端默认 `distributed_product_mode=deny` 会直接拒绝执行。改为 `GLOBAL IN` / `GLOBAL JOIN` 可以拿到正确结果，但右侧结果集会先全量汇总到发起节点内存再广播给所有分片，右表必须先过滤裁剪到可控体积。

## 运维排障、只读恢复与扩容边界

日常巡检不能只看节点存活，重点盯着副本延迟、积压队列和协调器健康度。

### 定位只读副本与卡住的复制任务

在本地测试集群人为断开某副本与 ZooKeeper 的网络并恢复后，常用这两条系统表 SQL 排查状态（输出为测试集群样例）：

```sql
-- 1. 巡检异常副本：关注只读、会话过期、队列积压与同步延迟
SELECT database, table, is_readonly, is_session_expired,
       future_parts, parts_to_check, queue_size, absolute_delay
FROM system.replicas
WHERE is_readonly = 1 OR absolute_delay > 60 OR queue_size > 20;
```

```text
┌─database─┬─table────────┬─is_readonly─┬─is_session_expired─┬─future_parts─┬─parts_to_check─┬─queue_size─┬─absolute_delay─┐
│ default  │ events_local │           1 │                  1 │           14 │              0 │         14 │            342 │
└──────────┴──────────────┴─────────────┴────────────────────┴──────────────┴────────────────┴────────────┴────────────────┘
```

确认副本延迟或只读后，进一步查 `system.replication_queue` 定位具体卡在拉取还是合并任务：

```sql
-- 2. 查看卡住的 Fetch 或 Merge 任务及其最近报错
SELECT table, type, new_part_name, num_tries, last_exception
FROM system.replication_queue
WHERE num_tries > 1
ORDER BY create_time ASC
LIMIT 5;
```

```text
┌─table────────┬─type────────┬─new_part_name──┬─num_tries─┬─last_exception────────────────────────────────────────────┐
│ events_local │ GET_PART    │ 202207_42_42_0 │         8 │ Code: 210. Connection refused (10.0.1.11:9009)            │
│ events_local │ MERGE_PARTS │ 202207_38_42_1 │         4 │ Waiting for source part 202207_42_42_0                    │
└──────────────┴─────────────┴────────────────┴───────────┴───────────────────────────────────────────────────────────┘
```

看到这类输出，处理顺序很明确：先核对 ZooKeeper/Keeper 会话是否正常、节点间 9009 端口连通性以及本地磁盘剩余空间是否触底。底层故障消除后，如果副本仍卡在只读状态，在异常节点执行重启副本与强制追平命令：

```sql
-- 重新向 ZooKeeper/Keeper 注册副本并拉起后台复制线程
SYSTEM RESTART REPLICA default.events_local;

-- 阻塞等待该副本追平当前队列中的复制日志
SYSTEM SYNC REPLICA default.events_local;
```

只有在 ZooKeeper/Keeper 集群元数据彻底损坏丢失、但本地磁盘仍保有完整数据目录的极端灾难场景下，才按官方步骤先重连空协调器再执行 `SYSTEM RESTORE REPLICA default.events_local` 反向重建元数据，切勿在正常延迟时随意调用。对于新搭建的 22.3+ 集群，可以直接评估使用 ClickHouse Keeper 替代独立 ZooKeeper，减少 JVM GC 抖动和跨技术栈运维负担。

### 分片键选择与扩容的语义代价

分片键决定了数据倾斜程度与未来扩容成本。选择 `user_id`、`order_id` 这类高基数离散列做哈希，各分片磁盘和 CPU 负载通常比较均衡；若按租户 ID 或地区等低基数列分片，少数头部租户很容易把单个分片打满。

ClickHouse 扩容新增分片时，不会像分布式 KV 那样自动搬迁历史数据，新写入按新拓扑路由，旧分片数据保持不动。虽然 Distributed 表查询会扇出到全部新旧分片、业务仍能查到全量数据，但扩容前必须提前评估两类隐藏代价。

一类是去重与折叠语义变化：`ReplacingMergeTree` 与 `CollapsingMergeTree` 的去重合并只在单个分片内部生效，分片数变更后同一业务主键可能落到不同分片，跨分片去重随即失效。另一类是存储冷热不均：老分片磁盘往往先触及告警线，通常需要按分区用 `INSERT SELECT` 或搬迁工具做离线重分布。

看板类非精确查询可以开启 `skip_unavailable_shards=1` 容忍单分片宕机，保证大盘不白屏，但对账、计费等强准确场景必须保持默认关闭，宁可报错也不要静默返回缺数结果。把拓扑、写入攒批、副本巡检和去重边界想透，比盲目堆机器更能稳住整套集群。

## 参考文档

- [ClickHouse Documentation — Replicated* Table Engines](https://clickhouse.com/docs/reference/engines/table-engines/mergetree-family/replication)
- [ClickHouse Documentation — Distributed Table Engine](https://clickhouse.com/docs/reference/engines/table-engines/special/distributed)
- [ClickHouse Documentation — Table Shards and Replicas](https://clickhouse.com/docs/guides/oss/deployment-and-scaling/shards)
- [ClickHouse Documentation — ReplacingMergeTree Table Engine](https://clickhouse.com/docs/reference/engines/table-engines/mergetree-family/replacingmergetree)
- [Altinity Blog — ClickHouse Data Distribution](https://altinity.com/blog/2017-6-5-clickhouse-data-distribution)
