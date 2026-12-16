---
title: "Kubernetes 存储：PV、PVC 与 StatefulSet"
date: 2022-09-07 21:06:00
description: "从 Pod 重建后数据丢失和 PVC 挂载冲突的排查切入，讲清 PV、PVC、StorageClass 的绑定回收机制、访问模式的真实含义，以及 StatefulSet 的稳定标识与数据库容器化的边界和坑点。"
categories:
  - 云原生
tags:
  - Kubernetes
  - 存储
cover: /img/covers/kubernetes-storage-pv-pvc-statefulset.svg
---

用 hostPath 挂本地盘跑数据库，Pod 调度到哪台节点数据就落在哪台机器上；节点维护后 Pod 被重建到另一台节点，库就空了。换成 PVC 之后数据不丢了，新的问题又来了：Pod 在另一台节点上一直 Pending，`kubectl describe` 里写着节点亲和性不匹配。存储问题往往不是 YAML 写错，而是调度、卷绑定、访问模式和底层存储能力没有对齐。

<!-- more -->

## PV、PVC 与 StorageClass 的分工

PV 是集群级资源，描述一块真实可用的存储；PVC 是命名空间级资源，描述"需要多大、什么访问方式"的申请。绑定是一对一的：PVC 匹配到 PV 后，两者的引用关系固定下来，其他 PVC 不能再抢。StorageClass 把"怎么创建存储"抽象出来，PVC 里写上 `storageClassName`，provisioner 就会按模板动态创建 PV，不必先手工维护一堆 PV；也可以通过 `volumeName` 把 PVC 绑定到指定的已有 PV，或者给 StorageClass 打默认注解让没写类的 PVC 自动使用它。

几个字段值得单独看。`volumeBindingMode: WaitForFirstConsumer` 让 PVC 等到有 Pod 使用它时再绑定，调度器可以结合 Pod 的节点亲和性、可用区来选择卷，避免卷先绑到 A 区、Pod 却只能去 B 区。`reclaimPolicy: Retain` 表示 PVC 删除后保留 PV 和数据，`Delete` 则连同底层卷一起删掉；生产库显然应该选前者，PV 状态会变成 Released，需要人工清理后才能重新绑定。`allowVolumeExpansion` 控制能否在线扩容，真正生效还取决于 CSI 驱动和文件系统是否支持，扩容时 PVC 先进入 Resizing，文件系统部分由 `FileSystemResizePending` 等待下次挂载或在线 resize 完成。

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

## 访问模式描述的是挂载语义

RWO 常被误解成"只能一个 Pod 用"，它实际约束的是节点级挂载：一次只能被一个节点挂载，同一节点上的多个 Pod 可以共用同一块 RWO 卷。RWX 则要求底层存储本身支持多节点共享读写，常见于 NFS、CephFS 等共享文件系统。ROX 是多节点只读挂载，很多块存储并不支持；单 Pod 独享的 RWOP（`ReadWriteOncePod`）是 Kubernetes 1.22 引入的 alpha 特性，只支持 CSI 卷，还要开启 feature gate 并升级相关 sidecar，2022 年生产的集群一般还没法直接依赖它。

把 RWO 卷同时交给两个跨节点调度的副本，会看到其中一个 Pod 卡在 ContainerCreating，事件里报 Multi-Attach 或卷已被挂载。文件权限是另一回事，它由卷内文件系统、目录属主和容器安全上下文决定，和访问模式无关；常见做法是在 Pod 安全上下文里配置 `fsGroup`，让卷挂载后目录组可写，或者由 CSI 驱动支持权限初始化。共享写入冲突也不会因为选了 RWX 就自动消失，还需要应用层使用文件锁或各自写独立目录。

## StatefulSet 提供稳定标识与有序生命周期

StatefulSet 与 Deployment 的区别不只是"有状态"三个字，而是一组明确的契约：稳定的网络标识、每个副本独立的存储、按序的创建、删除与滚动更新。配合 Headless Service，每个 Pod 会得到 `mysql-0.mysql-headless` 这样的稳定 DNS 名，客户端和集群成员可以据此找到具体实例，而不是拿到一组随机 Endpoints。

