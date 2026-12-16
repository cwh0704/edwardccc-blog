---
title: "Rancher 多集群管理实践"
date: 2022-09-20 12:32:00
description: "记录用 Rancher 2.6 统一纳管多套 Kubernetes 集群的实践：Agent 注册与故障边界、项目与命名空间权限、应用发布与监控备份，以及多集群运维中避免配置漂移和误操作的几条经验。"
categories:
  - 云原生
tags:
  - Rancher
  - Kubernetes
cover: /img/covers/rancher-multi-cluster-management.svg
---

环境里从一套 Kubernetes 变成三套之后，最明显的浪费不是服务器，而是切集群的时间：本地 kubeconfig 里躺着五个 context，每次改配置前都要 `kubectl config current-context` 核对一遍。有一次手快，以为在测试环境，却把预发环境的 Deployment 删了。那次之后开始用 Rancher 2.6 做统一纳管，目标很朴素：把“人记住自己在哪套集群”变成“入口和权限把环境分开”。

<!-- more -->

## 纳管方式：Rancher Server 与下游集群

Rancher Server 自身跑在管理集群或单机环境里，下游集群通过 Agent 注册。导入已有集群时会部署 `cattle-cluster-agent`，节点上还有 `cattle-node-agent` 负责执行具体任务。Agent 是主动连接 Rancher 的，所以下游集群不需要暴露公网入口，放在 NAT 或防火墙后面也能纳管。

这种架构决定了它的故障边界：Rancher Server 挂掉时，下游集群的业务和直接使用 kubeconfig 的操作不受影响，受影响的只是 UI、Rancher API、应用商店和经由 Rancher 下发的变更。因此不要把它当成业务数据面，也别把 CI/CD 的唯一凭据绑在 Rancher 上。Rancher 2.6 可以纳管和创建多种集群（RKE、RKE2、K3s 以及云托管集群），但版本兼容矩阵要提前核对：Rancher 对下游 Kubernetes 版本有支持上限，升级前先看矩阵，别拿生产环境试兼容性。

## 项目、命名空间与 RBAC

Rancher 在原生 Namespace 上包了一层 Project：一个项目包含多个命名空间，ResourceQuota、LimitRange、NetworkPolicy 可以在项目层统一施加。权限也主要在项目级别授予，常见角色有集群所有者和成员、项目所有者和成员、只读用户等。相比为每个命名空间手写 RoleBinding，这种方式省事不少；代价是多了一层映射，排障时要能看清最终落到原生 RBAC 上的对象。

实践上尽量按外部身份源（LDAP、OIDC）里的组来授权，而不是逐人配置。组改名、成员变动时策略自动跟随；逐人授权在人员流动后很容易留下没人认领的账号。项目级配额我会按环境给，下面只是示例值：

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

配额的坑有两个：命名空间里如果不设 requests，Pod 可能因为无法匹配 quota 被直接拒绝，最好配合 LimitRange 给默认值；命名空间在两个项目之间移动时，原项目的配额不会自动带走，要检查目标项目配额是否足够。

日常切环境用 Rancher CLI 比较顺手，Token 放在环境变量里，不要写进脚本仓库：

```bash
# 按提示登录并选择 context
rancher login https://rancher.example.com --token "$RANCHER_TOKEN"

# 查看并切换下游集群
rancher context list
rancher context switch prod-a

# 通过 Rancher 的凭据执行 kubectl
rancher kubectl -n team-a-prod get deploy
```

## 应用商店、监控与备份

Rancher 2.6 的应用商店基于 Helm 3，可以按集群或项目安装 chart，并保留 revision 方便回滚。实际用下来，真正需要的不是“能点安装”，而是“谁在什么时候改了什么”：values 应该放在 Git 里，UI 上改过之后要回写仓库，否则下次同步就会产生漂移。Rancher 2.6 里也带了 Fleet 做 GitOps，把集群和 bundle 声明在仓库中；团队规模不大时，先把 Helm values 和发布记录管好，比一上来铺整套 GitOps 更现实。

监控通常启用内置的 rancher-monitoring（基于 Prometheus Operator）和 rancher-logging，告警接 Alertmanager。要注意两点：Prometheus 的 PVC 大小和保留天数要按规模估算，磁盘写满后监控会先失声；每个下游集群一套 Prometheus 就意味着 N 份存储和配置，如果只需要全局视图，可以考虑只在一处做长期存储并通过 remote write 汇聚，减少重复成本。

备份分两层：Rancher Server 自身的管理数据，以及每个下游集群的 etcd 快照。RKE 集群可以把 etcd 快照定时推到对象存储：

```bash
# 示例：RKE 集群保存一次 etcd 快照（生产应放定时任务并推送到外部存储）
rke etcd snapshot-save --name daily-$(date +%Y%m%d) --config cluster.yml
```

恢复演练必须在非生产集群完整做过一遍，否则真正需要时才发现快照路径、证书参数或 S3 凭据不对。升级顺序同样重要：先备份，再核对兼容矩阵，通常是先升 Rancher 再升下游集群（以当时官方矩阵为准），不要反过来赌兼容性。

## 多集群运维的边界

Rancher 解决的是“看得见、管得住”，它不解决跨集群网络互通、流量治理和配置一致性，这些仍然需要独立的方案。另一个常见误区是只在 UI 上操作却不留痕迹。我的做法是：集群创建和关键配置尽量声明式或至少脚本化，日常变更走 kubectl 与 CI，Rancher 主要作为观测、审计和应急入口；同时给值班人员一个只读账号，降低手滑删错环境的概率。
