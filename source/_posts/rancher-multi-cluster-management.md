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

集群增多后，最常见的操作风险是连错环境、权限过宽和配置只留在界面。Rancher 2.6 可以提供统一入口与项目授权，但下游 Kubernetes 仍有独立控制面、网络和数据。管理入口不可用时能否继续操作，取决于凭据的实际路径；项目看起来隔离，也需要核对原生 RBAC 与配额。

<!-- more -->

## 管理入口与业务数据面分开恢复

### Agent 通道的故障不等于业务故障

下游的 cluster agent 主动连接 Rancher Server，建立管理通道。RKE1 还有节点 agent，RKE2 与 K3s 的节点配置可由主机上的 system agent 执行。导入已有集群、云托管集群和由 Rancher 创建的集群，生命周期能力不同，不能把某种节点操作脚本直接套给全部集群。

管理集群失效时，下游原有工作负载通常继续运行，新的界面操作、授权检查和经管理通道执行的请求会受影响。直接连接下游 API 的凭据可以独立工作，但下载的 kubeconfig 也可能指向 Rancher 代理地址。仅保存一份 kubeconfig，不能证明已经有独立的应急访问路径。

应急凭据需要明确 API 地址、证书链、授权范围和失效时间，并在管理入口不可用时演练。不能把长期管理员令牌放进普通 CI，便利的统一入口不应成为全部发布任务的单点。注册令牌和管理凭据按环境隔离，注销集群后检查遗留 Agent 与授权对象。

```mermaid
flowchart LR
  U[统一管理入口] --> R[Rancher Server]
  A[下游 Agent] --> R
  R --> K[下游 Kubernetes API]
  E[独立应急凭据] --> K
  K --> W[已有工作负载]
  C[业务客户端] --> W
```

Rancher Server 与下游版本需要分别核对兼容矩阵。界面能够显示集群，不代表所有升级与恢复功能均受支持。先在测试环境检查注册、重新连接、证书信任和节点维护，再允许生产接入；下游到管理端的网络故障不应通过开放全部公网入口来处理。

## 项目组织不能代替原生权限

### 权限与配额都要看最终对象

Project 把多个命名空间组织到同一管理范围，角色模板最终影响原生授权。命名空间仍是工作负载权限边界，网络是否跨项目隔离取决于 CNI 与策略。项目名称不同，不代表流量天然被拒绝，也不代表成员不能访问共享的集群级资源。

授权优先绑定身份源中的组，减少逐人维护。组映射、缓存与已有令牌都有生命周期，成员变更后需要核对权限是否真正撤销，不能假设更改身份源名称就立即同步全部访问。自定义角色应分别验证读取、修改、删除和跨命名空间行为。

| 层次 | 适合授予的能力 | 需要额外控制 |
| --- | --- | --- |
| 全局管理 | 身份源与管理设置 | 少量管理员、审计与应急路径 |
| 集群管理 | 节点与公共基础设施 | 兼容矩阵、变更审批 |
| 项目成员 | 本组命名空间内发布 | 原生 RBAC、资源配额 |
| 只读账号 | 查看状态与事件 | 不授予 Secret 内容与删除权限 |

配额约束资源总量，LimitRange 补默认请求与上限，两者作用不同。没有填写资源且没有默认值时，Pod 可能因无法计算配额被拒绝。移动命名空间到另一个项目需要重新核对剩余额度和授权，已经运行的服务正常，不代表后续扩容仍能创建 Pod。

最小权限还要覆盖日志与敏感信息的差别。读取 Pod 状态不必读取 Secret，获取日志可能间接接触业务参数与凭据。普通巡检账号以状态、事件为主，确有需求时再单独授予日志权限，避免把宽泛的只读角色当成完全无敏感访问。

## 用隔离集群验证 RBAC 与配额

实验只验证下游原生 Kubernetes 语义，不启动 Rancher Server，也不声称验证 Agent 注册。前提是 Linux、Docker、kind 0.14.0、kubectl 1.24，节点固定 Kubernetes 1.24.3。创建独立 `rancher-lab`，只在 `rbac-lab` 中操作。

