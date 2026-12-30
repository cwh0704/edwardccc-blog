---
title: "Kubernetes 生产实践：探针、资源限制与 HPA"
date: 2021-06-08 12:38:00
description: "Pod 反复重启时，事件里既有 OOMKilled 也有 Liveness 探针失败。梳理三类探针的职责、requests 与 limits 对 QoS 和 JVM 内存的影响，以及 HPA 生效前提与扩缩容抖动。"
categories:
  - 云原生
tags:
  - Kubernetes
  - 生产实践
cover: /img/covers/kubernetes-probes-limits-hpa.svg
---

服务部署到 K8s 集群后 Pod 反复重启，`kubectl describe pod` 的事件里既有 `OOMKilled`，也有 `Liveness probe failed`。这类故障往往是两个问题叠加：JVM 堆没有按容器内存限制配置，进程被 cgroup OOM kill；同时 liveness 探针在启动或 Full GC 阶段超时，把还没准备好的实例提前重启。K8s 的探针和资源参数看起来简单，默认值却各有陷阱。

<!-- more -->

## 探针分层与优雅停机全链路

### 三类探针的职责边界与超时陷阱

流量就绪与进程存活应由不同的健康检查表达，避免依赖故障触发所有实例重启。`readinessProbe` 负责告诉 kube-proxy 和 Ingress 当前 Pod 能否接收新请求，失败后只从 Endpoints 摘除 IP，不会杀进程，适合校验依赖连接与缓存预热。

`livenessProbe` 决定 kubelet 何时重启容器，应当只反映进程自身是否死锁或核心线程耗尽，绝不能去探测数据库或下游 RPC，否则下游一次短暂抖动就会让所有副本同时被杀并陷入重启风暴。

启动耗时几十秒的 Java 服务，从 K8s 1.20 起应当直接启用已经稳定的 `startupProbe`。启动阶段由它独立探测，期间 liveness 和 readiness 均处于暂停状态，一旦首次成功便交由后两者接管，既避免了给 liveness 设过长的 `initialDelaySeconds`，又不会在启动期误杀进程。

探针的几个默认值在压测或 GC 期间极易踩空：`periodSeconds` 默认 10 秒，`timeoutSeconds` 只有 1 秒，`failureThreshold` 默认 3。只要发生一次超过 1 秒的 Full GC 或节点 CPU 抢占，默认 1 秒超时就会把健康实例记为失败，生产环境通常需要把 `timeoutSeconds` 放宽到 2 至 3 秒，并把 `/healthz`（存活）和 `/readyz`（就绪）拆成独立端点。

### 优雅停机时序与完整部署配置

滚动更新或缩容时经常出现短暂 502/504，根源在于删除 Pod 时，控制面摘除流量与 kubelet 停止容器是并行触发的，两者之间没有强同步屏障：

```mermaid
sequenceDiagram
accTitle: Pod 终止时控制面收敛与应用排空并行执行
  participant API as 删除或滚动更新
  participant Control as 控制面与流量组件
  participant Kubelet as kubelet
  participant App as 应用进程
  API->>Control: t=0，Pod 进入 Terminating
  API->>Kubelet: 开始终止宽限期
  par 控制面异步收敛
    Control->>Control: 移除 Endpoint，刷新转发与 upstream
  and 节点执行 preStop
    Kubelet->>App: preStop sleep 15s
    Note over App: 继续处理收敛期间的旧流量
    Kubelet->>App: t=15s，发送 SIGTERM
    App->>App: 拒绝新请求，等待在途请求完成
    Note over App: 排空预算 25s，目标在 t=40s 前退出
  end
  Note over Kubelet,App: t=45s 若仍未退出，宽限期结束发送 SIGKILL
```

如果没有 `preStop` 延迟，kubelet 在 `t=0s` 就会发 `SIGTERM`，应用立刻关闭监听端口，而此时其他节点的 iptables 规则或 Ingress 代理还没同步完，后续 1 到 5 秒内的新请求仍会被转发过来并直接撞上连接拒绝。

