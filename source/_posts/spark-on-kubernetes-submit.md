---
title: "Spark on Kubernetes：提交作业与资源隔离"
date: 2023-07-22 14:49:00
description: "从提交链路剖析 Kubernetes 上 Spark 任务的账号授权、容器模板、资源配额与动态分配，并总结权限、数据重算和镜像方面的实践坑点。"
categories:
  - 大数据
tags:
  - Spark
  - Kubernetes
cover: /img/covers/spark-on-kubernetes-submit.svg
---

把 Spark 批任务从 YARN 迁到 Kubernetes，最先撞上的往往是一串权限错误：driver Pod 已经起来了，日志里却反复刷 `pods is forbidden: User "system:serviceaccount:data-batch:default" cannot create resource "pods"`。作业代码和参数都没动，变化在于调度方式：YARN 里 ApplicationMaster 向 ResourceManager 申请容器，而在 Kubernetes 上，driver 要直接调用 kube-apiserver 创建 executor Pod。

这也决定了排查顺序：先看 RBAC 和镜像，再看调度与配额，最后才轮到 Spark 参数。下面按这条链路把提交过程和资源隔离讲清楚，环境是 Spark 3.4 搭配 Kubernetes 1.27 左右的集群。

<!-- more -->

## 从 spark-submit 到 Driver Pod

`spark-submit` 在 `cluster` 模式下会先根据参数拼出一个 driver Pod 的 spec，里面包含容器镜像、启动命令、挂载的 ServiceAccount token，以及提交的 jar 或 py 文件，然后把这个 Pod 提交给 Kubernetes。driver 启动后，复用挂载的 token 调用 API Server，按 `spark.executor.instances` 创建 executor Pod，并 watch 它们的状态。因此 `spark.kubernetes.authenticate.driver.serviceAccountName` 指定的账号必须拥有在目标 namespace 里管理 Pod 的权限。

```bash
spark-submit \
  --master k8s://https://10.0.0.10:6443 \
  --deploy-mode cluster \
  --name order-agg \
  --class com.example.OrderAggJob \
  --conf spark.kubernetes.container.image=registry.example.com/spark:3.4.0 \
  --conf spark.kubernetes.container.image.pullPolicy=IfNotPresent \
  --conf spark.kubernetes.authenticate.driver.serviceAccountName=spark \
  --conf spark.kubernetes.namespace=data-batch \
  --conf spark.executor.instances=4 \
  --conf spark.executor.cores=2 \
  --conf spark.executor.memory=4g \
  --conf spark.driver.memory=2g \
  local:///opt/spark/jobs/order-agg.jar
```

注意最后的 `local://`：它表示 jar 已经在镜像里的绝对路径，不再由客户端上传。把作业 jar 打进镜像虽然每次发版都要构建，但避免了客户端到集群的文件分发，也少了一个网络依赖。如果 jar 放在对象存储，可以用 `s3a://` 并配合 `spark-defaults.conf` 里的凭据配置。

对应的最小授权可以这样写：

```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: spark
  namespace: data-batch
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: spark-driver
  namespace: data-batch
rules:
  - apiGroups: [""]
    resources: ["pods", "services", "configmaps", "persistentvolumeclaims"]
    verbs: ["create", "get", "list", "watch", "delete", "update", "patch"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: spark-driver
  namespace: data-batch
subjects:
  - kind: ServiceAccount
    name: spark
    namespace: data-batch
roleRef:
  kind: Role
  name: spark-driver
  apiGroup: rbac.authorization.k8s.io
```

这里用 Role 而不是 ClusterRole，是因为批处理作业只应该看到自己的 namespace。除了 executor Pod，Spark 3.x 还会用到 Service 和 ConfigMap：driver 侧需要 headless Service，应用配置和 Pod 模板会被放进带应用名和哈希、以 `driver-conf-map`、`executor-conf-map` 或 `podspec-conf-map` 等后缀命名的 ConfigMap，所以 `services`、`configmaps` 的创建、查询、更新和删除也要给。漏掉 ConfigMap 权限时，提交阶段可能看起来正常，但 executor 起不来或 driver 日志里报 403。

