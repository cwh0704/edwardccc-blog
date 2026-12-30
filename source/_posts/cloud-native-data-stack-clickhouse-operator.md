---
title: "云原生数据栈：Kubernetes Operator 管理 ClickHouse"
date: 2026-06-23 20:19:00
description: "用 Altinity ClickHouse Operator 部署集群：CHI/CHK 资源、分片副本与 Keeper 配置、副本一致性、监控升级和备份，以及在 Kubernetes 上运维有状态负载的注意点。"
categories:
  - 大数据
tags:
  - ClickHouse
  - Operator
cover: /img/covers/cloud-native-data-stack-clickhouse-operator.svg
---

Operator 可以生成配置、服务与有状态工作负载，数据库的数据责任仍由运维流程承担。Pod 重建是否保留数据、增加分片是否迁移历史记录、Keeper 失去多数派后哪些写入失败，都需要独立验证。先做一个单节点持久化实验，再把结论限定到分片副本与升级恢复的真实边界。

<!-- more -->

## 自定义资源与生成对象的分工

### 调和配置不等于迁移数据

`ClickHouseInstallation` 描述 ClickHouse 布局、镜像与存储模板，控制器生成 StatefulSet、Service 和配置。`ClickHouseKeeperInstallation` 描述 Keeper 的运行资源。两类对象都由 Operator 调和，但不会自动完成表结构迁移、跨分片数据重排或业务层的一致性校验。

修改生成的 StatefulSet 可能在后续调和中被覆盖，持续变更应写回自定义资源。人工删掉故障 Pod 可以触发重建，却不能修复错误配置。数据库版本、存储模板与拓扑变更需要分开执行，避免一次调和同时改变多个故障来源，使恢复路径难以判断。

实验固定 Operator 0.25.4，不依赖较新版本的 Keeper 名称自动解析能力。复制配置可通过 `zookeeper.nodes` 显式给出 Keeper 节点地址。字段名称沿用协议兼容命名，使用 Keeper 不意味着所有 ZooKeeper 配置与运维行为都可以无条件照搬。

```mermaid
flowchart LR
  C[CHI 期望配置] --> O[Operator 调和]
  K[CHK 期望配置] --> O
  O --> S[StatefulSet 与 Service]
  O --> F[生成数据库配置]
  S --> P[ClickHouse Pod]
  P --> V[独立 PVC]
  P --> Q[Keeper 协调复制]
  B[备份与恢复流程] --> V
```

## 单节点持久化实验的完整前提

实验需要 Linux、Docker、kind 0.24.0、kubectl 1.31，宿主至少有四吉字节可用内存。节点固定 Kubernetes 1.31.0，使用 kind 默认 StorageClass。安装包包含 CRD、RBAC 和控制器，不能只创建 CHI 后等待一个并不存在的 Operator。

```bash
set -eu
kind create cluster --name ch-lab --image kindest/node:v1.31.0
kubectl apply -f https://raw.githubusercontent.com/Altinity/clickhouse-operator/release-0.25.4/deploy/operator/clickhouse-operator-install-bundle.yaml
kubectl wait --for=condition=Established crd/clickhouseinstallations.clickhouse.altinity.com --timeout=90s
kubectl wait --for=condition=Established crd/clickhousekeeperinstallations.clickhouse-keeper.altinity.com --timeout=90s
kubectl -n kube-system rollout status deployment/clickhouse-operator --timeout=180s
kubectl get storageclass standard
```

安装需要管理集群级 CRD 与 RBAC 的权限，仅在新建实验集群中执行。业务工作负载使用 `ch-lab` 命名空间，不创建对外 LoadBalancer。示例仅允许默认数据库用户从回环地址访问，SQL 验证通过容器内客户端完成，不能把这套测试账号配置直接用于生产服务。

保存 `ch-installation.yaml`。单分片单副本使用普通 MergeTree，不依赖 Keeper；该选择刻意缩小实验范围，只验证调和、探针与 PVC。模板显式指定资源和保留策略，避免依赖未核对的默认行为。

