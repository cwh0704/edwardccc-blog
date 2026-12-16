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

把一个 Web 服务跑在 Kubernetes 上，最先遇到的通常是三类问题：Pod 状态是 Running 但访问不到，滚动更新时服务出现抖动，容器莫名其妙重启并显示 OOMKilled。它们分别落在 Service 与标签选择器、Deployment 的更新策略、探针与资源限制上。用一个最小 Web 服务把 Pod、Deployment、Service 串起来，这三类问题的排查路径就清楚了。

<!-- more -->

## Pod 与 Deployment：控制器负责维持状态

Pod 是调度和部署的最小单位，里面可以有一个或多个共享网络命名空间和存储卷的容器，同一个 Pod 内的容器通过 `localhost` 互访。Pod 本身是易逝的：节点故障、滚动更新或手动删除都会让它消失，重建后 IP 也会变，所以裸 Pod 很少直接创建，通常交给 Deployment 这样的控制器管理。

Deployment 通过 ReplicaSet 间接管理 Pod，由 ReplicaSet 保证副本数。修改 Pod 模板会生成新的 ReplicaSet，旧的保留下来用于回滚，数量受 `revisionHistoryLimit` 控制（默认 10）。`selector` 用来匹配 Pod 标签，`spec.selector` 在 Deployment 创建后不可变，要改只能删掉重建。下面是一个最小可用的 Deployment 和配套 Service：

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: demo-web
spec:
  replicas: 3
  revisionHistoryLimit: 5
  selector:
    matchLabels:
      app: demo-web
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  template:
    metadata:
      labels:
        app: demo-web
    spec:
      containers:
        - name: web
          image: example/demo-web:1.2.0
          ports:
            - containerPort: 8080
          readinessProbe:
            httpGet: { path: /healthz, port: 8080 }
            initialDelaySeconds: 5
            periodSeconds: 5
          livenessProbe:
            tcpSocket: { port: 8080 }
            initialDelaySeconds: 20
            periodSeconds: 10
          resources:
            requests: { cpu: "200m", memory: "256Mi" }
            limits: { cpu: "500m", memory: "512Mi" }
---
apiVersion: v1
kind: Service
metadata:
  name: demo-web
spec:
  selector:
    app: demo-web
  ports:
    - port: 80
      targetPort: 8080
  type: ClusterIP
```

这里 `maxUnavailable: 0` 配合 `maxSurge: 1`，滚动更新时会先多起一个新 Pod，等它 Ready 并满足 `minReadySeconds` 后再下线旧 Pod，全程容量不降，代价是发布期间会多占资源。前提是 Pod 真的能被判定为就绪，否则发布要么卡在 `rollout status`，要么把流量打给还没启动完的实例。发布过程由 `progressDeadlineSeconds`（默认 600 秒）兜底，超时会标记失败但不会自动回滚，需要人工执行 `kubectl rollout undo`。

## Service 与标签选择器：为什么连不上

Service 提供稳定的虚拟 IP 和 DNS 名称，底层由 kube-proxy 在每个节点上写 iptables 或 IPVS 规则，把访问 ClusterIP 的连接转发到后端 Pod。后端列表是同一命名空间下标签匹配且 `Ready` 的 Pod，存在 Endpoints 对象里。所以排查“连不上”按这个顺序看：标签是否匹配、是否在同一个命名空间、端口名或端口号是否对上、Pod 是否 Ready，以及集群是否启用了 NetworkPolicy 限制访问。

```bash
# 确认标签与选择器
kubectl get pods --show-labels
kubectl get svc demo-web -o wide

# 查看后端列表，空列表通常就是选择器或就绪状态的问题
kubectl get endpoints demo-web
kubectl describe svc demo-web

# 区分 Pod 层还是 Service 层：直接看 Pod IP 与事件
kubectl get pod -l app=demo-web -o wide
kubectl describe pod -l app=demo-web