## 用 Pod 模板收紧执行环境

命令行参数适合设置内存、核数和实例数，但节点亲和、容忍度、额外卷、环境变量这些诉求不适合一条条塞进 `spark-submit`，用 Executor Pod 模板更清晰。Spark 会覆盖模板里主容器的镜像、资源规格并追加环境变量，其他字段（nodeSelector、tolerations、volumeMounts）和 sidecar 容器会保留。主容器建议命名为 `spark-kubernetes-executor`，或者用 `spark.kubernetes.executor.podTemplateContainerName` 显式指定；没有指定或名字不匹配时，Spark 默认取模板里的第一个容器。

```yaml
apiVersion: v1
kind: Pod
metadata:
  annotations:
    example.com/log-pipeline: batch
spec:
  nodeSelector:
    workload: batch
  tolerations:
    - key: dedicated
      operator: Equal
      value: spark
      effect: NoSchedule
  imagePullSecrets:
    - name: registry-pull
  containers:
    - name: spark-kubernetes-executor
      env:
        - name: TZ
          value: Asia/Shanghai
      volumeMounts:
        - name: shuffle
          mountPath: /tmp/spark-local
  volumes:
    - name: shuffle
      emptyDir: {}
```

提交时加上 `spark.kubernetes.executor.podTemplateFile`（driver 对应 `spark.kubernetes.driver.podTemplateFile`），并用 `spark.local.dir=/tmp/spark-local` 让 shuffle 和 spill 文件落到独立卷上。如果节点本地盘有限，最好给这个卷或容器设置 `ephemeral-storage` 的 request 和 limit，否则某个大 shuffle 作业把节点磁盘写满后，被驱逐的可能包括同节点上的其他 Pod。

一个常见的误解是以为模板里能改资源规格。实际上 executor 的 CPU、内存请求仍由 `spark.executor.cores` 和 `spark.executor.memory` 决定，内存的 request 和 limit 会被 Spark 设为 `spark.executor.memory + spark.executor.memoryOverhead`（JVM 默认 overhead 因子 0.1，Python 等非 JVM 任务默认 0.4），模板里主容器的 `resources` 会被覆盖。想减少 CPU 请求、允许一定超卖，要同时设置 `spark.kubernetes.executor.request.cores`（例如 `500m`）和 `spark.kubernetes.executor.limit.cores`；只设 request 时，Pod 的 CPU 没有 limit，如果 namespace 配额里写了 `limits.cpu`，API Server 会直接拒绝这个 Pod。另外，模板文件路径是给执行 `spark-submit` 的客户端读取的，集群模式下提交端会把它下载并放进 ConfigMap 挂给 driver，本地调试时别把路径写成只有集群节点才有的地址。

## 资源隔离与动态分配

在 Kubernetes 上做队列隔离，靠的是组合拳：namespace 划分团队或业务线，ResourceQuota 限制总量，LimitRange 给默认规格，PriorityClass 让在线服务优先于批任务。比如限制批处理命名空间最多用 32 核、128Gi 内存和 40 个 Pod。为什么还要限制 Pod 数？因为 Spark 默认一次性申请全部 executor，配额不够时会出现一半 executor 在跑、另一半一直 Pending 的状态，作业看起来启动了，实际卡在 stage 上。

```yaml
apiVersion: v1
kind: ResourceQuota
metadata:
  name: batch-quota
  namespace: data-batch
spec:
  hard:
    requests.cpu: "32"
    requests.memory: 128Gi
    limits.cpu: "64"
    limits.memory: 256Gi
    pods: "40"
```

注意配额里的 request 和 limit 要按 Spark 实际提交的值算：`spark.executor.memory=4g` 加上 10% overhead，每个 executor 实际申请约 4.4Gi 内存；配额也要把 driver Pod 和一次性 Pod 算进去。如果配额里写了 `limits.cpu` 或 `limits.memory`，namespace 里的每个容器都必须显式带对应 limit，或者由 LimitRange 提供默认值，否则 Pod 创建会被拒绝。Spark 会自动给 executor 加内存 limit，但 CPU limit 默认不设，所以要配合 `spark.kubernetes.executor.limit.cores` 或 LimitRange 使用。

