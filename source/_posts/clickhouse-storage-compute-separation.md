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

ClickHouse 早年是典型的 share-nothing 架构：每个节点自带本地磁盘，数据按分片分布，副本之间通过 Keeper 同步元数据和复制 parts。这样查询延迟低，但扩容要搬数据，计算和存储只能一起买，节点挂掉后副本重建也要重新拉一大份数据。到了 2024 年，ClickHouse 24.8 LTS 和 24.10 一带的版本，加上对象存储越来越便宜，存算分离又被频繁提起。我在测试环境用 MinIO 搭了一套 MergeTree 加 S3 磁盘的集群，发现它和“把本地盘网络化”完全是两回事，查询延迟和合并行为都会变。

<!-- more -->

## 两种存算分离路线

第一条是 ClickHouse Cloud 使用的 SharedMergeTree。数据文件统一放在对象存储，表的元数据和 parts 目录由共享的 Keeper 维护，合并由某一个计算节点完成后更新元数据，其他副本直接读取同一份文件。计算节点不再各自保存一份 parts，因此可以近乎无状态地扩缩容，计算和存储彻底分开，也不需要把数据复制多份。代价是 Keeper 上的元数据操作变得非常关键，而且自建社区版在 2024 年底对 SharedMergeTree 的直接支持远不如本地盘方案成熟，资料和运维经验都少得多。

第二条是自建更常见的 MergeTree 加对象存储磁盘。做法是配置一个 S3 类型的 disk，再在前面套一层本地 cache disk，表的 storage_policy 指向这个缓存盘。每个副本在 Keeper 里仍然维护自己的 parts，后台合并也会各自执行并重写对象存储里的文件；查询时 cache miss 就从对象存储拉数据，再写入本地 NVMe 缓存。严格说，它只是把存储介质换成了对象存储，计算节点仍然有状态，扩缩容时要考虑分片和副本布局。

大多数自建团队适合第二条路线，循序把冷数据或容量瓶颈迁过去；真正想做到计算节点随任务弹性伸缩，就要评估云服务或 SharedMergeTree 的成熟度。

## 配置：对象存储磁盘与本地缓存

下面是一段最小化的 storage_configuration 示例，S3 磁盘负责持久化，cache 磁盘使用本地路径做缓存，再定义一个只用缓存卷的 storage policy。凭据不要写死，实际会用环境的 secrets 或配置文件权限隔离。

```xml
<clickhouse>
  <storage_configuration>
    <disks>
      <s3_main>
        <type>s3</type>
        <endpoint>https://s3.example.com/lakehouse/clickhouse/</endpoint>
        <access_key_id>${S3_AK}</access_key_id>
        <secret_access_key>${S3_SK}</secret_access_key>
        <region>us-east-1</region>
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
          <volume>
            <disk>local_cache</disk>
          </volume>
        </volumes>
      </s3_tiered>
    </policies>
  </storage_configuration>
</clickhouse>
```

建表时把 storage_policy 指向 s3_tiered，并显式指定分区和排序键。分区不要过细，否则对象存储里会塞进大量小文件，后台合并的请求数也会放大。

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
SETTINGS storage_policy = 's3_tiered',
         index_granularity = 8192,
         ttl_only_drop_parts = 1;
```

`ttl_only_drop_parts = 1` 是为了让 TTL 删除整块 partition，而不是改写每个 part 再重新上传对象存储，能省下大量 PUT 和合并开销。

## 查询性能：冷读、缓存与合并

对象存储最直接的变化是延迟结构。本地 NVMe 的一次随机读是微秒级，对象存储的一个 GET 请求通常要几十到几百毫秒，而且每个 part 的 mark、index、列数据都可能产生独立请求。ClickHouse 会尽量把读放大降到可控范围：主键稀疏索引常驻内存，mark cache 缓存偏移，读一列时按 granule 成批拉取。真正决定体验的是本地缓存大小和命中率。缓存装得下热分区时，日常查询和本地磁盘差别不大；缓存过小时会反复淘汰、回源，延迟和对象存储请求费一起飙升。

所以评估不能只看单条 SQL 的耗时，要分别测试冷缓存和热缓存，观察每次查询的 S3 读取次数与时间。下面这条查询从 query_log 里按小时汇总查询延迟和 S3 访问情况，适合作为上线前后的对照。

```sql
SELECT
  toStartOfHour(event_time) AS hour,
  count() AS queries,
  round(avg(query_duration_ms)) AS avg_ms,
  round(quantile(0.95)(query_duration_ms)) AS p95_ms,
  sum(ProfileEvents['S3ReadRequestsCount']) AS s3_reqs,
  sum(ProfileEvents['S3ReadMicroseconds']) / 1000 AS s3_ms
FROM system.query_log
WHERE type = 'QueryFinish'
  AND event_date = today()
  AND query_kind = 'Select'
GROUP BY hour
ORDER BY hour;
```

缓存统计则可以直接看 system.filesystem_cache，重点看命中率和淘汰量，而不是只看 max_size 有没有配够。后台 merge 在存算分离下也值得重新审视：合并会读取多个 part 并写出新 part，在对象存储上既是带宽消耗也是请求数消耗。写入频繁的表要把 part 大小、合并线程和分区策略一起调，不然 merge 风暴叠加查询回源，很容易把对象存储的限流打出来。

## Kubernetes 上的部署取舍

在 Kubernetes 里跑 ClickHouse，常见的组合是 Keeper 独立部署，查询和写入节点由 StatefulSet 或 ClickHouse Operator 管理。存算分离后，节点上的本地盘只需要承载缓存和少量元数据，可以用 local PV 绑定到具体节点，保证 Pod 重建后还能挂上原来的缓存，避免缓存彻底冷启动。把缓存放在网络存储上意义不大，延迟又回去了。

计算节点要弹性，前提是无状态。如果用的是普通 MergeTree，Pod 仍然对应固定的 shard 和 replica，重启需要重新同步元数据，扩容之后还要做数据重分布，Operator 只能简化部署，不能改变复制模型。只有在 SharedMergeTree 这类共享元数据的架构下，才谈得上按查询负载随时加减无状态节点，再通过负载均衡层分发请求。另外，Keeper 必须三节点以上、独立磁盘并做反亲和，别和计算节点混在同一批机器上，否则 Keeper 抖动会放大成整集群不可用。

## 成本与边界：什么时候值得做

存算分离的优势是把“为峰值容量买盘”变成“按实际数据量付费”，计算节点可以在夜间缩容，冷数据放在对象存储的成本也明显低于本地副本。但它不是无条件的：如果业务是稳定的高并发低延迟查询、热数据完全放得下本地 NVMe，那么本地盘方案依然更简单、更便宜，也少了一层缓存调优和对象存储依赖。反过来，数据量增长快、查询有明显波峰波谷、需要多个计算集群共享同一份历史数据时，存算分离的价值才真正体现。

落地前我会先算三笔账：热工作集能否放进缓存；对象存储的请求费和跨区流量是否被忽略；后台合并产生的写放大能否接受。同时别忘了备份，对象存储不是备份，误删表或错误写入仍需要独立的备份策略和生命周期管理。把这些边界讲清楚，再决定把哪些表迁过去，比一次性全部上云稳得多。