# 发布进度与回滚
kubectl rollout status deployment/demo-web
kubectl rollout history deployment/demo-web
kubectl rollout undo deployment/demo-web --to-revision=2
```

`port` 是 Service 暴露的端口，`targetPort` 是 Pod 容器监听的端口，后者可以写端口号，也可以写容器 `containerPort` 的名字，写混就会不通；如果后端进程只监听 `127.0.0.1`，即使端口对，转发过来也连不上，容器内服务必须监听 `0.0.0.0`。另外 Pod 重启后 IP 会变，直接拿 Pod IP 做配置一定会出问题；同类 Pod 之间的访问通过 Service 或 Headless Service 的 DNS 名，完整域名是 `<service>.<namespace>.svc.cluster.local`。如果 Service 和 Endpoints 都正常仍然不通，可以在节点上检查 kube-proxy 规则或抓包，也可以用一个临时 Pod 直接访问 Pod IP，排除 Service 转发层的问题。

## 探针：区分“活着”和“能接流量”

`readinessProbe` 决定 Pod 是否进入 Service 后端，失败时只是摘掉流量，容器不会被重启；`livenessProbe` 决定容器是否需要重启，失败超过阈值会杀掉容器并按重启策略拉起（Deployment 下默认 `restartPolicy: Always`）。探针的默认值是：`initialDelaySeconds` 0、`periodSeconds` 10、`timeoutSeconds` 1、`successThreshold` 1、`failureThreshold` 3。应用启动慢、加载缓存需要十几秒时，用 readiness 控制流量即可，不要把 liveness 的 `initialDelaySeconds` 设得太短；连续重启会进入 `CrashLoopBackOff`，等待时间按指数退避，从 10 秒逐步增长到 5 分钟上限，症状是容器频繁重启但每次启动时间很短。

一个常见的反模式是在 liveness 探针里检查数据库或下游依赖。下游一抖动，所有实例同时被判定不健康并重启，重启后又要抢着重连依赖，故障反而被放大。liveness 只应该反映进程本身是否卡死，下游健康交给 readiness 或业务降级。探针的超时和阈值要和 `periodSeconds` 一起算，别让单次网络抖动触发重启；HTTP 探针返回 200 到 399 都算成功，TCP 探针只能确认端口可连，确认不了业务是否就绪。

## 资源限制与节点边界

`requests` 是调度依据，调度器按它判断节点剩余容量；`limits` 对应 cgroup 的上限，由内核强制执行。两者行为不同：CPU 超过 limit 会被限流，内核按 CFS 周期限制配额，表现为延迟升高但进程还在；内存超过 limit 则直接被内核 OOM Killer 杀掉，Pod 状态显示 `OOMKilled`，退出码通常是 137。所以内存 limit 不要贴着实际使用量设，要给堆外内存、线程栈和页缓存留余量。

有一个容易记错的行为：只写了 limit 没写 request 时，Kubernetes 会把同一个值复制给对应的 request，不会当成零。只设内存 limit 时，内存 request 等于 limit，CPU 没设则按 0 算，这个 Pod 的 QoS 是 Burstable。QoS 的规则是：所有容器都同时设置了 CPU 和内存的 request 与 limit 且两者相等，才是 Guaranteed；至少有一个容器设置了任一 request 或 limit 但不满足 Guaranteed，就是 Burstable；什么都没设才是 BestEffort。节点资源紧张时按 BestEffort、Burstable、Guaranteed 的顺序驱逐，后两类里优先驱逐使用量超过 request 的 Pod。结果是只设了 limit 的 Pod 调度时会按 limit 占位，节点上看起来已经很满，换节点也可能被卡住，这种配置在小集群里很隐蔽。

Java 应用尤其要注意容器内存感知。8u191 之前的 JDK 8 不读取 cgroup 限制，仍按宿主机内存计算默认最大堆，容器很容易被 OOM 杀掉；8u191 起默认启用容器感知，默认最大堆是容器 limit 的 25%，可以显式设 `-Xmx` 或 `-XX:MaxRAMPercentage=75.0`，同时保证堆加元空间、线程栈、直接内存等不超过 limit。2020 年前后不少基础镜像仍停留在旧版本 8u，不确定时显式写 `-Xmx` 最保险。

## 排查路径与判断标准

每次遇到异常，先 `kubectl describe pod` 看 Events，大多数问题事件里已经写明了原因，比如镜像拉取失败、探针失败、调度资源不足或 OOMKilled；`kubectl logs -p` 看上一次崩溃前的日志，`kubectl top pod` 看当前用量（依赖 metrics-server），`kubectl get pod -o wide` 看节点与 IP。入门阶段把“控制器维持期望状态、Service 靠标签选后端、探针管流量与重启、resources 管调度与隔离”这四条吃透，再看 Ingress、ConfigMap/Secret 和 Helm 会顺畅很多。

资源规划上，先给核心服务设置合理的 requests，再决定要不要设 limits；Java 服务按 limit 倒推 JVM 参数；探针只检查进程自身健康；Service 的标签选择器写进发布模板并做检查。把这些固定下来，比出事后再翻资料快得多。

## 参考文档

- [Kubernetes 文档 — Pod Lifecycle](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/)
- [Kubernetes 文档 — Deployments](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/)
- [Kubernetes 文档 — Service](https://kubernetes.io/docs/concepts/services-networking/service/)
- [Kubernetes 文档 — Configure Liveness, Readiness and Startup Probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/)
- [Kubernetes 文档 — Resource Management for Pods and Containers](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/)
- [Red Hat Blog — Kubernetes: A Pod's Life](https://www.redhat.com/en/blog/kubernetes-pods-life)
