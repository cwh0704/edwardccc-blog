---
title: "Kubernetes 入门：Pod、Deployment 与 Service"
date: 2020-02-21 21:44:00
description: "用一个 Web 服务示例串起 Pod、Deployment 和 Service，解释标签选择器、滚动更新、探针、资源限制与 QoS，并整理服务连不上、OOMKilled、探针误杀等排查思路。"
categories:
  - 云原生
tags:
  - Kubernetes
  - 容器
cover: /img/covers/kubernetes-pod-deployment-service.svg
---

Pod 显示 Running，只能证明容器已经启动。服务是否进入流量池、更新是否维持可用副本、进程退出后由谁恢复，是不同的问题。用三个 nginx 副本把 Pod、Deployment 和 Service 串起来，再主动制造一次就绪失败，能同时观察控制器收敛与人工回滚的边界。

<!-- more -->

## Pod 的生命周期由谁延续

### 重启容器与重建 Pod 不同

Pod 内的容器共享网络命名空间与声明的卷，同一 Pod 内可通过回环地址通信。容器崩溃后，kubelet 可以在原 Pod 内重启它；节点失联或 Pod 被删除时，需要上层控制器重新创建 Pod，新对象的标识和地址都可能变化。应用不能把 Pod 地址当成稳定入口。

Deployment 管理 ReplicaSet，ReplicaSet 维持期望副本数。只有 Pod 模板变化才形成新的发布修订，单独调整副本数不等于发布新版本。选择器在创建后不可修改，改标签体系需要新的 Deployment，并逐步切换 Service，强行修改会被 API 拒绝。

独立的一次性验证 Pod 使用 `restartPolicy: Never`，退出即可收集结果；Deployment 的 Pod 模板只支持 `Always`。把长期服务与一次性探测放进同一种重启逻辑，会让成功退出的检查程序被反复拉起，也会使排错日志混入无意义的重试。

| 对象 | 维护目标 | 不负责的事情 |
| --- | --- | --- |
| Pod | 一组共享网络和卷的容器 | 节点故障后的副本重建 |
| Deployment | 模板版本与副本数 | 自动回滚失败发布 |
| Service | 稳定地址与后端选择 | 判断完整业务是否健康 |
| 探针 | 本实例的就绪或存活 | 修复下游数据库故障 |

## 三副本服务的完整配置

实验前提是 Kubernetes 1.17、同版本 kubectl、已运行的 CNI 与集群 DNS，节点有拉取镜像的能力。不使用额外控制器或监控组件。操作只在 `pod-lab` 命名空间进行，保存配置为 `pod-lab.yaml`，三个副本加一个更新副本需要预留相应调度容量。

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: pod-lab
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: demo-web
  namespace: pod-lab
spec:
  replicas: 3
  revisionHistoryLimit: 3
  minReadySeconds: 5
  progressDeadlineSeconds: 120
  selector:
    matchLabels: {app: demo-web}
  strategy:
    type: RollingUpdate
    rollingUpdate: {maxSurge: 1, maxUnavailable: 0}
  template:
    metadata:
      labels: {app: demo-web}
    spec:
      restartPolicy: Always
      automountServiceAccountToken: false
      terminationGracePeriodSeconds: 30
      containers:
        - name: web
          image: nginx:1.16.1-alpine
          ports:
            - {name: http, containerPort: 80}
          readinessProbe:
            httpGet: {path: /, port: http}
            periodSeconds: 5
            timeoutSeconds: 1
            failureThreshold: 3
          livenessProbe:
            tcpSocket: {port: http}
            initialDelaySeconds: 10
            periodSeconds: 10
          lifecycle:
            preStop:
              exec: {command: ["sh", "-c", "sleep 5"]}
          resources:
            requests: {cpu: 100m, memory: 64Mi}
            limits: {cpu: 500m, memory: 128Mi}
