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

## 三类探针各自判断什么

`readinessProbe` 决定 Pod 是否准备好接收流量。失败时只是把 Pod IP 从 Service 对应的 Endpoint 中摘除，不会重启容器；适合检查应用预热、依赖连接和启动阶段的状态。

`livenessProbe` 决定容器是否存活。连续失败达到阈值后，kubelet 按重启策略重启容器。它只应该反映进程自身是否卡死，比如死锁、线程池耗尽，不应依赖外部系统：数据库抖动时所有 Pod 同时 liveness 失败重启，会把小故障放大成雪崩。

`startupProbe` 专门给启动慢的应用用。启动期间 liveness 和 readiness 都不会执行，成功一次后交给它们接管；失败次数超过阈值同样会重启容器。K8s 1.20 起正式稳定，适合 Java 服务这类启动要几十秒的应用。

探针的几个默认值经常被忽略：`periodSeconds` 默认 10 秒，`timeoutSeconds` 默认 1 秒，`failureThreshold` 默认 3，`successThreshold` 默认 1，`initialDelaySeconds` 默认 0。`timeoutSeconds` 只有 1 秒是最常见的问题，Full GC 或 CPU 被限流时探针接口稍微慢一点就被判定失败。启动慢的服务如果既没配 startupProbe 也没调高 `initialDelaySeconds` 和 `failureThreshold`，liveness 会在启动阶段直接杀掉进程，形成反复重启。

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
      terminationGracePeriodSeconds: 30
      containers:
        - name: order-api
          image: registry.example.com/order-api:1.0.3
          ports:
            - containerPort: 8080
          env:
            - name: JAVA_TOOL_OPTIONS
              value: "-XX:MaxRAMPercentage=70.0 -XX:InitialRAMPercentage=40.0 -XX:MaxMetaspaceSize=128m"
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

探针路径最好分开：`/healthz` 只检查进程和关键线程状态，保证轻量、不查数据库；`/readyz` 可以检查依赖和预热状态。滚动更新时，新 Pod 没通过 readiness 就不会接流；旧 Pod 被删除时，Endpoints 摘除和 Envoy 配置更新有延迟，应用可以先让 `/readyz` 返回失败，配合 `preStop` 短暂等待和 `terminationGracePeriodSeconds` 处理完存量请求再退出，减少 5xx。

## requests、limits 与 QoS

`requests` 用于调度，K8s 按它寻找有足够可分配资源的节点；CPU requests 同时还是 CFS 权重和 HPA 计算利用率的基准，memory requests 则影响驱逐排序和 OOM 评分。`limits` 是运行时上限。CPU limits 通过 CFS quota 实现，达到上限时进程被 throttle 而不是被杀，表现是延迟抖动，监控上可以看到 `container_cpu_cfs_throttled_periods_total` 增长；对延迟敏感的服务，有的团队只设置 CPU requests 而不设 CPU limits，把限制交给节点争抢时的调度策略，这是需要结合业务评估的取舍，并不是所有服务都适用。内存 limit 则不同，超过会被内核 OOM kill，容器退出码通常是 137，事件里显示 `OOMKilled`。

Java 应用要特别注意容器感知：JDK 8u191 之前以及 Java 10 之前的版本不识别 cgroup 内存限制，默认按宿主机内存计算堆上限。JDK 10 引入并向后移植到 8u191 的 `-XX:+UseContainerSupport` 默认开启，JVM 会读取 cgroup 限制，同时引入了 `-XX:MaxRAMPercentage`（默认 25%）和 `-XX:InitialRAMPercentage`（默认 1.5625%）。limit 为 1Gi 又不做任何配置时，最大堆只有约 256Mi，很多服务要么堆太小，要么误用了旧的 `-Xmx` 直接顶破容器限制。比较稳妥的做法是用百分比控制堆，比如 `MaxRAMPercentage=70`，剩余空间留给元空间、线程栈、直接内存（Netty 等 NIO 缓冲）、code cache 和 GC 自身结构；`-Xmx` 一旦显式设置会覆盖百分比参数。上线前可以在容器里用 `java -XX:+PrintFlagsFinal -version | grep -E 'MaxRAMPercentage|MaxHeapSize|UseContainerSupport'` 或 `-XshowSettings:vm` 确认 JVM 实际看到的内存和堆大小，监控容器内存时看 `container_memory_working_set_bytes`，比只看 RSS 更接近调度和驱逐口径。

