---
title: "Spark on Kubernetes：提交作业与资源隔离"
date: 2023-07-22 14:49:00
description: "从提交链路剖析 Kubernetes 上 Spark 任务的账号授权、容器模板、资源配额与动态分配，并整理权限、数据重算和镜像方面的常见问题。"
categories:
  - 大数据
tags:
  - Spark
  - Kubernetes
cover: /img/covers/spark-on-kubernetes-submit.svg
---

driver Pod 已经启动，executor 却没有出现，日志可能指向权限、配额或镜像。迁移到 Kubernetes 后，driver 要直接通过 API 创建执行资源，提交成功只代表进入了这条链路。这里使用 Spark 3.4.1 与 Kubernetes 1.27，沿资源创建、调度和任务执行分别检查。

<!-- more -->

## 提交进程与 driver 使用不同身份

cluster 模式的 `spark-submit` 使用提交端身份创建 driver 及相关资源。driver 启动后使用 Pod 中挂载的 ServiceAccount token 申请、观察和删除 executor。提交者能创建 driver，不代表 driver 的账号能管理 executor，两份授权需要分别核对。

driver 保存应用调度状态并协调 executor，executor 运行分区任务。executor 丢失后可以重新申请，丢失的缓存与 Shuffle 可能触发重算；driver 丢失则不是同一种恢复。普通提交方式不会替应用自动恢复 driver 的完整运行状态，需要外部调度重新提交。

`local://` 表示文件已存在容器镜像内，不由提交客户端上传。使用内置 SparkPi 可以排除作业 jar 分发问题；自定义作业应将 jar 与依赖打进相同版本镜像。镜像标签可变会使 driver 与 executor 获得不同内容，发布时应记录不可变的镜像摘要。

提交退出码、driver 状态与业务输出是三个信号。等待提交进程成功不等于结果已经持久化，driver 正常结束也不证明非幂等输出没有重复。批任务的完成验收还需要确认目标分区、提交标识或结果校验。

应用的控制状态主要保存在 driver 中，不能把 Pod 的重建当成应用续跑。重新提交会形成新的执行实例，上一份实例若仍有在途写入，可能与新实例竞争同一目标。任务级重算可以依赖血缘，应用级重提则需要固定输入版本和输出提交协议。

## 命名空间内授权与配额准入

### 最小权限随实际使用范围收紧

只在一个 namespace 内运行，可以使用 Role 约束范围。driver 需要管理 executor Pod，并使用 Service 与 ConfigMap；只有需要动态 PVC 时再加入对应权限。不要为了消除一次 403 就给集群管理员权限，提交者本身还要能创建 driver 与关联资源。

本地复现清单使用固定 namespace、账号和配额。没有现成集群时不能执行这段验证，模型实验也不能替代 API 的授权检查。应用不使用 PVC，权限中不包含存储卷声明。

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: data-batch
---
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
    resources: ["pods", "services", "configmaps"]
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
---
apiVersion: v1
kind: ResourceQuota
metadata:
  name: batch-quota
  namespace: data-batch
spec:
  hard:
    requests.cpu: "4"
    requests.memory: 8Gi
    limits.cpu: "4"
    limits.memory: 8Gi
    pods: "10"
