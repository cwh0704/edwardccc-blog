---
title: "云原生数据栈：Kubernetes Operator 管理 ClickHouse"
date: 2026-06-23 20:19:00
description: "用 Altinity ClickHouse Operator 部署集群：CHI/CHK 资源、分片副本与 Keeper 配置、副本一致性、监控升级和备份，以及有状态工作负载的常见坑点。"
categories:
  - 大数据
tags:
  - ClickHouse
  - Operator
cover: /img/covers/cloud-native-data-stack-clickhouse-operator.svg
---

把 ClickHouse 交给 Kubernetes Operator 管理，省掉的是创建 StatefulSet、生成配置、维护副本关系这类重复工作；换来的是新的状态问题：PVC 谁保留、滚动重启先动哪个副本、Keeper 失去多数派时集群会怎样。下面结合一个简化示例集群，说明 ClickHouse Operator 的配置方式和生产上更值得关注的边界。

<!-- more -->

## Operator 到底替你做了什么

Altinity ClickHouse Operator 主要通过自定义资源描述集群：`ClickHouseInstallation`（缩写 CHI）描述 ClickHouse 集群，`ClickHouseKeeperInstallation`（缩写 CHK）描述 Keeper 集群，另外还有 Operator 配置和模板资源。控制器把 CHI 里的分片数、副本数、模板和存储声明翻译成 StatefulSet、Service、ConfigMap 和 PVC，并生成 `remote_servers` 配置。它的价值在于把分片副本拓扑和 Kubernetes 对象对齐，并在 Pod 变化时持续调和。

Operator 生成的对象不要手改，下次调谐可能被覆盖；所有变更都改自定义资源并用 Git 管理。下面示例包含一个三节点 Keeper 和一个两分片两副本的 ClickHouse 集群，存储模板显式设置 `reclaimPolicy: Retain`，避免删除资源时把数据一起清掉：

```yaml
apiVersion: clickhouse-keeper.altinity.com/v1
kind: ClickHouseKeeperInstallation
metadata:
  name: clickhouse-keeper
spec:
  configuration:
    clusters:
      - name: keeper
        layout:
          replicasCount: 3
  defaults:
    templates:
      podTemplate: keeper-pod
      dataVolumeClaimTemplate: keeper-data
  templates:
    podTemplates:
      - name: keeper-pod
        spec:
          containers:
            - name: clickhouse-keeper
              image: altinity/clickhouse-keeper:25.8.16.10002.altinitystable
              resources:
                requests: {cpu: "500m", memory: 1Gi}
                limits: {cpu: "2", memory: 4Gi}
    volumeClaimTemplates:
      - name: keeper-data
        reclaimPolicy: Retain
        spec:
          accessModes: [ReadWriteOnce]
          resources:
            requests:
              storage: 10Gi
---
apiVersion: clickhouse.altinity.com/v1
kind: ClickHouseInstallation
metadata:
  name: analytics
spec:
  defaults:
    templates:
      podTemplate: clickhouse-pod
      dataVolumeClaimTemplate: data
  configuration:
    zookeeper:
      keeper:
        name: clickhouse-keeper   # 按 CHK 名称解析 Keeper 地址
    clusters:
      - name: main
        layout:
          shardsCount: 2
          replicasCount: 2
  templates:
    podTemplates:
      - name: clickhouse-pod
        spec:
          containers:
            - name: clickhouse
              image: altinity/clickhouse-server:25.8.16.10002.altinitystable
              resources:
                requests: {cpu: "4", memory: 16Gi}
                limits: {cpu: "8", memory: 32Gi}
    volumeClaimTemplates:
      - name: data
        reclaimPolicy: Retain
        spec:
          accessModes: [ReadWriteOnce]
          storageClassName: fast-ssd
          resources:
            requests:
              storage: 500Gi
```