```yaml
apiVersion: v1
kind: Namespace
metadata: {name: ch-lab}
---
apiVersion: clickhouse.altinity.com/v1
kind: ClickHouseInstallation
metadata: {name: analytics, namespace: ch-lab}
spec:
  defaults:
    templates:
      podTemplate: database
      dataVolumeClaimTemplate: data
  configuration:
    users:
      default/networks/ip: ["127.0.0.1"]
    clusters:
      - name: main
        layout: {shardsCount: 1, replicasCount: 1}
  templates:
    podTemplates:
      - name: database
        spec:
          restartPolicy: Always
          automountServiceAccountToken: false
          containers:
            - name: clickhouse
              image: altinity/clickhouse-server:25.8.16.10002.altinitystable
              ports:
                - {name: http, containerPort: 8123}
                - {name: native, containerPort: 9000}
              startupProbe:
                httpGet: {path: /ping, port: http}
                periodSeconds: 5
                failureThreshold: 60
              readinessProbe:
                httpGet: {path: /ping, port: http}
                periodSeconds: 5
              livenessProbe:
                tcpSocket: {port: native}
                periodSeconds: 10
              resources:
                requests: {cpu: 200m, memory: 512Mi}
                limits: {cpu: "1", memory: 2Gi}
    volumeClaimTemplates:
      - name: data
        reclaimPolicy: Retain
        spec:
          accessModes: [ReadWriteOnce]
          storageClassName: standard
          resources:
            requests: {storage: 2Gi}
```

启动探针给加载数据留出窗口，就绪探针用于摘流，存活探针仅判断本实例端口，不把 Keeper 多数派或外部依赖放进重启条件。数据库仍可能在端口可用时出现只读副本或复制积压，业务就绪与数据库健康需要额外指标，不能只看 Pod Ready。

## 分片、副本与 Keeper 的一致性边界

### 写入确认有不同层次

分片用于分散数据，副本用于保存同一分片的多个拷贝。增加副本不会增加逻辑数据容量，增加分片也不会自动搬走旧数据。分片键应同时考虑热点与查询剪枝，大租户直接按租户哈希时，单个热点租户仍可能压满一个分片，均匀键值不保证均匀负载。

复制表依赖 Keeper 保存协调元数据，数据块由 ClickHouse 副本之间传输。三节点 Keeper 容忍一个节点故障，需要跨故障域放置并控制磁盘延迟。两个 Keeper 节点不提供更好的多数派容错，数据库 Pod 的数量也不能补偿协调服务失去法定多数。

Distributed 表与复制表承担不同任务。前者将写入发送到分片，异步发送队列成功入队不等于每个目标都已确认；后者在同一分片内复制数据。排查应分别检查分发队列和副本队列，不能只用入口表的一次成功响应判断全部副本已经追平。

quorum 写入提高确认要求，也降低故障时的可写性。两个副本要求两个确认时，少一个副本就可能无法完成写入。确认副本数并不等价于任何读取都立即看到新记录，读取的一致性设置、目标副本和失败策略仍需一起核对，不能把副本复制描述成全局事务。

跨节点建表走分布式 DDL 队列，离线节点可能稍后才执行。迁移任务需检查每个节点的表结构与执行结果，超时后重试应幂等。复制路径还需区分安装、集群、分片与表，错误复用路径可能让不相关表共享协调元数据，属于高风险配置错误。

## 验证 Pod 重建后的数据与 PVC

### 先核对卷，再比较数据

命令创建三行固定数据，记录 Pod 标识与卷名，然后删除单个数据库 Pod。等待新标识出现且就绪，再查询数据与卷名。循环有时间上限，防止控制器或存储故障时无限等待；实验只操作专用安装标签，不选择其他数据库实例。

```bash
set -eu
kubectl apply -f ch-installation.yaml
for attempt in $(seq 1 90); do
  NAME=$(kubectl -n ch-lab get pod -l clickhouse.altinity.com/chi=analytics -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
  if [ -n "$NAME" ]; then break; fi
  sleep 2
done
test -n "$NAME"
kubectl -n ch-lab wait --for=condition=Ready pod -l clickhouse.altinity.com/chi=analytics --timeout=300s
POD=$(kubectl -n ch-lab get pod -l clickhouse.altinity.com/chi=analytics -o jsonpath='{.items[0].metadata.name}')
OLD_UID=$(kubectl -n ch-lab get pod "$POD" -o jsonpath='{.metadata.uid}')
PVC=$(kubectl -n ch-lab get pod "$POD" -o jsonpath='{.spec.volumes[*].persistentVolumeClaim.claimName}')
kubectl -n ch-lab exec "$POD" -- clickhouse-client --multiquery --query '
CREATE DATABASE IF NOT EXISTS lab;
CREATE TABLE IF NOT EXISTS lab.events (id UInt32) ENGINE=MergeTree ORDER BY id;
TRUNCATE TABLE lab.events;
INSERT INTO lab.events VALUES (1),(2),(3);
SELECT count() AS rows FROM lab.events FORMAT TSVWithNames;'
kubectl -n ch-lab delete pod "$POD"
NEW_UID=''
for attempt in $(seq 1 90); do
  NEW_UID=$(kubectl -n ch-lab get pod "$POD" -o jsonpath='{.metadata.uid}' 2>/dev/null || true)
  READY=$(kubectl -n ch-lab get pod "$POD" -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null || true)
  if [ -n "$NEW_UID" ] && [ "$NEW_UID" != "$OLD_UID" ] && [ "$READY" = True ]; then break; fi
  sleep 2
done
test -n "$NEW_UID" && test "$NEW_UID" != "$OLD_UID" && test "$READY" = True
NEW_PVC=$(kubectl -n ch-lab get pod "$POD" -o jsonpath='{.spec.volumes[*].persistentVolumeClaim.claimName}')
test "$PVC" = "$NEW_PVC" && printf 'same_pvc=yes\n'
kubectl -n ch-lab exec "$POD" -- clickhouse-client --query 'SELECT count() AS rows FROM lab.events FORMAT TSVWithNames'
kubectl -n ch-lab get chi analytics -o jsonpath='status={.status.status}{"\n"}'
kubectl -n ch-lab get pvc "$PVC" -o jsonpath='pvc={.status.phase}{"\n"}'
kind delete cluster --name ch-lab
```

