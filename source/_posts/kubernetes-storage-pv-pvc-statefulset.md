---
title: "Kubernetes 存储：PV、PVC 与 StatefulSet"
date: 2022-09-07 21:06:00
description: "从 Pod 重建后数据丢失和 PVC 挂载冲突的排查切入，讲清 PV、PVC、StorageClass 的绑定回收机制、访问模式的真实含义，以及 StatefulSet 的稳定标识与数据库容器化的取舍。"
categories:
  - 云原生
tags:
  - Kubernetes
  - 存储
cover: /img/covers/kubernetes-storage-pv-pvc-statefulset.svg
---

hostPath 数据与节点绑定，维护后 Pod 若在另一节点重建，原数据不会随之迁移。PVC 也受卷绑定与节点亲和性约束，新节点不符合条件时 Pod 仍可能 Pending，`kubectl describe` 会记录相应事件。排查需同时核对调度、卷绑定、访问模式和底层存储能力，不能仅凭 PVC 存在判断数据与挂载已恢复。

<!-- more -->

## PV、PVC 与 StorageClass 的分工

PV 是集群级资源，描述一块真实可用的底层存储；PVC 是命名空间级资源，表达业务容器需要多大容量与何种访问模式。两者的绑定严格一对一：PVC 匹配到某块 PV 后，引用关系随即锁定，其他 PVC 无法抢占同一块 PV。

StorageClass 负责把“如何创建存储”模板化。PVC 指定 `storageClassName` 后，对应的 CSI provisioner 会动态创建底层卷和 PV 对象，免去手工预建 PV 的负担。集群里也可以通过 `volumeName` 静态绑定已有 PV，或者为某个 StorageClass 加上默认注解，让未声明存储类的 PVC 自动继承它。

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: ssd-wffc
provisioner: ebs.csi.example.com
parameters:
  type: gp3
volumeBindingMode: WaitForFirstConsumer
reclaimPolicy: Retain
allowVolumeExpansion: true
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: mysql-data
spec:
  storageClassName: ssd-wffc
  accessModes: [ReadWriteOnce]
  resources:
    requests:
      storage: 50Gi
```

### 三个容易配置反的关键字段

`volumeBindingMode: WaitForFirstConsumer` 让 PVC 暂缓绑定，直到真正引用它的 Pod 进入调度阶段。调度器会综合 Pod 的节点亲和性、拓扑约束和可用区，再通知 provisioner 在目标可用区创建卷，避免卷建在 A 区、Pod 却只能调度到 B 区的死锁。

`reclaimPolicy: Retain` 确保删除 PVC 后依然保留 PV 与底层磁盘，防止误删命名空间或重建工作负载时把生产库清空。设为 `Retain` 的 PV 在 PVC 删除后会进入 `Released` 状态，必须人工清理 `claimRef` 并核对数据后才能再次绑定。

`allowVolumeExpansion: true` 控制能否触发在线扩容，但最终是否免重启生效还要看 CSI 驱动和卷内文件系统能力。扩容流程分为控制面扩盘和节点面扩文件系统两步，PVC 状态会先停在 `FileSystemResizePending`，等 kubelet 在节点完成在线 resize 或 Pod 下次挂载时补齐。

## CSI 卷生命周期与挂载排查

排障之前先把卷从申请到进容器的完整控制链路理清。在 Kubernetes 1.24 环境下，一块遵循 CSI 规范的云盘挂载要跨越控制面与节点面四个组件：

```mermaid
sequenceDiagram
accTitle: WaitForFirstConsumer 下的 CSI 供给与挂载链路
  participant Scheduler as 调度器
  participant Provisioner as external-provisioner
  participant Controller as attachdetach-controller
  participant Attacher as external-attacher
  participant Kubelet as 目标节点 kubelet
  participant CSI as CSI 驱动
  Scheduler->>Scheduler: 选定目标节点，PVC 写入 selected-node
  Provisioner->>CSI: CreateVolume
  CSI-->>Provisioner: 创建底层卷
  Provisioner->>Provisioner: 创建 PV 并绑定 PVC
  Controller->>Controller: 创建 VolumeAttachment
  Attacher->>CSI: ControllerPublishVolume
  CSI-->>Attacher: 附着为节点块设备
  Kubelet->>CSI: NodeStageVolume：挂载到节点全局目录
  Kubelet->>CSI: NodePublishVolume：映射到 Pod 路径
```

### 访问模式与挂载冲突复现

`ReadWriteOnce`（RWO）常被误解成“只能被一个 Pod 使用”，它实际约束的是节点级挂载：同一时刻只能附着到单个节点，落在同一节点上的多个 Pod 依然可以共用同一块 RWO 卷。`ReadWriteMany`（RWX）要求底层本身是共享文件系统（如 NFS、CephFS），但共享挂载并不自动解决并发写覆盖，应用仍需文件锁或按副本分目录。

单 Pod 独享语义 `ReadWriteOncePod`（RWOP）在 Kubernetes 1.22 作为 alpha 引入，依赖 CSI 驱动与特性开关，在 1.24 集群中仍未达到稳定阶段，生产环境通常还是依靠 RWO 搭配 StatefulSet 约束。文件读写权限则与访问模式无关，由卷内目录属主与 Pod 安全上下文里的 `fsGroup` 共同决定。

在本地测试集群中，将同一块 RWO PVC 同时挂给两个节点上的 Pod，用 `kubectl describe` 与 `get volumeattachment` 对照附着状态和挂载失败事件：

```bash
$ kubectl get volumeattachment
NAME               ATTACHER              PV                                       NODE          ATTACHED   AGE
csi-8a91c4e0f2b1   ebs.csi.example.com   pvc-4b19f20a-7c31-41e0-9f81-1182c4e91a   node-az1-02   true       18m