QoS 等级由 requests 和 limits 的关系决定：每个容器 CPU 和内存都设置了 requests 且等于 limits 为 Guaranteed；部分设置或两者不相等为 Burstable；完全没设置为 BestEffort。节点资源不足时，kubelet 驱逐和内核 OOM 评分会优先处理 BestEffort，其次是超出 requests 较多的 Burstable，Guaranteed 最后；同样是 Burstable，实际用量超出 requests 越多越先被驱逐。命名空间层面用 ResourceQuota 限制总量，用 LimitRange 给未显式配置的容器注入默认 requests/limits，避免某个应用无限申请资源，也能防止忘记配置 requests 导致 HPA 失效。

## HPA 的工作原理与前提

Horizontal Pod Autoscaler 根据指标计算期望副本数，计算公式是 `ceil(currentReplicas × 当前指标 / 目标指标)`。控制循环默认每 15 秒同步一次，当比值在 1 附近、处于默认 10% 容差内时不做扩缩容，避免指标小幅波动引起抖动；配置多个指标时取计算结果最大的那个。默认的资源指标是 CPU 利用率，而 CPU 利用率是相对于 requests 计算的，所以 Deployment 必须设置 CPU requests，否则 HPA 拿不到有效利用率，状态里会报缺少 request 或指标 `<unknown>`。延迟、QPS 或队列长度这类自定义指标需要部署对应的适配器，例如用 Prometheus Adapter 把监控数据通过 `custom.metrics.k8s.io` 或 `external.metrics.k8s.io` 暴露给 HPA。

```yaml
apiVersion: autoscaling/v2beta2
kind: HorizontalPodAutoscaler
metadata:
  name: order-api
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: order-api
  minReplicas: 3
  maxReplicas: 12
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: 60
  behavior:
    scaleDown:
      stabilizationWindowSeconds: 300
      policies:
        - type: Percent
          value: 50
          periodSeconds: 60
```

（2021 年集群上普遍使用 `autoscaling/v2beta2`，`behavior` 字段从 K8s 1.18 开始提供；`autoscaling/v1` 只支持 CPU 利用率。）

扩缩容的延迟也要算进去：扩容比较快，但指标采集间隔（metrics-server 默认约 60 秒）、HPA 同步周期、调度、拉镜像、JVM 启动和 readiness 预热加起来可能超过一分钟，突发流量下 HPA 往往来不及。缩容默认有 300 秒稳定窗口，取窗口内最高的推荐副本数，避免指标短时下降就立刻缩容导致反复振荡，`behavior` 里可以更细地控制缩容步长。CPU 利用率也不是万能的扩展信号：IO 密集或线程池打满但 CPU 不高的服务，CPU 升不上去就不会扩容，用请求数、队列长度这类业务指标更贴近真实瓶颈。

HPA 只扩 Pod 不扩节点。当集群没有足够可调度资源时，新 Pod 会停留在 Pending，需要 Cluster Autoscaler 或提前预留节点容量；节点缩容时也要靠 PDB 等机制保证不会一次驱逐过多副本。配合合理的 `minReplicas`、readiness 预热和 startupProbe，扩出来的 Pod 才有时间通过启动和预热检查；再加上节点层的自动扩缩容，HPA 的效果才不会受限于集群容量。

## 参考文档

- [Kubernetes Documentation — Configure Liveness, Readiness and Startup Probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/)
- [Kubernetes Documentation — Resource Management for Pods and Containers](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/)
- [Kubernetes Documentation — Horizontal Pod Autoscaling](https://kubernetes.io/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/)
- [Kubernetes Documentation — Pod Quality of Service Classes](https://kubernetes.io/docs/concepts/workloads/pods/pod-qos/)
- [Kubernetes requests vs limits: Why adding them to your Pods and Namespaces matters (Google Cloud Blog)](https://cloud.google.com/blog/products/containers-kubernetes/kubernetes-best-practices-resource-requests-and-limits)