---
apiVersion: v1
kind: Service
metadata:
  name: demo-web
  namespace: pod-lab
spec:
  selector: {app: demo-web}
  ports:
    - {name: http, port: 80, targetPort: http}
```

关闭令牌自动挂载，避免纯 Web 容器拿到不需要的 API 凭据。示例 nginx 仍使用镜像默认用户，不能据此推断满足非 root 运行要求；要收紧权限，还需配套修改监听端口、缓存目录和文件所有者，直接追加只读文件系统可能让启动失败。

### 更新容量需要同时计算

`maxSurge: 1` 允许多出一个 Pod，`maxUnavailable: 0` 要求保持原有可用副本。就绪后还需持续满足五秒稳定窗口才计入可用副本。节点余量不足时，新 Pod 会 Pending，发布停住但旧副本仍可服务；不能只看资源使用率，还要看调度所依据的请求值。

终止宽限期包含 preStop 执行时间，五秒等待只是为端点传播争取窗口，不保证所有连接已经排空。长请求可能仍在旧 Pod 上执行，应用应处理终止信号并停止接收新工作。硬性要求不中断时，还需结合代理超时、连接排空和应用最大处理时间测试。

## Service 后端为何会消失

Service 的选择器只匹配同一命名空间中的 Pod，端口名必须对应容器声明的端口。Kubernetes 1.17 的基础检查使用 Endpoints，区分就绪地址与未就绪地址；此处不把后续版本的端点机制作为实验依赖。选择器为空、标签不同或探针失败，都可能导致无可用后端。

ClusterIP 提供虚拟入口，真正监听端口的仍是后端进程。容器端口声明不会让程序开始监听，服务若只绑定回环地址，其他 Pod 无法访问它。DNS 正常与 TCP 连通也要分开检查，短名称解析成功只能证明名字指向正确的 Service，无法证明后端就绪。

服务无后端时先检查对象与标签，再读 Pod Events 和容器日志。镜像无法拉取、启动命令错误和探针路径错误会有不同事件，不宜直接删除 Pod 重试。控制器重建相同模板只会重复同一故障，修复期望配置才能让系统收敛。

## 探针与资源限制的失败边界

readiness 失败会把实例移出流量池，不触发容器重启；liveness 连续失败会按重启策略重启容器。实验用 HTTP 检查首页是否可服务，TCP 检查监听端口是否存在，两者都没有检查外部数据库。真实应用的存活接口应只反映进程自身是否失去工作能力。

探针默认超时一秒、周期十秒、连续失败阈值三次，慢启动要调整等待时间与失败预算。下游异常若同时进入所有实例的 liveness，会形成集中重启，进一步放大连接压力。依赖异常可以通过就绪控制或降级处理，不应把重启当成恢复下游的手段。

请求值参与调度，CPU 上限可能产生限流，内存上限可能导致强杀。只配置上限且没有其他默认机制时，对应请求值通常补成同一数值。QoS 由所有容器的配置共同决定，不能只检查主容器；本例请求与上限不相等，属于 Burstable。

节点内存压力下的驱逐还会比较用量是否超过请求、优先级与相对超用程度，QoS 不能当成绝对驱逐顺序。Java 服务需把堆、线程栈、直接内存和元空间一起算进限制。退出码一百三十七还要结合 `OOMKilled` 判断，人工强杀也可能得到相同退出码。

## 验证一次失败发布与回滚

### 旧副本可用不等于新修订成功

命令先确认正常发布，再把新模板的就绪路径改成不存在的页面。该路径返回四百零四，新 Pod 无法就绪，旧副本应保留。检查程序使用可用的 BusyBox 镜像并显式只执行一次，避免探测成功后仍在后台循环。

```bash
set -eu
kubectl apply -f pod-lab.yaml
kubectl -n pod-lab rollout status deployment/demo-web --timeout=120s
kubectl -n pod-lab get deployment demo-web -o jsonpath='ready={.status.readyReplicas}{"\n"}{range .status.conditions[*]}{.type}={.status}{"\n"}{end}'
kubectl -n pod-lab get endpoints demo-web
kubectl -n pod-lab run once --image=busybox:1.31.1 --restart=Never \
  --attach=true --rm --command -- sh -c \
  'wget -q -O /dev/null http://demo-web && printf "service_http=ok\n"'