动态分配在 K8s 上有一个和 YARN 不同的地方：YARN 有常驻的 NodeManager External Shuffle Service，executor 退出后 shuffle 文件仍可被读取；K8s 模式下没有这个服务，shuffle 数据躺在 executor 的本地卷里。Spark 3.x 通过 shuffle tracking 解决这个问题，driver 会追踪每个 executor 上还有多少活跃的 shuffle 数据，只要数据还被依赖，就不会缩容掉这个 executor。开启方式如下：

```properties
spark.dynamicAllocation.enabled=true
spark.dynamicAllocation.minExecutors=2
spark.dynamicAllocation.maxExecutors=20
spark.dynamicAllocation.shuffleTracking.enabled=true
spark.dynamicAllocation.executorIdleTimeout=60s
```

`spark.dynamicAllocation.shuffleTracking.timeout` 默认不做超时回收（`Long.MAX_VALUE`），如果某些长尾作业长期占用 executor，可以显式设一个上限。`maxExecutors` 要和 ResourceQuota 以及节点容量对得上。理论上动态分配能省钱，但 K8s 拉镜像、起 JVM、注册到 driver 都要时间，缩容再扩容的抖动对小作业反而更慢。短作业（几分钟内结束）直接关掉动态分配，按固定实例数跑；跑几十分钟以上的作业再开，并把 `minExecutors` 留一点余量。

## 踩过的坑与边界

- **executor 一直 Pending**：先 `kubectl describe pod` 看 Events。常见原因依次是配额不足、节点亲和/容忍度不匹配、imagePullSecrets 缺失、PVC 挂载失败，以及配额要求了 `limits.cpu` 但 Pod 没带 CPU limit。Spark driver 日志里通常只有一句等待 executor 超时，详细信息必须去 K8s 事件里找。
- **client 模式下 driver 连不上 API Server**：本地提交方便调试，但要注意本地网络和 kubeconfig、证书，以及 driver 退出后 executor 可能残留。client 模式用的是 `spark.kubernetes.authenticate.serviceAccountName`，不要照搬 cluster 模式的 driver 配置。生产环境用 cluster 模式。
- **shuffle 数据丢导致重算**：如果 executor 被节点驱逐或手动删除，开着动态分配且未开启 shuffle tracking 时，stage 会重新计算甚至失败。日志里出现 `FetchFailedException` 时不要只怀疑网络，也要看那个 executor 是否已经被缩掉。
- **日志与历史**：driver Pod 的日志用 `kubectl logs` 查看，作业结束后 Pod 会停在 Completed 状态直到被清理。建议开启 `spark.eventLog.enabled` 把事件写到持久存储，再部署 History Server，否则事后只能靠监控猜。
- **大镜像的冷启动**：把依赖打进镜像解决了分发问题，但镜像越大，节点首次拉取越慢，自动扩容时延迟明显。基础镜像尽量精简，依赖仓库用内网镜像缓存，节点池可以考虑预拉基础镜像。

Spark on Kubernetes 的资源隔离粒度是 Pod，不是 YARN 的队列，灵活但更依赖提交方自觉。把 ServiceAccount、模板和配额做成标准脚手架，再让作业填参数，比每个团队各自写一套 `spark-submit` 要稳得多。

## 参考文档

- [Running Spark on Kubernetes — Spark 3.4.1 Documentation](https://archive.apache.org/dist/spark/docs/3.4.1/running-on-kubernetes.html)
- [Job Scheduling: Dynamic Resource Allocation — Spark 3.4.1 Documentation](https://archive.apache.org/dist/spark/docs/3.4.1/job-scheduling.html#dynamic-resource-allocation)
- [Kubernetes Documentation — Resource Quotas](https://kubernetes.io/docs/concepts/policy/resource-quotas/)
- [Kubernetes Documentation — Limit Ranges](https://kubernetes.io/docs/concepts/policy/limit-range/)
- [AWS Containers Blog — Best practices for running Spark on Amazon EKS](https://aws.amazon.com/blogs/containers/best-practices-for-running-spark-on-amazon-eks/)