$ kubectl describe pvc mysql-data | tail -n 8
Events:
  Type    Reason                 Age    From                         Message
  ----    ------                 ----   ----                         -------
  Normal  WaitForFirstConsumer   19m    persistentvolume-controller  waiting for first consumer to be created before binding
  Normal  ProvisioningSucceeded  18m    ebs.csi.example.com          Successfully provisioned volume pvc-4b19f20a-...

$ kubectl describe pod mysql-standby | tail -n 6
Events:
  Type     Reason              Age   From                     Message
  ----     ------              ----  ----                     -------
  Warning  FailedAttachVolume  42s   attachdetach-controller  Multi-Attach error for volume "pvc-4b19f20a-..." Volume is already used by pod(s) mysql-0
```

只要 `VolumeAttachment` 的 `ATTACHED` 仍指向旧节点，新节点上的 Pod 就会持续卡在 `ContainerCreating`。

遇到 PVC 卡在 `Pending`，优先看事件里的 StorageClass 名称、provisioner 权限以及是否存在可用区配额不足；遇到 PVC 卡在 `Terminating`，多半是有未退出 Pod 仍引用该卷，`kubernetes.io/pvc-protection` finalizer 正在拦截删除。

### 在线扩容流程与 StatefulSet 扩容卡点

当卷空间吃紧且 StorageClass 已开启 `allowVolumeExpansion: true` 时，直接调大 PVC 的 `spec.resources.requests.storage` 会触发两阶段 CSI 扩容。控制面的 `external-resizer` 先调用 `ControllerExpandVolume` 扩大云盘底层块设备容量，随后把 PVC 标记为 `FileSystemResizePending`。

当目标 Pod 处于运行挂载状态时，所在节点的 kubelet 会自动调用 `NodeExpandVolume`，在线执行 `resize2fs`（ext4）或 `xfs_growfs`（xfs）撑大文件系统，整个过程对业务基本无感；如果 PVC 当时没有挂载到任何 Pod，文件系统扩容就会一直等待到下次 Pod 挂载才完成。

StatefulSet 扩容卷时还有一个常见障碍：直接修改 StatefulSet 里的 `volumeClaimTemplates` 容量会被 apiserver 拒绝。在 Kubernetes 1.24 环境下，常规做法是逐个 `kubectl patch pvc` 调大现有每个副本对应的 PVC 容量，使存量副本先完成在线扩容。

如果希望后续新扩容出的副本也使用新容量，需要在确认存量副本运行稳定的前提下，执行 `kubectl delete sts mysql --cascade=orphan` 仅删控制器而保留运行中的 Pod，再以更新后的 `volumeClaimTemplates` 重新 `apply` StatefulSet。

## StatefulSet 的稳定标识与 NotReady 故障保护

StatefulSet 相比 Deployment 提供了三项确定性契约：稳定的网络标识、每个序号独占的持久卷，以及有序的启停与滚动更新。配合 Headless Service，每个副本都会拥有 `mysql-0.mysql-headless` 这样固定的 DNS 记录，集群成员发现与主从指向不必依赖漂移的 Pod IP。

```yaml
apiVersion: v1
kind: Service
metadata:
  name: mysql-headless
spec:
  clusterIP: None
  selector:
    app: mysql
  ports:
    - port: 3306
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: mysql
spec:
  serviceName: mysql-headless
  replicas: 2
  selector:
    matchLabels:
      app: mysql
  template:
    metadata:
      labels:
        app: mysql
    spec:
      containers:
        - name: mysql
          image: registry.example.com/mysql:8.0.30
          envFrom:
            - secretRef:
                name: mysql-secret
          volumeMounts:
            - name: data
              mountPath: /var/lib/mysql
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes: [ReadWriteOnce]
        storageClassName: ssd-wffc
        resources:
          requests:
            storage: 50Gi
