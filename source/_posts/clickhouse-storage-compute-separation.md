---
title: "ClickHouse 存算分离与云原生部署"
date: 2024-12-06 22:52:00
description: "梳理 ClickHouse 基于对象存储、本地缓存与 Keeper 的存算分离架构，分析冷读延迟、缓存命中、合并成本，并给出 Kubernetes 部署与查询观测要点。"
categories:
  - 大数据
tags:
  - ClickHouse
  - 云原生
cover: /img/covers/clickhouse-storage-compute-separation.svg
---

ClickHouse 早年是典型的 share-nothing 架构：每个节点自带本地磁盘，数据按分片分布，副本之间通过 Keeper 同步元数据和复制 parts。这样查询延迟低，但扩容要搬数据，计算和存储只能一起买，节点挂掉后副本重建也要重新拉一大份数据。到了 2024 年，ClickHouse 24.8 LTS 及后续版本对对象存储的支持越来越完整，加上对象存储成本优势明显，存算分离被频繁讨论。在测试环境用 MinIO 搭一套 MergeTree 加 S3 磁盘的集群后会发现，它和“把本地盘网络化”是两回事，查询延迟、合并行为和缓存策略都会变。

<!-- more -->

## 两种存算分离路线

第一条是 ClickHouse Cloud 使用的 SharedMergeTree。数据文件统一放在对象存储，表的元数据和 parts 目录由共享的 ClickHouse Keeper 维护；与 ReplicatedMergeTree 不同，副本之间不需要互相通信，复制、合并和 mutation 都通过共享存储与 Keeper 协调，每个表可以挂很多副本，计算节点可以近乎无状态地扩缩容，也不需要把数据复制多份。代价是 Keeper 上的元数据操作非常关键，而且 SharedMergeTree 主要随 ClickHouse Cloud 提供，自建社区版拿不到同名引擎。

第二条是自建更常见的 MergeTree 加对象存储磁盘。做法是配置一个 S3 类型的 disk，再在前面套一层本地 cache disk，表的 `storage_policy` 指向这个缓存盘；社区版检测到表落在 S3 存储策略上时，会在内部使用 S3BackedMergeTree 引擎。每个副本在 Keeper 里仍然维护自己的 parts 元数据，后台合并也会各自执行并重写对象存储里的文件。换句话说，如果配了 ReplicatedMergeTree，每个副本都会在对象存储里存一份自己的数据，副本数直接放大存储成本；真正共享文件的 zero-copy 复制在 22.8 之后默认关闭，一直标明不适合生产，不要把它当成省钱的捷径。严格说，这条路线只是把存储介质换成了对象存储，计算节点仍然有状态，扩缩容时要考虑分片和副本布局。

大多数自建团队适合第二条路线，先把冷数据或容量增长快的表迁过去；真正想做到计算节点随查询负载弹性伸缩，就要评估云服务或共享元数据的架构。

## 配置：对象存储磁盘与本地缓存

下面是一段最小化的 `storage_configuration` 示例，S3 磁盘负责持久化，cache 磁盘使用本地 NVMe 路径做缓存，再定义一个只走缓存卷的 storage policy。凭据不要写死在配置文件里，ClickHouse 支持用 `from_env` 从环境变量读取，也可以用环境凭据链。另外不要在桶上配置自动删除的生命周期策略：对象文件的清理由 ClickHouse 自己管理，外部生命周期策略可能删掉仍被引用的数据导致表损坏。

```xml
<clickhouse>
  <storage_configuration>
    <disks>
      <s3_main>
        <type>s3</type>
        <endpoint>https://s3.example.com/lakehouse/clickhouse/</endpoint>
        <access_key_id from_env="S3_AK"/>
        <secret_access_key from_env="S3_SK"/>
        <region>us-east-1</region>
        <metadata_path>/var/lib/clickhouse/disks/s3_main/</metadata_path>
      </s3_main>
      <local_cache>
        <type>cache</type>
        <disk>s3_main</disk>
        <path>/var/lib/clickhouse/cache/</path>
        <max_size>500Gi</max_size>
      </local_cache>
    </disks>
    <policies>
      <s3_tiered>
        <volumes>
          <main>
            <disk>local_cache</disk>
          </main>
        </volumes>
      </s3_tiered>
    </policies>
  </storage_configuration>
</clickhouse>
```