`podManagementPolicy` 默认是 `OrderedReady`，前一个副本 Ready 后才创建下一个，适合有启动顺序的集群；代价是故障重建时会排队，副本之间无依赖时可以改成 `Parallel`。更新策略里的 `partition` 可以做分批升级：先只更新序号大于等于 partition 的副本，观察没问题再调小。要记住，StatefulSet 不会帮你选主，也不做数据复制和备份，MySQL 主从切换、etcd 选主仍要靠应用自身或 Operator。`volumeClaimTemplates` 创建后不可修改，PVC 按 `<模板名>-<StatefulSet名>-<序号>` 命名；缩容时默认也不会删除对应的 PVC，重新扩容回来可以复用旧数据。

先定义 Headless Service，再让 StatefulSet 通过 `volumeClaimTemplates` 为每个副本申请独立 PVC：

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
```

```yaml
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: mysql
spec:
  serviceName: mysql-headless
  replicas: 2
  selector: { matchLabels: { app: mysql } }
  template:
    metadata:
      labels:
        app: mysql
    spec:
      containers:
        - name: mysql
          image: registry.example.com/mysql:8.0.30
          envFrom: [{ secretRef: { name: mysql-secret } }]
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

## 数据库容器化之前要想清楚的事

本地盘或 local PV 配合 WaitForFirstConsumer，能把数据留在节点上，但卷也被钉死在这个节点：节点宕机后，新 Pod 在别的节点起不来，得先处理旧卷或走人工迁移。这是本地盘便宜、低延迟换来的代价，所以本地 PV 通常要配合节点亲和性、反亲和性以及副本冗余方案一起设计。

性能上，数据库对 IOPS 和 fsync 延迟敏感，问题通常不在"容器"本身，而在存储路径：overlayfs 写放大、网络盘抖动、挂载参数不匹配都可能让写入变慢。另一个经常被低估的是备份边界：PV 的删除保护和 VolumeSnapshot（1.20 起 GA，但只支持 CSI 驱动）不能替代逻辑备份加异地备份，误删命名空间时 PVC 可能一起消失，而且快照的一致性依赖 CSI 驱动实现，跨区恢复也要提前演练。

更现实的问题是运维能力。单个数据库实例放进 Kubernetes 很容易，主从切换、备份恢复、扩缩容、参数模板则需要成熟的 Operator，或者干脆用托管数据库、云主机自建。只是把二进制装进镜像，出故障时还是要人肉登录节点处理；多云或混合部署还要考虑存储类、网络延迟和 CSI 驱动的差异。

## 排障顺序与小清单

PVC 一直 Pending，先看 Events：StorageClass 不存在、provisioner 没有权限、容量或可用区不满足、WaitForFirstConsumer 下还没有 Pod 引用，都是常见原因。Pod 挂着卷却起不来，优先查 Multi-Attach 与节点亲和性。扩容失败时检查 StorageClass 是否允许扩容、文件系统是否需要在线 resize。还有几个高频问题：删除 StatefulSet 默认不会级联删除 PVC（1.23 引入了 alpha 的 `persistentVolumeClaimRetentionPolicy`，默认策略仍是 Retain），清理环境时要单独删，否则留下孤儿卷；PVC 卡在 Terminating，多半是仍有 Pod 在使用，或 `kubernetes.io/pvc-protection` finalizer 在等待 Pod 先删除。把这些检查项写进上线清单，比出事后再翻文档靠谱。

## 参考文档

- [Kubernetes Documentation — Persistent Volumes](https://kubernetes.io/docs/concepts/storage/persistent-volumes/)
- [Kubernetes Documentation — Storage Classes](https://kubernetes.io/docs/concepts/storage/storage-classes/)
- [Kubernetes Documentation — StatefulSets](https://kubernetes.io/docs/concepts/workloads/controllers/statefulset/)
- [Kubernetes Documentation — Volume Snapshots](https://kubernetes.io/docs/concepts/storage/volume-snapshots/)
- [Kubernetes Blog — Kubernetes 1.23: StatefulSet PVC Auto-Deletion (alpha)](https://kubernetes.io/blog/2021/12/16/kubernetes-1-23-statefulset-pvc-auto-deletion/)
- [Portworx Blog — Learning To Love Stateful Apps In Kubernetes](https://portworx.com/blog/learning-to-love-stateful-apps-in-kubernetes/)