kubectl -n pod-lab patch deployment demo-web --type=json -p \
  '[{"op":"replace","path":"/spec/template/spec/containers/0/readinessProbe/httpGet/path","value":"/not-ready"}]'
if kubectl -n pod-lab rollout status deployment/demo-web --timeout=150s; then
  printf 'unexpected rollout success\n'; exit 1
else
  printf 'rollout_blocked=yes\n'
fi
kubectl -n pod-lab get deployment demo-web -o jsonpath='{range .status.conditions[*]}{.type}={.status}:{.reason}{"\n"}{end}'
kubectl -n pod-lab rollout undo deployment/demo-web
kubectl -n pod-lab rollout status deployment/demo-web --timeout=120s
kubectl -n pod-lab get deployment demo-web -o jsonpath='rollback_ready={.status.readyReplicas}{"\n"}'
kubectl delete namespace pod-lab
```

本地测试环境预期输出，未执行真实集群实验。端点地址和 Pod 名称由集群生成，不写成固定值；可用状态与发布进展分别检查。回滚后还应检查最近修订的探针路径确实恢复，再清理实验命名空间。

```text
ready=3
Available=True
Progressing=True
service_http=ok
rollout_blocked=yes
Available=True:MinimumReplicasAvailable
Progressing=False:ProgressDeadlineExceeded
rollback_ready=3
```

进度截止时间只标记失败，不自动回滚。回滚恢复的是 Pod 模板，不包含外部数据库迁移、挂载数据和独立 Service 变更。发布流程应保存这些对象的旧版本，并分别验证恢复结果。若基础容量已不足，旧副本也可能不满足可用条件，不能把实验预期机械套用到故障集群。

### 就绪数量与发布修订一起读

就绪副本可能同时来自新旧副本集，可用副本还要求满足稳定窗口，已更新副本则描述新模板覆盖情况。只有就绪列达到三个，仍不能证明新修订成功。应结合进展条件、观察版本与副本集分布判断，避免旧模板持续服务时误报发布已完成。

滚动策略只控制发布过程，不能约束节点故障造成的副本损失。三个副本若落在同一故障域，节点失效可能一起消失，零不可用参数也无法保护它们。容量规划需要考虑发布额外副本与故障后的重建空间，正常运行时资源刚好够用，故障时可能没有位置补齐副本。

容器重启次数增加而 Pod 标识不变，通常是原 Pod 内进程恢复；新建 Pod 标识变化则需要检查控制器和节点事件。两类恢复的日志保留方式不同，上一实例日志只能在仍有相应记录时取得。反复删 Pod 会丢掉部分诊断线索，也不会改变同一错误的启动模板。

发布历史只保存相关模板修订，独立修改的服务选择器、配置对象与挂载数据不在同一次回滚里。历史副本集被清理后，也不能依赖任意旧修订恢复。应在版本库保留完整部署输入，回退模板后重新检查端口、标签、探针和数据兼容性，确认流量真正恢复。

## 参考文档

- [Kubernetes 文档 — Pod Lifecycle](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/)
- [Kubernetes 文档 — Deployments](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/)
- [Kubernetes 文档 — Service](https://kubernetes.io/docs/concepts/services-networking/service/)
- [Kubernetes 文档 — Configure Liveness, Readiness and Startup Probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/)
- [Kubernetes 文档 — Resource Management for Pods and Containers](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/)
- [Red Hat Blog — Kubernetes: A Pod's Life](https://www.redhat.com/en/blog/kubernetes-pods-life)