```

配额在 API 准入阶段检查。超过配额时，新 Pod 的创建请求被拒绝，资源甚至没有进入调度队列；Pod 已创建但节点容量或亲和条件不满足，才会停在 Pending。把这两种情况混在一起，会在错误的层面排查调度器。

Service 和 ConfigMap 也可能因为权限失败而阻断启动。账号 token 是否挂载、API 服务是否可达、证书是否有效，都应先于 Spark 任务参数检查。多团队隔离还需要网络与存储约束，namespace 本身不提供完整安全边界。

## 内存、模板与动态分配的实际边界

executor 的内存请求包含 JVM 堆与 memory overhead，另有显式配置的堆外或 Python 内存时还需计入。JVM overhead 通常按比例计算并受最小值约束，不能用堆内存直接乘实例数估算配额。driver、sidecar 和同时运行的其他作业也占总量。

CPU request 用于调度，limit 用于限制使用，Spark 任务并发还受 executor cores 控制。调低 request 不会自动减少任务线程；如果 namespace 配额要求 CPU limit，缺少该字段可能直接被拒绝。示例显式给 driver 和 executor 都设置 limit，避免依赖隐含默认。

Pod 模板提供亲和、容忍度和附加容器等字段，Spark 会覆盖主容器的一部分镜像与资源配置。模板中看到的内存值不能当成最终提交值，要检查生成的 Pod。额外容器的资源也需要计入配额，不能只核对 executor 主容器。

Shuffle 本地卷要使用 `spark-local-dir-` 前缀，并检查挂载与临时存储容量。emptyDir 在 Pod 消失后不保留文件，内存型临时卷还会消耗内存预算。给卷另起名字但未连接到 Spark 本地目录，可能使溢写仍落在默认路径。

动态分配可以通过 shuffle tracking 保留仍有活跃 Shuffle 数据的 executor，解决缩容时过早删除输出的问题。它不提供节点丢失后的持久存储，也不保证闲置资源立刻释放。没有外部 Shuffle 服务时，不能照搬 YARN 的退出与读取假设。

最大 executor 数需要同时满足配额和节点容量。扩容还要等待镜像拉取、JVM 启动与注册，短任务可能在这些阶段就消耗大部分时间。固定实例适合简单验证，动态分配应在任务长度与资源波动可解释后再开启。

请求与限制还影响节点上的竞争。只限制总配额，没有合理的单容器请求，仍可能把大量任务放到少数节点；把所有请求设成最大峰值，又会使集群留下无法调度的碎片。应分别测堆使用、堆外缓冲和磁盘溢写，确定每个执行容器的资源范围。

资源不足时，部分 executor 注册成功也可能让任务继续执行，代价是并发降低与等待加长。应观察实际注册数和任务队列，再判断是否需要终止应用；把每次申请失败都当成整条作业立即失败，会掩盖局部成功状态，也容易留下未清理资源。

## 可执行提交与本地容量模型

### 内置作业先验证真实控制面

预备 Spark 3.4.1 的本地发行包、可访问的 Kubernetes 1.27 集群与 kubectl，镜像使用同版本官方镜像。将清单保存为 `batch.yaml`，提交者需有该 namespace 的管理权限。内置 SparkPi 不读取业务表，结果写到 driver 日志。

```bash
kubectl apply -f batch.yaml
kubectl auth can-i create pods --namespace data-batch \
  --as system:serviceaccount:data-batch:spark
API=$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')
/opt/spark/bin/spark-submit --master "k8s://$API" --deploy-mode cluster \
  --name pi-admission --class org.apache.spark.examples.SparkPi \
  --conf spark.kubernetes.namespace=data-batch \
  --conf spark.kubernetes.authenticate.driver.serviceAccountName=spark \
  --conf spark.kubernetes.container.image=spark:3.4.1-scala2.12-java11-python3-ubuntu \
  --conf spark.kubernetes.driver.pod.name=pi-admission-driver \
  --conf spark.executor.instances=1 --conf spark.executor.cores=1 \
  --conf spark.executor.memory=1g --conf spark.driver.memory=1g \
  --conf spark.kubernetes.executor.limit.cores=1 \
  --conf spark.kubernetes.driver.limit.cores=1 \
  --conf spark.dynamicAllocation.enabled=false \
  local:///opt/spark/examples/jars/spark-examples_2.12-3.4.1.jar 2