配置里的 `zookeeper` 字段是历史命名，连 ClickHouse Keeper 也写在这里，可以引用 CHK 名称，也可以直接列 `host:port` 指向外部 ZooKeeper。`dataVolumeClaimTemplate` 会为每个副本生成独立 PVC 并挂到默认数据目录；Keeper 节点还要配合反亲和或 Pod 分布策略，分散到不同节点和可用区。

## 分片、副本与数据分布

分片决定数据水平切分，副本决定高可用。Operator 会把 CHI 里的集群名写进 `remote_servers`，示例中集群名是 `main`，因此 DDL 用 `ON CLUSTER main`；同时注入 `{installation}`、`{cluster}`、`{shard}`、`{replica}` 等宏，`{database}` 和 `{table}` 则是 ClickHouse 自带宏。建表时先用 `ReplicatedMergeTree` 建本地表，再建 `Distributed` 表作为查询入口：

```sql
CREATE DATABASE IF NOT EXISTS main ON CLUSTER main;

CREATE TABLE main.events_local ON CLUSTER main
(
    tenant_id UInt32,
    event_time DateTime,
    event_type LowCardinality(String),
    payload String
)
ENGINE = ReplicatedMergeTree(
    '/clickhouse/{installation}/{cluster}/tables/{shard}/{database}/{table}',
    '{replica}')
PARTITION BY toYYYYMM(event_time)
ORDER BY (tenant_id, event_time);

CREATE TABLE main.events ON CLUSTER main AS main.events_local
ENGINE = Distributed(main, main, events_local, cityHash64(tenant_id));
```

分片键选得不好会导致热点或查询放大：按自增 ID 取模看似均匀，但范围查询会扫到所有分片；按大租户 ID 哈希时，如果某个租户占比很高，也会把单个分片压垮，必要时用更均匀的组合键。写入通过 Distributed 表分发时，默认是异步落到各分片的本地队列，`insert_distributed_sync = 1` 会让写入等待分片确认，可以用 `system.distribution_queue` 观察积压。`internal_replication = true` 时每个分片只写一个健康副本，再靠 Keeper 复制到其他副本。

一致性设置容易混淆：`insert_quorum` 和 `select_sequential_consistency` 是 ReplicatedMergeTree 层的设置，不是 Distributed 表的设置。开启 quorum 写入能保证写入达到副本数，但可用性取决于在线副本数，两副本配置通常要求两个副本都在线；`select_sequential_consistency` 需要配合 quorum 写入才有意义，可用副本不足时查询会直接报错。通过 Distributed 写入时最好确认这些设置是否按预期传到分片，必要时用 `SYSTEM SYNC REPLICA` 或在本地表上校验。

## 监控、升级与备份

ClickHouse 可以在配置里启用 Prometheus 指标端点，配合 ServiceMonitor 抓取；Operator 自身也会暴露一部分资源和副本指标。重点面板包括活跃查询、Merge 队列与 part 数量、副本队列积压和只读状态、Keeper 连接与延迟、磁盘和内存、distributed 队列。最该告警的三类：副本变只读、part 数量接近 `parts_to_delay_insert` 和 `parts_to_throw_insert` 阈值、Keeper 失去多数派。

```bash
# 查看 CHI 管理的 Pod 与副本只读状态
kubectl -n clickhouse get pods -l clickhouse.altinity.com/chi=analytics
kubectl -n clickhouse exec chi-analytics-main-0-0-0 -- \
  clickhouse-client --query \
  "SELECT database, table, is_readonly, queue_size, absolute_delay
   FROM system.replicas FORMAT Vertical"
```