保存 `rbac-lab.yaml`，包含只读账号、资源配额与默认资源。应用不自动挂载 API 令牌，禁止创建实验不需要的外部负载均衡和 PVC。管理员需要模拟服务账号的权限才能执行授权检查，普通成员不应获得任意用户的 impersonate 能力。

```yaml
apiVersion: v1
kind: Namespace
metadata: {name: rbac-lab}
---
apiVersion: v1
kind: ServiceAccount
metadata: {name: viewer, namespace: rbac-lab}
automountServiceAccountToken: false
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: viewer, namespace: rbac-lab}
rules:
  - apiGroups: [""]
    resources: [pods, services, events, resourcequotas]
    verbs: [get, list, watch]
  - apiGroups: [apps]
    resources: [deployments]
    verbs: [get, list, watch]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: viewer, namespace: rbac-lab}
subjects:
  - {kind: ServiceAccount, name: viewer, namespace: rbac-lab}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: viewer}
---
apiVersion: v1
kind: ResourceQuota
metadata: {name: team-budget, namespace: rbac-lab}
spec:
  hard:
    requests.cpu: 500m
    requests.memory: 512Mi
    limits.cpu: "1"
    limits.memory: 1Gi
    services.loadbalancers: "0"
    persistentvolumeclaims: "0"
---
apiVersion: v1
kind: LimitRange
metadata: {name: defaults, namespace: rbac-lab}
spec:
  limits:
    - type: Container
      defaultRequest: {cpu: 100m, memory: 128Mi}
      default: {cpu: 200m, memory: 256Mi}
```

保存超配额测试为 `quota-check.yaml`。六百毫核请求超过命名空间总额，预期在准入阶段拒绝，容器不会开始运行。一次性 Pod 明确使用 Never，不用持续制造负载或耗尽宿主资源来测试配额。

```yaml
apiVersion: v1
kind: Pod
metadata: {name: quota-check, namespace: rbac-lab}
spec:
  restartPolicy: Never
  automountServiceAccountToken: false
  containers:
    - name: check
      image: busybox:1.35.0
      command: [sh, -c, "sleep 300"]
      resources:
        requests: {cpu: 600m, memory: 128Mi}
        limits: {cpu: 600m, memory: 128Mi}
```

## 验证授权撤销与变更回退

### 命令明确绑定目标上下文

创建集群后校验 context，再执行命名空间操作。只读拒绝是预期结果，授权命令在拒绝时会返回非零，因此用条件语句区分预期拒绝与脚本异常。配额测试还要核对具体错误内容，API 不可达不能被算成配额生效。

```bash
set -eu
kind create cluster --name rancher-lab --image kindest/node:v1.24.3
test "$(kubectl config current-context)" = kind-rancher-lab
kubectl apply -f rbac-lab.yaml
VIEWER=system:serviceaccount:rbac-lab:viewer
kubectl -n rbac-lab auth can-i get pods --as="$VIEWER"
if kubectl -n rbac-lab auth can-i delete pods --as="$VIEWER" --quiet; then
  printf 'unexpected delete permission\n'; exit 1
else
  printf 'view_delete=no\n'
fi
if kubectl -n kube-system auth can-i get pods --as="$VIEWER" --quiet; then
  printf 'unexpected cross namespace permission\n'; exit 1
else
  printf 'cross_namespace=no\n'
fi
if kubectl apply -f quota-check.yaml > quota-error.log 2>&1; then
  printf 'unexpected quota admission\n'; exit 1
else
  grep -q 'exceeded quota' quota-error.log
  printf 'quota_rejected=yes\n'
fi
kubectl -n rbac-lab get resourcequota team-budget -o jsonpath='cpu_budget={.status.hard.requests\.cpu}{"\n"}'
kubectl -n rbac-lab delete rolebinding viewer
if kubectl -n rbac-lab auth can-i get pods --as="$VIEWER" --quiet; then
  printf 'unexpected retained permission\n'; exit 1
else
  printf 'binding_revoked=yes\n'
fi
kubectl apply -f rbac-lab.yaml
kubectl -n rbac-lab auth can-i get pods --as="$VIEWER"
kind delete cluster --name rancher-lab
```