kubectl logs --namespace data-batch pi-admission-driver
```

SparkPi 的数值来自随机采样，不应为它编造固定结果。本地未建立 Kubernetes 1.27 集群，这段提交命令未执行。真实集群验收需要看到授权返回 `yes`、executor 已注册和 driver 成功结束；镜像拉取失败还应检查镜像仓库与节点网络。

另用 Python 3 模拟 CPU 与内存配额的逐次准入。模型把每个 executor 设为两核、4096Mi 堆和 409Mi overhead，driver 已占一核和 2432Mi。它只检查显式输入的算术，不模拟 RBAC、LimitRange、调度器或 Spark 的生成代码。

```python
quota = {"cpu_m": 4000, "memory_mi": 8192, "pods": 10}
used = {"cpu_m": 1000, "memory_mi": 2432, "pods": 1}
executor = {"cpu_m": 2000, "memory_mi": 4505, "pods": 1}
initial = used.copy()
accepted = 0
for attempt in range(1, 4):
    proposed = {k: used[k] + executor[k] for k in quota}
    rejected = sorted(k for k in quota if proposed[k] > quota[k])
    if rejected:
        print(f"attempt={attempt} rejected={','.join(rejected)}")
    else:
        used = proposed
        accepted += 1
        print(f"attempt={attempt} admitted=true")
assert accepted == 1
used = {k: used[k] - executor[k] for k in quota}
assert used == initial
print(f"rollback_driver_only={used == initial}")
```

实测输出来自本地 Python 配额模型，仅表示预置 CPU 与内存输入的准入计算。

```text
attempt=1 admitted=true
attempt=2 rejected=cpu_m,memory_mi
attempt=3 rejected=cpu_m,memory_mi
rollback_driver_only=True
```

模型展示局部申请成功后，总配额可能阻止后续资源。真实 API 的并发请求与其他作业还会改变已用总量，所以应读取配额实际使用值，不能只根据配置计算。释放资源也要等待 API 确认，删除命令返回后不应马上假设容量全部可用。

## 故障、重算与回滚顺序

| 现象 | 所属阶段 | 主要检查 | 恢复代价 |
| --- | --- | --- | --- |
| 创建返回 403 | API 准入 | RBAC、配额与账号 | 修正后重新申请 |
| Pod Pending | 调度 | 容量、亲和与卷 | 等待或调整放置 |
| OOMKilled | 容器运行 | 堆、overhead 与临时卷 | executor 重建与任务重算 |
| FetchFailed | Shuffle 读取 | 输出所在 executor 与磁盘 | 重算丢失的阶段 |
| driver 消失 | 应用控制 | 节点、驱逐与外部调度 | 重新提交应用 |

排查先保留 driver 日志、Pod 事件与生成规格，再清理资源。启用持久事件日志后可以分析失败阶段，但事件日志也不能恢复任意外部输出。作业重提应使用稳定提交标识，结果写入采取隔离路径或业务幂等协议。

回滚恢复镜像摘要、提交参数、模板和账号授权，不要只换 jar。删除 driver 前确认在途输出是否已经提交，再按应用标签清理 executor 和关联资源；不要删除整个共享 namespace。队列隔离的目标是限制一份作业能够申请的资源，同时让失败后的重算与输出处理可解释。

## 参考文档

- [Running Spark on Kubernetes — Spark 3.4.1 Documentation](https://archive.apache.org/dist/spark/docs/3.4.1/running-on-kubernetes.html)
- [Job Scheduling: Dynamic Resource Allocation — Spark 3.4.1 Documentation](https://archive.apache.org/dist/spark/docs/3.4.1/job-scheduling.html#dynamic-resource-allocation)
- [Kubernetes Documentation — Resource Quotas](https://kubernetes.io/docs/concepts/policy/resource-quotas/)
- [Kubernetes Documentation — Limit Ranges](https://kubernetes.io/docs/concepts/policy/limit-range/)
- [AWS Containers Blog — Best practices for running Spark on Amazon EKS](https://aws.amazon.com/blogs/containers/best-practices-for-running-spark-on-amazon-eks/)