```

`podManagementPolicy` 默认为 `OrderedReady`，前一个序号就绪后才启动下一个；副本间无严格启动先后依赖时可改成 `Parallel` 缩短扩缩容耗时。滚动更新中的 `partition` 字段允许先灰度升级序号大于等于指定值的副本，观察稳定后再逐步把 `partition` 降为 0。

`volumeClaimTemplates` 创建后不可直接修改字段，生成的 PVC 统一按 `<模板名>-<StatefulSet名>-<序号>` 命名。缩容或删除 StatefulSet 时默认保留原有 PVC（1.23 引入了 alpha 阶段的 `persistentVolumeClaimRetentionPolicy`，默认策略仍保持 `Retain`），重新扩容时同序号 Pod 会自动重新挂载原卷继续使用旧数据。

### 节点 NotReady 时为何不自动重建 Pod

使用 StatefulSet 运行数据库或协调服务时，最容易令人意外的现象是：某台工作节点断电变成 `NotReady`，超过默认的 5 分钟驱逐宽限期后，Deployment 管理的无状态 Pod 很快就在健康节点拉起了新实例，而 StatefulSet 的 `mysql-0` 却永远停在 `Terminating` 状态，不会自动迁移重建。

StatefulSet 的“至多单实例（at-most-one）”约束用于避免同一序号同时运行。控制面无法区分节点断电与到 apiserver 的网络分区；失联节点上的 `mysql-0` 可能仍在写存储或持有分布式锁，此时在健康节点再启动一个 `mysql-0` 会产生双写与脑裂风险，破坏数据一致性。

因为失联节点上的 kubelet 无法向 apiserver 上报容器已停止，StatefulSet 控制器会一直阻塞，直到旧节点恢复心跳完成优雅退出，或者由运维人员介入打破僵局。

### 确认节点离线后的安全强制恢复步骤

人工恢复必须先通过带外方式确认旧节点已隔离，确保旧进程不会继续写入，再执行强制删除：

- 通过云厂商控制台、带外管理卡（IPMI）或物理机房确认失联节点已经彻底关机、重启或被网络隔离，确保旧进程不可能再向存储写入。
- 检查对应云盘的挂载状态与集群里的 `VolumeAttachment`，确认底层存储已从故障节点解挂，避免新 Pod 起来后立刻报 `Multi-Attach` 阻塞。
- 确认无双写风险后，在集群中执行强制删除命令释放序号：`kubectl delete pod mysql-0 --grace-period=0 --force`。
- 观察新 `mysql-0` 调度到健康节点并完成卷挂载，最后核对数据库主从复制位点或应用层选主状态是否正常。

## 存储拓扑选型与数据库容器化边界

把有状态服务尤其是数据库放进 Kubernetes，架构选型重点落在底层存储方案的取舍。三种主流拓扑在性能、迁移能力与运维门槛上各有侧重：

| 存储方案 | 读写延迟与 IOPS | 跨节点迁移能力 | 在线扩容 | 容灾与运维门槛 |
| :--- | :--- | :--- | :--- | :--- |
| 云盘 CSI（如 gp3/云硬盘） | 延迟中等，受网络与磁盘规格上限约束 | 同可用区内可自动解挂迁移到其他节点 | 支持控制面加容量 + 文件系统在线扩容 | 依赖云厂商多副本持久化，集群侧运维最省心 |
| Local PV + 本地 NVMe RAID | 延迟最低，IOPS 接近裸金属极限 | 卷钉死在单机，节点损毁无法自动漂移 | 难以在线扩容，通常依赖扩节点重平衡 | 单盘无跨机冗余，必须靠应用层多副本与反亲和保障 |
| 分布式存储（如 Rook-Ceph） | 多一跳网络复制，fsync 延迟偏高且易受集群抖动影响 | 跨节点自由漂移，块存储（RBD）与文件（CephFS）通吃 | 存储池加 OSD 即可弹性扩展 | 自建存储集群排障复杂，对网络带宽和值班能力要求高 |

性能瓶颈往往不在容器隔离本身，而在存储链路：切忌把数据库数据目录写在容器可写层（overlayfs 写放大极重），挂载参数、块设备队列和网络盘突发积分耗尽都会直接拉高 `fsync` 尾延迟。

备份边界同样要提前划清。`reclaimPolicy: Retain` 和 CSI `VolumeSnapshot`（1.20 起 GA，仅适用于 CSI 驱动）只能防住一部分误操作，快照一致性高度依赖驱动与应用配合（是否做表锁或文件系统冻结），不能替代定期的逻辑备份、WAL 归档以及跨区恢复演练。

StatefulSet 本身不管选主、不管主从复制也不管故障切换。没有成熟的 Operator 或专门的 DBA 团队兜底时，核心业务库采用托管数据库或独立主机部署往往比强行容器化更稳妥。

## 参考文档

- [Kubernetes Documentation — Persistent Volumes](https://kubernetes.io/docs/concepts/storage/persistent-volumes/)
- [Kubernetes Documentation — Storage Classes](https://kubernetes.io/docs/concepts/storage/storage-classes/)
- [Kubernetes Documentation — StatefulSets](https://kubernetes.io/docs/concepts/workloads/controllers/statefulset/)
- [Kubernetes Documentation — Volume Snapshots](https://kubernetes.io/docs/concepts/storage/volume-snapshots/)
- [Kubernetes Blog — Kubernetes 1.23: StatefulSet PVC Auto-Deletion (alpha)](https://kubernetes.io/blog/2021/12/16/kubernetes-1-23-statefulset-pvc-auto-deletion/)
- [Portworx Blog — Learning To Love Stateful Apps In Kubernetes](https://portworx.com/blog/learning-to-love-stateful-apps-in-kubernetes/)