cache 磁盘支持 LRU、SLRU 等淘汰策略，默认是读穿缓存，写入和合并产生的新文件读到时才进入缓存；如果需要写穿，要在 cache 磁盘配置打开 `cache_on_write_operations` 并设置 `enable_filesystem_cache_on_write_operations=1`。大量后台合并会反复读写数据，很容易把缓存冲刷成冷数据，可以配合 `filesystem_cache_max_download_size` 等参数限制单次查询或合并往缓存里灌的数据量。

建表时把 `storage_policy` 指向 `s3_tiered`，并显式指定分区、排序键和 TTL：

```sql
CREATE TABLE events_local ON CLUSTER ck_cluster (
  event_date Date,
  event_time DateTime,
  user_id    UInt64,
  event_type LowCardinality(String),
  amount     Decimal(18, 2)
) ENGINE = ReplicatedMergeTree(
    '/clickhouse/tables/{shard}/events_local', '{replica}'
  )
PARTITION BY toYYYYMM(event_date)
ORDER BY (event_date, event_type, user_id)
TTL event_date + INTERVAL 90 DAY DELETE
SETTINGS storage_policy = 's3_tiered',
         index_granularity = 8192,
         ttl_only_drop_parts = 1;
```

`ttl_only_drop_parts = 1` 让 TTL 到期时整块 drop part，而不是逐行重写 part 再重新上传对象存储，能省下大量 PUT 和合并开销。它的前提是 TTL 判断以整个 part 为单位，`toYYYYMM` 按月分区配 90 天保留意味着只有整个月的数据都过期，part 才会被删掉，实际保留时间可能多出接近一个月；对保留期敏感的表要按天分区或调整 TTL 对齐。分区本身也不要过细，否则对象存储里会塞进大量小文件，后台合并的请求数也会放大。

## 查询性能：冷读、缓存与合并

对象存储最直接的变化是延迟结构。本地 NVMe 的一次随机读是微秒级，对象存储的一个 GET 请求通常要几十到几百毫秒，而且每个 part 的 mark、index、列数据都可能产生独立请求。ClickHouse 会尽量降低读放大：主键稀疏索引常驻内存，mark cache 缓存偏移，读一列时按 granule（默认 `index_granularity = 8192` 行）成批拉取，文件缓存按几 MB 的片段缓存压缩后的数据。真正决定体验的是本地缓存大小和命中率。缓存装得下热分区时，日常查询和本地磁盘差别不大；缓存过小时会反复淘汰回源，延迟和对象存储请求费一起飙升。

所以评估不能只看单条 SQL 的耗时，要分别测试冷缓存和热缓存，观察每次查询的 S3 读取次数、字节数和时间。下面这条查询从 `system.query_log` 里按小时汇总查询延迟和 IO 情况，适合作为上线前后的对照：

```sql
SELECT
  toStartOfHour(event_time) AS hour,
  count() AS queries,
  round(avg(query_duration_ms)) AS avg_ms,
  round(quantile(0.95)(query_duration_ms)) AS p95_ms,
  sum(ProfileEvents['S3ReadRequestsCount']) AS s3_reqs,
  sum(ProfileEvents['S3ReadMicroseconds']) / 1000 AS s3_ms,
  sum(ProfileEvents['CachedReadBufferReadFromCacheBytes']) AS cache_bytes,
  sum(ProfileEvents['CachedReadBufferReadFromSourceBytes']) AS source_bytes
FROM system.query_log
WHERE type = 'QueryFinish'
  AND event_date = today()
  AND query_kind = 'Select'
GROUP BY hour
ORDER BY hour;
```