本地测试环境预期输出，未执行真实 Kubernetes 或 ClickHouse 集群实验。调和完成可能晚于 Pod 就绪，读取 CHI 状态时应继续等到 Completed；若长期未完成，需要检查控制器日志与事件。此实验不证明复制、Keeper 容错或跨节点备份已验收。

```text
rows
3
same_pvc=yes
rows
3
status=Completed
pvc=Bound
```

卷名用于核对存储声明是否延续，数据计数用于核对这张小表；生产恢复还需比较关键表、分区、校验结果和业务水位。卷不可挂载时，反复删除 Pod 无助于恢复，应先确认存储故障域、访问模式与节点挂载事件，避免重复迁移扩大停机。

## 升级、备份与删除的恢复责任

### 保留策略需要分层检查

模板的 `reclaimPolicy` 管理 Operator 的 PVC 清理行为，底层 PV 的回收策略是另一层。本例显式 Retain；删除命名空间仍可能删除其中的 PVC，删除整个 kind 集群也会丢弃实验存储。保留设置不能替代离线备份，更不能描述成任意删除后都能恢复。

升级前保留自定义资源、镜像摘要与备份，先验证一个副本的启动与兼容性，再扩大变更。回退镜像不保证磁盘格式可降级，数据库已经完成不可逆变更时，应按恢复方案处理。控制器升级与数据库升级分开进行，避免同时改变生成配置、探针和数据格式。

备份要覆盖数据、表结构、配置与协调元数据的恢复需求，并记录一致性水位。对象存储凭据由受限 Secret 或运行环境提供，不写进 SQL 示例和版本库。恢复在新命名空间或独立集群进行，先证明可读与复制关系正确，再恢复流量，避免用恢复任务覆盖仍可用的原副本。

容量告警除磁盘余量，还需覆盖合并积压、活跃 part、只读副本、分发队列与 Keeper 延迟。查询内存设置应低于容器上限并预留后台任务空间，CPU 限流可能延长合并与复制。Operator 降低重复操作成本，存储故障、数据一致性和恢复时间仍需数据库运维负责。

控制器的管理权限与数据库用户权限分开收敛。安装包用于隔离实验，生产应核对控制器可读写的命名空间和资源，不能让普通应用账号任意修改存储模板。数据库管理用户只服务迁移与恢复任务，常规查询使用受限账号，避免网络入口与数据库权限同时过宽。

备份验收不能仅比较备份任务是否成功，还要恢复到独立目录或安装，比较表结构、分区、记录水位与业务读取。复制中的落后副本不适合无检查地作为唯一备份来源；恢复前明确可接受的数据缺口，再决定从哪份数据与协调状态重新建立集群。

## 参考文档

- [Altinity Documentation — Creating your first ClickHouse cluster](https://docs.altinity.com/altinitykubernetesoperator/kubernetesquickstartguide/quickcluster/)
- [Altinity Documentation — ClickHouse Cluster Settings](https://docs.altinity.com/altinitykubernetesoperator/kubernetesoperatorguide/clustersettings/)
- [Altinity Documentation — Enabling Replication](https://docs.altinity.com/altinitykubernetesoperator/kubernetesquickstartguide/quickzookeeper/)
- [ClickHouse Documentation — ClickHouse Keeper](https://clickhouse.com/docs/guides/oss/deployment-and-scaling/keeper)
- [Altinity Blog — What's New in Altinity Kubernetes Operator for ClickHouse?](https://altinity.com/blog/whats-new-in-altinity-clickhouse-operator)
- [Altinity Operator 0.25.4 — Custom Resource Explained](https://github.com/Altinity/clickhouse-operator/blob/release-0.25.4/docs/custom_resource_explained.md)