把探针分层、JVM 容器内存限制、优雅停机时间预算整合进同一份 Deployment 清单，注意时间预算必须满足 `preStop 休眠时间 + 应用优雅停机超时 < terminationGracePeriodSeconds`：

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: order-api
spec:
  replicas: 3
  selector:
    matchLabels: {app: order-api}
  template:
    metadata:
      labels: {app: order-api}
    spec:
      terminationGracePeriodSeconds: 45
      containers:
        - name: order-api
          image: registry.example.com/order-api:1.0.3
          ports:
            - containerPort: 8080
          env:
            - name: JAVA_TOOL_OPTIONS
              value: "-XX:MaxRAMPercentage=70.0 -XX:InitialRAMPercentage=40.0 -XX:MaxMetaspaceSize=128m"
            - name: SERVER_SHUTDOWN
              value: "graceful"
            - name: SPRING_LIFECYCLE_TIMEOUT_PER_SHUTDOWN_PHASE
              value: "25s"
          lifecycle:
            preStop:
              exec:
                command: ["/bin/sh", "-c", "sleep 15"]
          resources:
            requests: {cpu: "500m", memory: "768Mi"}
            limits:   {cpu: "1",    memory: "1Gi"}
          startupProbe:
            httpGet: {path: /healthz, port: 8080}
            periodSeconds: 5
            failureThreshold: 24          # 最长等待 5 × 24 = 120 秒
          readinessProbe:
            httpGet: {path: /readyz, port: 8080}
            periodSeconds: 5
            timeoutSeconds: 2
            failureThreshold: 2
          livenessProbe:
            httpGet: {path: /healthz, port: 8080}
            periodSeconds: 10
            timeoutSeconds: 2
            failureThreshold: 3
```

这里 Spring Boot 2.3 以上版本支持的 `server.shutdown=graceful` 会在收到 `SIGTERM` 后停止接收新请求，并在 `25s` 窗口内等待已进入的请求处理完毕。另外还要留意容器镜像的 `ENTRYPOINT`：务必用 exec 数组形式启动 `java`，不要经过一层没有信号转发能力的 shell，否则 `SIGTERM` 传不到 JVM 进程，容器只能硬等到 45 秒被 `SIGKILL` 强杀。

## 资源配额、QoS 与 JVM 内存边界

### CFS 限流、OOMKilled 与 QoS 分级

`requests` 决定调度器能把 Pod 放到哪台节点，也是 CPU CFS 份额权重和 HPA 计算利用率的基准；`limits` 则是内核 cgroup 施加的运行天花板。CPU 超限时内核按 CFS 周期（默认 100ms）节流，进程不会被杀但会出现明显长尾延迟，监控上表现为 `container_cpu_cfs_throttled_periods_total` 攀升。

内存超限则没有缓冲余地，内核直接触发 OOM killer，容器退出码为 137，事件里记作 `OOMKilled`。

kubelet 按 Pod 中所有容器的 `requests` 与 `limits` 关系自动划分三个 QoS 等级，并在节点内存吃紧时决定驱逐顺序：

| QoS 等级 | 判定条件 | 驱逐与 OOM 优先级 | 典型适用负载 |
| --- | --- | --- | --- |
| Guaranteed | 所有容器 CPU 与内存均设置且 `requests == limits` | 最后被驱逐，OOM 分数最低 | 核心交易接口、有状态中间件 |
| Burstable | 至少一个容器设置了 `requests` 或 `limits`，但不满足 Guaranteed | 中等，超出 requests 越多越先被驱逐 | 常规微服务、允许突发借用算力的应用 |
| BestEffort | 所有容器均未设置任何 `requests` 与 `limits` | 最先被驱逐，OOM 分数最高 | 可随时重跑的离线批处理任务 |

Java 应用要格外核对容器感知参数。JDK 10 引入并向后移植到 JDK 8u191 的 `-XX:+UseContainerSupport` 默认开启，让 JVM 按 cgroup 限额换算堆大小，但默认的 `MaxRAMPercentage` 只有 25%。

如果容器内存 limit 为 1Gi 又未配置堆占比，最大堆只有约 256Mi；反之若沿用旧的 `-Xmx1g`，堆加上元空间、线程栈、Netty 堆外直接内存与 CodeCache 很快就会顶破 1Gi 触发 OOMKilled。

稳妥做法是把 `MaxRAMPercentage` 控制在 65% 到 70% 左右，给元空间、线程栈、Netty 直接内存和 GC 结构留足三成缓冲；如果显式传了 `-Xmx`，它会直接覆盖百分比配置。

镜像上线前，可以在容器里跑一次 `java -XX:+PrintFlagsFinal -version | grep -E 'MaxRAMPercentage|MaxHeapSize|UseContainerSupport'` 核验实际生效值。日常观测容器内存水位应当看 `container_memory_working_set_bytes`，这是 kubelet 判定驱逐的真实口径，比普通 RSS 更准确。

至于 CPU limits 是否必须设置，线上存在明显取舍：对尾延迟敏感的核心 API，设定过严的 CPU limits 往往在突发并发下触发频繁 CFS 节流，哪怕宿主机还有大量空闲核也会拉高 P99 延迟。部分集群选择只设准确的 CPU requests 并通过节点隔离或配额控总量，内存则无论如何必须设死 `requests` 与 `limits`，绝不放开内存上限。

### 命名空间级 LimitRange 与 ResourceQuota

在多团队共享集群里，靠自觉给每个 Deployment 填齐资源参数很难持久。命名空间层面通常把 `ResourceQuota` 与 `LimitRange` 配套下发，前者卡死命名空间总预算，后者给未显式声明资源的容器自动注入默认值：

```yaml
apiVersion: v1
kind: ResourceQuota
metadata:
  name: team-order-quota
  namespace: order-prod