缓存命中情况要分开看：`system.filesystem_cache` 适合查看缓存条目、状态、引用数和单片段命中次数，但不是聚合的命中率报表；想看整体命中率可以用上面的 `CachedReadBufferReadFromCacheBytes` 与 `CachedReadBufferReadFromSourceBytes` 比值，想看单条查询的详细缓存行为则需要开启 `enable_filesystem_cache_log=1` 后查 `system.filesystem_cache_log`。

后台 merge 在存算分离下要重新审视：合并会读取多个 part 并写出新 part，在对象存储上既是带宽消耗也是请求数消耗。写入频繁的表要把 part 大小、合并线程和分区策略一起调，不然 merge 风暴叠加查询回源，很容易触到对象存储的限流并产生 429/503，监控上可以关注 `S3ReadRequestsThrottling` 等 ProfileEvents。

## Kubernetes 上的部署取舍

在 Kubernetes 里跑 ClickHouse，常见的组合是 ClickHouse Keeper 独立部署，查询和写入节点由 StatefulSet 或 Kubernetes Operator 管理。存算分离后，节点上的本地盘只需要承载缓存和少量元数据，可以用 local PV 绑定到具体节点，保证 Pod 重建后还能挂上原来的缓存，避免缓存彻底冷启动；把缓存放在网络存储上意义不大，延迟和吞吐都会退回网络盘水平。

Keeper 要按奇数节点部署，至少 3 个（规模更大时用 5 个），使用独立磁盘并配置反亲和，不要和计算节点混在同一批机器上，否则 Keeper 抖动会放大成整集群不可用。计算节点要弹性，前提是数据面无状态：普通 MergeTree 或 ReplicatedMergeTree 的 Pod 仍然对应固定的 shard 和 replica，重启需要重新同步元数据，扩容之后还要做数据重分布，Operator 只能简化部署，不能改变复制模型。只有 SharedMergeTree 这类共享元数据的架构，才谈得上按查询负载随时加减无状态节点，再通过负载均衡层分发请求。

## 成本与边界：什么时候值得做

存算分离的优势是把“为峰值容量买盘”变成“按实际数据量付费”，计算节点可以在夜间缩容，冷数据放在对象存储的成本也明显低于本地多副本。但它不是无条件的：如果业务是稳定的高并发低延迟查询、热数据完全放得下本地 NVMe，本地盘方案依然更简单、更便宜，也少了一层缓存调优和对象存储依赖。数据量增长快、查询有明显波峰波谷、需要多个计算集群共享同一份历史数据时，存算分离的价值才真正体现。

落地前算清几笔账：热工作集能否放进缓存；对象存储的 GET/PUT 请求费和跨可用区流量是否被忽略；副本数是否导致数据重复存储；后台合并产生的写放大能否接受；备份和恢复是否独立于对象存储本身，因为对象存储不是备份，误删表或错误写入仍需要独立的备份策略。把这些边界讲清楚，再决定把哪些表迁过去，比一次性全部迁移稳得多。

## 参考文档

- [ClickHouse Docs — Separation of Storage and Compute](https://clickhouse.com/docs/guides/oss/deployment-and-scaling/separation-storage-compute)
- [ClickHouse Docs — External Disks for Storing Data](https://clickhouse.com/docs/concepts/features/configuration/server-config/storing-data)
- [ClickHouse Docs — Cache Types](https://clickhouse.com/docs/concepts/features/performance/caches/caches)
- [ClickHouse Docs — SharedMergeTree Table Engine](https://clickhouse.com/docs/products/cloud/features/infrastructure/shared-merge-tree)
- [Altinity Blog — ClickHouse MergeTree on S3: Intro and Architecture](https://altinity.com/blog/clickhouse-mergetree-on-s3-intro-and-architecture)