升级镜像只需改 CHI 里的镜像版本，Operator 会滚动更新 Pod。滚动重启会中断正在执行的查询，ClickHouse 启动加载 part 也需要时间，探针过紧会反复重启；建议在业务低峰执行，配合就绪摘流、反亲和和足够的启动探针时间。表结构变更不由 Operator 代管，需要独立的迁移流程；`ON CLUSTER` 的 DDL 走分布式 DDL 队列，副本离线时可能部分失败，必须检查 `system.distributed_ddl_queue` 并确认每个节点的 `system.tables` 一致。Operator 的 hooks 也能在事件上执行 SQL，但像 `ClusterReconcile` 这类事件会在每次调谐触发，写 hook 时要限定事件并保证幂等。

备份可以用 ClickHouse 原生 `BACKUP` 命令，`ON CLUSTER` 要求所有节点都能访问同一个共享目标，对象存储最省事；增量备份用 `SETTINGS base_backup` 指向上一次基础备份：

```sql
-- 全量备份到对象存储，所有节点共享同一目标
BACKUP DATABASE main ON CLUSTER main
TO S3('https://backup-bucket.s3.example.com/clickhouse/2026-06-23',
       'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY');

-- 增量备份：base_backup 指向基础备份目录
BACKUP DATABASE main ON CLUSTER main
TO S3('https://backup-bucket.s3.example.com/clickhouse/2026-06-24',
       'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY')
SETTINGS base_backup = S3(
    'https://backup-bucket.s3.example.com/clickhouse/2026-06-23',
    'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY');
```

复制表在备份时会由副本协调，同一份 part 只存一次。也可以用 clickhouse-backup 这类工具做按 part 的增量、去重和跨存储迁移。无论用哪种方式，都要定期做恢复演练，并把 Keeper 元数据和集群配置一起纳入备份范围。

## 有状态工作负载的边界

- **删除资源不等于释放历史**：删掉 CHI 是否清理 PVC 取决于 `reclaimPolicy` 和模板配置，默认的 `Retain` 更安全，但会留下需要人工清理的 PVC；误删前先确认备份和保留策略。
- **资源限制要给足内存**：ClickHouse 会用大量内存做聚合、排序、Merge 和缓存，limit 过低会被 OOM kill，副本反复重启后还可能触发数据修复；CPU limit 过低会造成限流，内存配额要和 `max_memory_usage` 等查询级设置一起规划。
- **增加分片不会自动重分布**：新增 shard 后新数据会写过去，历史数据需要手动 reshard 或按分区迁移，分片数量和分片键要提前规划。
- **Keeper 要奇数且跨故障域**：三节点是最低可用配置，节点与 ClickHouse 混部时要防止资源争抢导致心跳超时；Keeper 对磁盘 fsync 延迟敏感，尽量用本地 SSD 并和其他重负载隔离。
- **Operator 与 ClickHouse 版本组合**：升级前先在测试集群验证 CRD 默认值、生成配置和探针变化，避免生成配置不兼容或滚动重启策略改变。

Operator 能显著降低部署成本，但它不是数据库运维的替代品。备份演练、容量规划、故障切换和 schema 迁移仍然要按有状态系统的标准来做，只是载体从虚拟机变成了 Kubernetes；团队如果已经在 Kubernetes 上标准化运维、能承担 CRD 生命周期，它才划算，否则托管服务仍可能是更省心的选择。

## 参考文档

- [Altinity Documentation — Creating your first ClickHouse cluster](https://docs.altinity.com/altinitykubernetesoperator/kubernetesquickstartguide/quickcluster/)
- [Altinity Documentation — ClickHouse Cluster Settings](https://docs.altinity.com/altinitykubernetesoperator/kubernetesoperatorguide/clustersettings/)
- [Altinity Documentation — Enabling Replication](https://docs.altinity.com/altinitykubernetesoperator/kubernetesquickstartguide/quickzookeeper/)
- [ClickHouse Documentation — ClickHouse Keeper](https://clickhouse.com/docs/guides/oss/deployment-and-scaling/keeper)
- [Altinity Blog — What's New in Altinity Kubernetes Operator for ClickHouse?](https://altinity.com/blog/whats-new-in-altinity-clickhouse-operator)