spec:
  hard:
    pods: "40"
    requests.cpu: "20"
    limits.cpu: "40"
    requests.memory: "32Gi"
    limits.memory: "64Gi"
---
apiVersion: v1
kind: LimitRange
metadata:
  name: default-container-limits
  namespace: order-prod
spec:
  limits:
    - type: Container
      default:
        cpu: "1"
        memory: "1Gi"
      defaultRequest:
        cpu: "250m"
        memory: "512Mi"
      max:
        cpu: "4"
        memory: "8Gi"
```

这里有一个很容易踩空的联动规则：一旦命名空间创建了包含 `requests.cpu`、`limits.memory` 等计算资源限制的 `ResourceQuota`，API Server 的准入控制器就会强制要求该命名空间内所有新建 Pod 必须携带对应的 `requests` 或 `limits`。

缺少配套的 `LimitRange` 默认值时，漏写配额所要求资源字段的 Pod 会在创建阶段被拒绝，ReplicaSet 事件可出现 `failed quota: must specify limits.cpu, limits.memory`。配置 `LimitRange` 后还需核对实际生成的资源值，确认所需字段齐全，并避免缺少 CPU requests 导致 HPA 无法计算利用率。

## HPA 自定义指标、防抖与排查路径

### 多指标扩缩容与 behavior 防抖配置

HPA 默认每 15 秒同步一次，期望副本数按 `ceil(currentReplicas × 当前指标 / 目标指标)` 计算，当比值落在默认 10% 容差带内时按兵不动；同时配置多个指标时，控制器取各自算出的最大值，保证短板指标总能驱动扩容。

对于 IO 密集或线程池先于 CPU 打满的 Web 服务，单靠 CPU 利用率往往触发太慢。通过 Prometheus Adapter 把业务指标暴露到 `custom.metrics.k8s.io` 后，就可以在 `autoscaling/v2beta2` 中组合资源指标与 QPS 指标，避免 CPU 还没涨起来、上游请求已经排队超时。

从 K8s 1.18 开始提供的 `behavior` 字段能精细控制扩缩容速率，防止流量尖峰退去后副本数反复震荡：

```yaml
apiVersion: autoscaling/v2beta2
kind: HorizontalPodAutoscaler
metadata:
  name: order-api
  namespace: order-prod
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: order-api
  minReplicas: 3
  maxReplicas: 15
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: 60
    - type: Pods
      pods:
        metric:
          name: http_requests_per_second
        target:
          type: AverageValue
          averageValue: "120"
  behavior:
    scaleUp:
      stabilizationWindowSeconds: 30
      selectPolicy: Max
      policies:
        - type: Percent
          value: 100
          periodSeconds: 60
        - type: Pods
          value: 4
          periodSeconds: 60
    scaleDown:
      stabilizationWindowSeconds: 300
      selectPolicy: Min
      policies:
        - type: Percent
          value: 20
          periodSeconds: 60
        - type: Pods
          value: 2
          periodSeconds: 60
```

这套策略的核心意图是“快扩慢缩”：扩容阶段只观望 30 秒，且按 `selectPolicy: Max` 允许单分钟翻倍或一次补足 4 个副本，抢占应对突增流量的窗口；缩容阶段强制保留 300 秒稳定窗口，窗口内始终取最高推荐值，且按 `selectPolicy: Min` 限制每分钟最多缩掉 20% 或 2 个副本中较小的那个数值，避免业务波谷刚过又被迫紧急拉新 Pod。

### 排查 HPA 指标显示 `<unknown>`

生产上启用 HPA 后，最常碰到的异常是 `TARGETS` 列一直显示 `<unknown>/60%`。在本地测试集群中故意去掉容器 CPU requests 并查看详情，一次典型诊断输出类似这样：

```text
$ kubectl describe hpa order-api -n order-prod
Name:                                                  order-api
Namespace:                                             order-prod
Reference:                                             Deployment/order-api
Metrics:                                               ( current / target )
  resource cpu on pods  (as a percentage of request):  <unknown> / 60%
  "http_requests_per_second" on pods:                  <unknown> / 120