本地测试环境预期输出，未运行真实 Kubernetes 或 Rancher 实验。配额状态更新可能稍晚于对象创建，读取前需确认 hard 字段已出现。绑定恢复验证原生授权，不证明 Rancher 身份源、项目角色映射或令牌撤销行为已经验收。

```text
yes
view_delete=no
cross_namespace=no
quota_rejected=yes
cpu_budget=500m
binding_revoked=yes
yes
```

回退项目权限应恢复审核过的角色与绑定，再检查最终原生对象，不能只在界面看到角色名称就结束。撤销令牌与撤销授权是不同动作，旧令牌仍有效时也应受到新的 RBAC 限制。跨集群批量操作使用显式上下文与环境清单，不依赖当前默认 context。

## 应用、监控与两套备份分别管理

### 发布记录要能离开界面恢复

Helm values 与 chart 版本存入版本库，界面临时修改后需要回写或撤销。Fleet 可以分发声明式配置，但并不自动解决跨集群网络、数据同步与应用兼容性。给集群分组时使用受控标签，错误标签可能把一份配置发到不该接收的环境。

每个下游集群安装监控都有独立资源成本。Prometheus 的存储、保留时间与抓取目标要按规模规划，磁盘写满可能先让监控失声。跨集群汇聚应保留集群标识，告警路由与权限同样隔离，避免同名服务的指标被混在一起解释。

Rancher 应用备份保存管理对象与配置，下游 etcd 快照保存另一套控制面状态。二者都不自动包含数据库卷和对象存储数据，恢复清单还需包含证书、密钥获取方式与工作负载备份。RKE1、RKE2 与 K3s 的快照工具不同，不混用恢复命令。

升级先备份并检查兼容矩阵，在测试集群验证恢复，再按支持的顺序执行。回退 Rancher 版本与恢复下游快照也不能互相替代，恢复过程中可能改变对象状态或凭据，需重新检查 Agent 通道、独立 API 路径和关键工作负载条件。

审计记录保存主体、环境、对象、动作与结果，不长期记录 Secret 值或令牌。管理平台适合统一观测与应急操作，发布与恢复仍应有可重复的声明式输入。界面不可用、网络断连和误授权分别演练，才能证明统一入口没有变成唯一恢复入口。

生产权限可能来自多个角色绑定与集群级角色，撤销其中一条不保证最终权限消失。实验只有一份绑定，实际项目需要枚举叠加授权并用真实主体检查结果。角色模板的名称相同也可能对应不同规则，审查保存最终权限内容，不仅保存界面截图。

管理服务部署多个副本并不自动消除存储或网络单点，管理集群的控制面、持久数据和证书同样要跨故障域规划。备份文件还需放到管理集群之外，并通过独立账号验证可读。恢复入口与备份同时依赖故障中的管理服务，会使表面上的高可用失去实际恢复能力。

声明式同步与界面修改可能争夺同一对象，持续回写会让权限和应用参数来回变化。为每类资源确定唯一管理源，紧急变更要记录解除同步的范围与恢复条件。恢复后核对最终对象和审计记录，避免把临时管理员权限或关闭同步的状态长期留在生产环境。

## 参考文档

- [Rancher 2.6 Documentation — Registering Existing Clusters](https://github.com/rancher/docs/blob/master/content/rancher/v2.6/en/cluster-provisioning/registered-clusters/_index.md)
- [Rancher 2.6 Documentation — Projects and Kubernetes Namespaces](https://github.com/rancher/docs/blob/master/content/rancher/v2.6/en/cluster-admin/projects-and-namespaces/_index.md)
- [Rancher 2.6 Documentation — Cluster and Project Roles](https://github.com/rancher/docs/blob/master/content/rancher/v2.6/en/admin-settings/rbac/cluster-project-roles/_index.md)
- [Rancher 2.6 Documentation — Backups and Disaster Recovery](https://github.com/rancher/docs/blob/master/content/rancher/v2.6/en/backups/_index.md)
- [SUSE Blog — SUSE Rancher 2.6 Delivers Interoperability Across Multi-Cloud Environments](https://www.suse.com/blog/intro-rancher-2-6-features/)
