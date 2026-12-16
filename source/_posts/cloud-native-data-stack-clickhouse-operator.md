---
title: "云原生数据栈：Kubernetes Operator 管理 ClickHouse"
date: 2026-06-23 20:19:00
description: "记录使用 ClickHouse Operator 管理集群的实践，涵盖分片副本、Keeper 配置、监控告警、滚动升级与备份，并总结有状态工作负载的常见坑点。"
categories:
  - 大数据
tags:
  - ClickHouse
  - Operator
cover: /img/covers/cloud-native-data-stack-clickhouse-operator.svg
---

把 ClickHouse 交给 Kubernetes Operator 管理，省掉的是创建 StatefulSet、生成配置、维护副本关系这类重复工作；换来的是新的状态问题：PVC 谁保留、滚动重启先动哪个副本、Keeper 失去多数派时集群会怎样。下面结合一个本地示例集群，记录 ClickHouse Operator 的配置方式和生产上更值得关注的边界。

<!-- more -->

## Operator 到底替你做了什么

ClickHouse Operator 通过自定义资源描述集群。常见的是 `ClickHouseCluster` 和一个定义默认模板的 `ClickHouseInstallation`：前者声明分片数、副本数、Keeper、存储和镜像，Operator 控制器再把它们翻译成 StatefulSet、Service、ConfigMap 和 PVC，并生成 `remote_servers` 配置。它的价值在于把分片副本拓扑和 Kubernetes 对象对齐，并在 Pod 变化时持续调和。

但要注意，Operator 生成的对象不要手改，下次调谐可能覆盖。所有变更都应该改自定义资源，用 Git 管起来。下面是一个两分片两副本、三节点 Keeper 的简化配置：

```yaml
apiVersion: clickhouse.altinity.com/v1
kind: ClickHouseInstallation
metadata:
  name: analytics
spec:
  configuration:
    zookeeper:
      nodes:
        - tags: ["keeper"]
          count: 3
    clusters:
      - name: main
        layout:
          shardsCount: 2
          replicasCount: 2
        templates:
          podTemplate: clickhouse-pod
  templates:
    podTemplates:
      - name: clickhouse-pod
        spec:
          containers:
            - name: clickhouse
              image: clickhouse/clickhouse-server:25.8
              resources:
                requests: {cpu: "4", memory: 16Gi}
                limits: {cpu: "8", memory: 32Gi}
              volumeMounts:
                - name: data
                  mountPath: /var/lib/clickhouse
          volumes:
            - name: data
              persistentVolumeClaim:
                claimName: clickhouse-data
```

真实环境通常使用 volumeClaimTemplates 为每个副本生成独立 PVC，并选择本地 SSD 或高性能块存储；Keeper 节点要做反亲和，分散到不同可用区。

## 分片、副本与数据分布

分片决定数据水平切分，副本决定高可用。建表时用 `ReplicatedMergeTree` 并在 `ON CLUSTER` 上执行，再建 `Distributed` 表作为查询入口。分片键选得不好会导致热点或查询放大，比如按自增 ID 取模看似均匀，但范围查询会扫到所有分片；按天或租户哈希更常见。

```sql
CREATE TABLE main.events_local ON CLUSTER main
(
    tenant_id UInt32,
    event_time DateTime,
    event_type LowCardinality(String),
    payload String
)
ENGINE = ReplicatedMergeTree('/clickhouse/tables/{shard}/main/events_local', '{replica}')
PARTITION BY toYYYYMM(event_time)
ORDER BY (tenant_id, event_time);

CREATE TABLE main.events ON CLUSTER main AS main.events_local
ENGINE = Distributed(main, main, events_local, cityHash64(tenant_id));
```

写入通过 Distributed 表分发，注意 `insert_distributed_sync` 和 `insert_quorum` 的取舍：开启 quorum 能提高副本一致性，但写入可用性取决于副本在线数。查询侧如果需要强一致读，可以配合 `select_sequential_consistency`，代价是可能等待副本同步。

## 监控、升级与备份

ClickHouse 自带 Prometheus 指标端点，配合 ServiceMonitor 抓取即可。重点面板包括活跃查询、Merge 队列与 part 数量、副本队列积压和只读状态、Keeper 连接、磁盘与内存。最该告警的三类：副本变只读、part 数量异常增长导致 too many parts、Keeper 失去多数派。

```bash
# 查看 Operator 管理的 Pod 与副本只读状态
kubectl -n clickhouse get pods -l clickhouse.altinity.com/chi=analytics
kubectl -n clickhouse exec analytics-main-0-0 -- \
  clickhouse-client --query \
  "SELECT database, table, is_readonly, queue_size FROM system.replicas FORMAT Vertical"
```

升级镜像只需改自定义资源中的镜像版本，Operator 会滚动重启 Pod。问题在于滚动重启会中断正在执行的查询，而且 ClickHouse 启动加载 part 需要时间，如果探针过紧会反复重启。建议配合流量摘除、控制最大不可用副本数，并在业务低峰执行。表结构变更不会由 Operator 代管，需要独立的迁移流程；`ON CLUSTER` 的 DDL 在副本落后时也可能部分失败，必须校验每个节点的 schema 版本。

备份可以用内置 `BACKUP` 命令写到对象存储，或使用 clickhouse-backup 做增量备份：

```sql
BACKUP TABLE main.events ON CLUSTER main
TO S3('https://s3.example.com/backup/events', 'KEY', 'SECRET');
```

## 有状态工作负载的边界

- **删除资源不等于释放历史**：删掉 installation 是否清理 PVC 取决于 reclaim 策略和模板配置，误删不可逆，先确认备份和保留策略。
- **资源限制要给足内存**：ClickHouse 会大量使用内存做聚合和缓存，limit 过低会被 OOM kill，副本反复重启后还可能触发数据修复。
- **增加分片不会自动重分布**：新增 shard 后新数据会写过去，历史数据需要手动 reshard 或按分区迁移，提前规划分片数量很重要。
- **Keeper 必须奇数且跨故障域**：三节点是最低可用配置，节点与 ClickHouse 混部时要防止资源争抢导致心跳超时。
- **Operator 版本与 ClickHouse 版本组合**：升级前先在测试集群验证 CRD 和默认配置变化，避免生成配置不兼容。

Operator 能显著降低部署成本，但它不是数据库运维的替代品。备份演练、容量规划、故障切换和 schema 迁移仍然要按有状态系统的标准来做，只是载体从虚拟机变成了 Kubernetes。
