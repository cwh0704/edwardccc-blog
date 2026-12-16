---
title: "Kubernetes 生产实践：探针、资源限制与 HPA"
date: 2021-06-08 12:38:00
description: "新服务上线后 Pod 同时出现 OOMKilled 和 Liveness 探针失败，暴露了探针职责混淆与容器内存配置问题。系统梳理三类探针、requests 与 limits 对 QoS 和 Java 内存的影响，以及 HPA 生效前提和扩缩容抖动。"
categories:
  - 云原生
tags:
  - Kubernetes
  - 生产实践
cover: /img/covers/kubernetes-probes-limits-hpa.svg
---

服务发布到 K8s 集群后 Pod 反复重启，`kubectl describe pod` 的事件里既有 `OOMKilled`，也有 `Liveness probe failed`。排查下来是两个常见问题叠加：JVM 没按容器内存限制设置堆大小，被内核 OOM 杀掉；同时 liveness 探针在启动阶段就频繁超时，把还没初始化完的实例提前重启了。K8s 的探针和资源参数看起来简单，默认值却各有陷阱。

<!-- more -->

## 三类探针的职责边界

- **readinessProbe**：决定 Pod 是否准备好接收流量。失败时只是从 Service 的 Endpoints 中摘除，不会重启容器。适合检查应用预热、依赖连接是否就绪。
- **livenessProbe**：决定容器是否存活。失败达到阈值后 kubelet 按重启策略重启容器。它只应该反映进程自身是否卡死，比如死锁、线程池耗尽，**不应该依赖外部系统**——数据库一抖动，所有 Pod 同时 liveness 失败重启，会把小故障放大成雪崩。
- **startupProbe**：专门给启动慢的应用用。启动期间 liveness 和 readiness 不会执行，成功一次后交给它们接管。K8s 1.20 起正式稳定，正好适合 Java 服务这类启动需要二三十秒的应用。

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
      containers:
        - name: order-api
          image: registry.example.com/order-api:1.0.3
          ports:
            - containerPort: 8080
          resources:
            requests: {cpu: "500m", memory: "768Mi"}
            limits:   {cpu: "1",    memory: "1Gi"}
          startupProbe:
            httpGet: {path: /healthz, port: 8080}
            periodSeconds: 5
            failureThreshold: 24          # 最长等待 120 秒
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

探针路径最好分开：`/healthz` 只检查进程和关键线程状态，保证轻量、不查数据库；`/readyz` 可以检查依赖和预热状态。`timeoutSeconds` 太短是常见坑，Full GC 期间接口响应变慢，liveness 超时把正在 GC 的进程杀掉，重启后又是同样的负载，形成循环重启。

## requests、limits 与 QoS

`requests` 用于调度，K8s 按照它寻找有足够可分配资源的节点；`limits` 是运行时上限。CPU limits 通过 CFS quota 实现，达到上限时进程被 throttle 而不是被杀，表现是延迟抖动；对延迟敏感的服务，有的团队只设置 CPU requests 而不设 CPU limits，把限制交给节点争抢时的调度策略，这是需要结合业务评估的取舍，并不是所有服务都适用。内存 limit 则不同，超过会被内核 OOM kill，事件里显示 OOMKilled。

Java 应用要特别注意容器感知：JDK 8u191 之前的版本不识别 cgroup 内存限制，默认按宿主机内存计算堆上限；较新的 JDK 支持 `-XX:+UseContainerSupport` 和 `-XX:MaxRAMPercentage`。容器 limit 设为 1Gi 时，堆通常设在 700Mi 左右，剩余空间留给元空间、线程栈、直接内存和 PageCache，具体比例要看应用特征，最好在压测环境观察 RSS 曲线。

QoS 等级由 requests 和 limits 的关系决定：每个容器 CPU 和内存都设置且 requests 等于 limits 为 Guaranteed；部分设置或两者不等为 Burstable；完全没设置为 BestEffort。节点资源不足驱逐 Pod 时，BestEffort 最先被驱逐，Burstable 次之，Guaranteed 最后。命名空间层面再用 ResourceQuota 和 LimitRange 约束，避免某个应用无限申请资源或忘记配置 requests。

## HPA 的工作原理与前提

Horizontal Pod Autoscaler 根据指标计算期望副本数，核心公式是 `ceil(currentReplicas × 当前指标 / 目标指标)`。默认的资源指标是 CPU 利用率，而 CPU 利用率是相对于 requests 计算的——如果 Deployment 没有设置 CPU requests，HPA 会拿不到有效利用率，扩缩容无法工作。延迟指标或自定义业务指标需要部署 Prometheus Adapter 之类的组件，把指标通过 custom.metrics.k8s.io API 暴露给 HPA。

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

（2021 年集群上常见的是 `autoscaling/v2beta2`，`v2` 稳定版尚未发布。）

扩缩容节奏也值得关注：扩容比较快，但指标采集、调度、拉镜像、JVM 启动加起来可能超过一分钟，突发流量下 HPA 往往来不及；缩容默认有稳定窗口，避免指标短时下降就立刻缩容导致反复振荡，`behavior` 字段可以更细地控制缩容步长。CPU 利用率也不是万能的扩展信号：IO 密集或线程池打满但 CPU 不高的服务，CPU 升不上去就不会扩容，用请求数、队列长度这类业务指标更贴近真实瓶颈。

HPA 只扩 Pod 不扩节点。当集群没有足够可调度资源时，新 Pod 会停留在 Pending，需要 Cluster Autoscaler 或提前预留节点容量。配合合理的 `minReplicas`、readiness 预热和节点自动扩缩容，HPA 才能真正扛住流量峰值。
