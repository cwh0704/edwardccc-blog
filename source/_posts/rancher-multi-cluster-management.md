---
title: "Rancher 多集群管理实践"
date: 2022-09-20 12:32:00
description: "介绍用 Rancher 2.6 统一纳管多套 Kubernetes 集群的做法：Agent 注册与故障边界、项目与命名空间权限、应用发布与监控备份，以及多集群运维中避免配置漂移和误操作的几条经验。"
categories:
  - 云原生
tags:
  - Rancher
  - Kubernetes
cover: /img/covers/rancher-multi-cluster-management.svg
---

环境从一套 Kubernetes 变成几套（开发、测试、预发、生产，或者边缘节点）之后，麻烦往往先出在 kubeconfig 里躺着的一堆 context：每次改配置前都要确认当前连接的是哪套集群，稍不注意就会在错误的集群执行删除命令，服务器数量反倒不是主要问题。Rancher 这类多集群管理平台处理的是统一入口、权限隔离和集群生命周期，它不替代 kubectl 和 CI/CD，但能把"人记住自己在哪套集群"变成"入口和权限把环境分开"。

<!-- more -->

## 纳管方式：Rancher Server 与下游集群

Rancher Server 自身跑在管理集群或单机环境里，下游集群通过 Agent 注册。不同类型下游集群的 Agent 形态有明显差别：所有下游集群都会部署 `cattle-cluster-agent`（Deployment），主动向 Rancher Server 的 cluster controller 建立隧道；其中 RKE1 集群还会在各节点以 DaemonSet 运行 `cattle-node-agent`，负责升级、快照恢复等节点操作，并在 cluster agent 不可用时充当回退通道；RKE2 和 K3s 集群不再使用 `cattle-node-agent`，改为在宿主机上运行主机级的 `rancher-system-agent` 服务来执行节点配置与升级；导入的已有集群和云托管集群通常只运行 `cattle-cluster-agent`。这些 Agent 都是主动连接 Rancher 的，下游集群因此不需要暴露公网入口，放在 NAT 或防火墙后面也能纳管。

这种架构决定了它的故障边界：Rancher Server 挂掉时，下游集群的业务和直接使用 kubeconfig 的操作不受影响，受影响的只是 UI、Rancher API、应用商店和经由 Rancher 下发的变更。因此不要把它当成业务数据面，也别把 CI/CD 的唯一凭据绑在 Rancher 上。Rancher 2.6 可以纳管和创建多种集群（RKE、RKE2、K3s 以及云托管集群），但版本兼容矩阵要提前核对：Rancher 对下游 Kubernetes 版本有支持上限，升级前先看矩阵，别拿生产环境试兼容性。Rancher Server 自身的管理数据也要备份，2.6 提供的 `rancher-backup` operator 用 Backup/Restore/ResourceSet 这些 CRD 打包恢复 Rancher 应用数据，和下游集群的 etcd 快照是两套独立机制。

## 项目、命名空间与 RBAC

Rancher 在原生 Namespace 上包了一层 Project：一个项目包含多个命名空间，ResourceQuota、LimitRange、NetworkPolicy 可以在项目层统一施加，权限也主要在项目级别授予，常见角色有集群所有者和成员、项目所有者和成员、只读用户等。相比为每个命名空间手写 RoleBinding，这种方式省事不少；代价是多了一层映射，排障时要能看清最终落到原生 RBAC 上的对象，比如用 `kubectl describe rolebinding` 或 Rancher 的角色模板确认权限来源。

实践上尽量按外部身份源（LDAP、OIDC）里的组来授权，少逐人配置。组改名、成员变动时策略自动跟随；逐人授权在人员流动后很容易留下没人认领的账号。项目级配额可以按环境给，示例值取自原生 ResourceQuota：

```yaml
apiVersion: v1
kind: ResourceQuota
metadata:
  name: team-a-quota
  namespace: team-a-prod
spec:
  hard:
    requests.cpu: "20"
    requests.memory: 40Gi
    limits.cpu: "40"
    limits.memory: 80Gi
    persistentvolumeclaims: "30"
    services.loadbalancers: "2"
```