Min replicas:                                          3
Max replicas:                                          15
Deployment pods:                                       3 current / 3 desired
Conditions:
  Type           Status  Reason                   Message
  ----           ------  ------                   -------
  AbleToScale    True    SucceededGetScale        the HPA controller was able to get the target's current scale
  ScalingActive  False   FailedGetResourceMetric  the HPA was unable to compute the replica count: failed to get cpu utilization: missing request for cpu
Events:
  Type     Reason                   Age   From                       Message
  ----     ------                   ----  ----                       -------
  Warning  FailedGetResourceMetric  32s   horizontal-pod-autoscaler  failed to get cpu utilization: missing request for cpu
  Warning  FailedComputeMetricsReplicas 32s horizontal-pod-autoscaler invalid metrics (2 invalid out of 2), first error is: failed to get cpu utilization: missing request for cpu
```

排查 `<unknown>` 可以顺着指标链路自底向上收敛。先看 `Conditions` 和 `Events` 里是否出现 `missing request for cpu`，若命中则逐一核对 Pod 模板中所有容器（包含日志收集或代理类 Sidecar）是否都声明了 CPU requests，同 Pod 内只要漏配一个容器，整组利用率就会失效。

确认 requests 齐全后，先执行 `kubectl top pods -n order-prod` 检验 metrics-server 自身是否健康。如果基础资源指标正常但自定义指标依旧是 `<unknown>`，就转去检查适配器链路。

此时先用 `kubectl get apiservice v1beta1.custom.metrics.k8s.io` 确认 Prometheus Adapter 的聚合 API 处于 `Available=True`，再执行 `kubectl get --raw "/apis/custom.metrics.k8s.io/v1beta1/namespaces/order-prod/pods/*/http_requests_per_second"` 拉取原始样本，
核对指标名与标签是否对齐。

评估弹性效果时，还必须把整条冷启动反应链路算清楚：metrics-server 默认采集周期约 60 秒，叠加 HPA 15 秒同步间隔、调度器分配、镜像拉取、JVM 启动以及 `readinessProbe` 连续通过时间，从流量突增到新副本真正接流往往需要 90 秒以上。秒杀或瞬时峰值不能指望 HPA 临时救火，仍需提前抬高 `minReplicas` 或配合定时预热。

## PDB 与集群节点缩容的联动边界

HPA 只负责增减 Pod 副本，底层的节点扩容与回收要靠 Cluster Autoscaler。当运维执行 `kubectl drain` 升级节点，或者 Cluster Autoscaler 准备下线低负载节点时，如果没有 `PodDisruptionBudget`（PDB）约束，节点上所有副本可能同时被驱逐导致服务断档。

在 K8s 1.21 起正式毕业的 `policy/v1` API 中（1.20 及更早集群使用 `policy/v1beta1`），可以给核心工作负载补上最小可用预算：

```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: order-api-pdb
  namespace: order-prod
spec:
  minAvailable: 2
  selector:
    matchLabels:
      app: order-api
```

配置 PDB 必须与 Deployment 副本数、HPA 的 `minReplicas` 联合校验，不能孤立设置。最隐蔽的运维故障出现在把 `minAvailable: 1`（或 `maxUnavailable: 0`）套在单副本应用或 `minReplicas: 1` 的服务上。

在这种错配下，`kubectl get pdb` 的 `ALLOWED DISRUPTIONS` 会保持为 `0`。`kubectl drain` 或 Cluster Autoscaler 调用驱逐接口时，会收到 `429 Too Many Requests`，节点持续处于 `SchedulingDisabled`，无法按计划下线，仍产生节点费用。

稳妥的实践是：单副本服务绝不配置 `minAvailable: 1` 或 `maxUnavailable: 0`；多副本核心服务保持 `HPA minReplicas >= 3` 并配合 `maxUnavailable: 1` 或 `minAvailable: "60%"`，保证任意时刻至少留出 1 个允许中断配额。

探针、优雅停机、资源配额、HPA 与 PDB 需要共同核对超时预算、资源基准和副本下限。滚动发布检查新旧副本与排空时间，突发流量检查指标滞后与预热容量，节点维护检查可驱逐数量，分别确认服务可用性。

## 参考文档

- [Kubernetes Documentation — Configure Liveness, Readiness and Startup Probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/)
- [Kubernetes Documentation — Resource Management for Pods and Containers](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/)
- [Kubernetes Documentation — Horizontal Pod Autoscaling](https://kubernetes.io/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/)
- [Kubernetes Documentation — Pod Quality of Service Classes](https://kubernetes.io/docs/concepts/workloads/pods/pod-qos/)
- [Kubernetes requests vs limits: Why adding them to your Pods and Namespaces matters (Google Cloud Blog)](https://cloud.google.com/blog/products/containers-kubernetes/kubernetes-best-practices-resource-requests-and-limits)