配额的坑有两个：命名空间里如果不设 requests/limits，Pod 可能因为无法匹配 quota 被直接拒绝，最好配合 LimitRange 给默认值；命名空间在两个项目之间移动时，会按新项目的配额重新计算，目标项目剩余额度不足时后续 Pod 会被拒绝，移动前要确认额度。Rancher 项目配额在 UI 里配置后最终也会体现到各命名空间的 ResourceQuota 上，排障时看原生对象即可。

日常切环境用 Rancher CLI 比较顺手，Token 放在环境变量里，不要写进脚本仓库：

```bash
# 按提示登录并选择 context
rancher login https://rancher.example.com --token "$RANCHER_TOKEN"

# 查看集群、项目与当前上下文，再切换到目标项目
rancher clusters ls
rancher projects ls
rancher context current
rancher context switch prod-a

# 通过 Rancher 的凭据执行 kubectl
rancher kubectl -n team-a-prod get deploy
```

## 应用商店、监控与备份

Rancher 2.6 的应用商店基于 Helm 3，可以按集群或项目安装 chart，并保留 revision 方便回滚。实际用下来，比安装按钮更有用的是能追溯"谁在什么时候改了什么"：values 应该放在 Git 里，UI 上改过之后要回写仓库，否则下次同步就会产生漂移。Rancher 2.6 里也带了 Fleet 做 GitOps（界面里的 Continuous Delivery），把集群和 bundle 声明在仓库中；团队规模不大时，先把 Helm values 和发布记录管好，比一上来铺整套 GitOps 更现实。

监控通常启用内置的 rancher-monitoring（基于 Prometheus Operator）和 rancher-logging，告警接 Alertmanager。要注意两点：Prometheus 的 PVC 大小和保留天数要按规模估算，磁盘写满后监控会先失声；每个下游集群一套 Prometheus 就意味着 N 份存储和配置，如果只需要全局视图，可以考虑只在一处做长期存储并通过 remote write 汇聚，减少重复成本。

备份分两层：Rancher Server 自身的管理数据用 `rancher-backup` 导出，每个下游集群则要靠 etcd 快照。RKE 集群可以配置 Rancher 的定时快照，也可以用 RKE CLI 手动保存一次 etcd 快照：

```bash
# 示例：RKE 集群保存一次 etcd 快照（生产应放定时任务并推送到外部存储）
rke etcd snapshot-save --name daily-$(date +%Y%m%d) --config cluster.yml
```

`rke etcd snapshot-save` 支持 S3 相关参数直接上传对象存储；RKE2 和 K3s 的工具链不同，分别用 `rke2 etcd-snapshot` 和 K3s 的快照配置，不要在多种集群类型间混用脚本。恢复演练必须在非生产集群完整做过一遍，否则真正需要时才发现快照路径、证书参数或 S3 凭据不对。升级顺序同样重要：先备份，再核对兼容矩阵，通常是先升 Rancher 再升下游集群（以当时官方矩阵为准），不要反过来赌兼容性。

## Rancher 不负责的部分

Rancher 解决的是"看得见、管得住"，它不解决跨集群网络互通、流量治理和配置一致性，这些仍然需要独立的方案，比如集群网格、服务发现或独立的 GitOps 流水线。另一个常见误区是只在 UI 上操作却不留痕迹。更稳妥的做法是：集群创建和关键配置尽量声明式或至少脚本化，日常变更走 kubectl 与 CI，Rancher 主要作为观测、审计和应急入口；同时给值班人员一个只读账号，降低手滑删错环境的概率。Rancher 的审计日志和事件记录也要纳入日常巡检，出了误操作才查得到是谁在什么时候改了什么。

## 参考文档

- [Rancher 2.6 Documentation — Registering Existing Clusters](https://docs.rancher.com/rancher/v2.6/en/cluster-provisioning/registered-clusters/)
- [Rancher 2.6 Documentation — Projects and Kubernetes Namespaces](https://docs.rancher.com/rancher/v2.6/en/cluster-admin/projects-and-namespaces/)
- [Rancher 2.6 Documentation — Cluster and Project Roles](https://docs.rancher.com/rancher/v2.6/en/admin-settings/rbac/cluster-project-roles/)
- [Rancher 2.6 Documentation — Backups and Disaster Recovery](https://docs.rancher.com/rancher/v2.6/en/backups/)
- [SUSE Blog — SUSE Rancher 2.6 Delivers Interoperability Across Multi-Cloud Environments](https://www.suse.com/blog/intro-rancher-2-6-features/)
