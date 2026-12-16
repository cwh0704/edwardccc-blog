---
title: "Kubernetes 入门：Pod、Deployment 与 Service"
date: 2020-02-21 21:44:00
description: "用一个 Web 服务示例串起 Pod、Deployment 和 Service 三个核心对象，解释标签选择器、滚动更新、探针与资源限制的工作机制，以及服务连不上、OOMKilled、探针误杀等常见排查思路。"
categories:
  - 云原生
tags:
  - Kubernetes
  - 容器
cover: /img/covers/kubernetes-pod-deployment-service.svg
---

第一次在本地搭起单节点集群时，我用 `kubectl run` 起了一个 Nginx，Pod 状态是 Running，容器日志也正常，但在另一个 Pod 里 `curl` 它的 IP 就是不通。折腾了半天才发现是 Service 的标签选择器和 Pod 标签对不上，Endpoints 列表是空的。Kubernetes 的对象看起来多，其实从“怎么跑、怎么连、怎么更新”三个问题入手，Pod、Deployment、Service 的主线很快就清楚了。

<!-- more -->

## Pod 与 Deployment：控制器负责维持状态

Pod 是调度和部署的最小单位，里面可以有一个或多个共享网络命名空间和存储卷的容器。Pod 本质上是易逝的：节点故障、滚动更新或手动删除都会让它消失，重建后 IP 也会变，所以一般不会直接创建裸 Pod，而是交给 Deployment 这样的控制器管理。

Deployment 并不直接管理 Pod，而是创建 ReplicaSet，由 ReplicaSet 保证副本数。修改 Pod 模板会生成新的 ReplicaSet，旧的保留下来用于回滚，数量受 `revisionHistoryLimit` 控制。`selector` 用来匹配 Pod 标签，而且 `spec.selector` 在 Deployment 创建后是不可变的，变更只能删掉重建。

下面是一个最小可用的 Deployment 和配套 Service：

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

这里 `maxUnavailable: 0` 配合 `maxSurge: 1`，滚动更新时会先多起一个新 Pod，等它就绪后再下线旧 Pod，理论上全程容量不降。前提是 Pod 真的能被判定为就绪，否则发布要么卡住，要么把流量打给还没启动完的实例。

## Service 与标签选择器：为什么连不上

Service 提供的是稳定的虚拟 IP 和 DNS 名称，底层由 kube-proxy 在每个节点上写 iptables 或 IPVS 规则，把访问 ClusterIP 的连接转发到后端 Pod。后端列表就是同命名空间下标签匹配且 `Ready` 的 Pod，存在 Endpoints（或 EndpointSlice）对象里。所以排查“连不上”可以先按这个顺序看：标签是否匹配，端口名或端口号是否对上，Pod 是否 Ready，以及调用方和 Service 是否在同一个命名空间。

```bash
# 确认标签是否匹配
kubectl get pods --show-labels
kubectl get svc demo-web -o wide

# 查看后端列表，空列表通常就是选择器或就绪状态的问题
kubectl get endpoints demo-web
kubectl describe svc demo-web

# 发布进度与回滚
kubectl rollout status deployment/demo-web
kubectl rollout history deployment/demo-web
kubectl rollout undo deployment/demo-web --to-revision=2
```

`port` 是 Service 暴露的端口，`targetPort` 是 Pod 容器监听的端口，两者写混也会不通；如果后端进程只监听 `127.0.0.1`，即使端口对，转发过来也连不上，容器内服务必须监听 `0.0.0.0`。另外 Pod 重启后 IP 会变，直接拿 Pod IP 做配置在这种环境下一定会出问题。

## 探针：区分“活着”和“能接流量”

`readinessProbe` 决定 Pod 是否进入 Service 后端，失败时只是摘掉流量，容器不会被重启；`livenessProbe` 决定容器是否需要重启，失败超过阈值会杀掉容器并按重启策略拉起。这个区别很实用：应用启动慢、加载缓存需要十几秒时，用 readiness 控制流量即可，不要把 liveness 的 `initialDelaySeconds` 设得太短，否则会陷入反复重启的 `CrashLoopBackOff`。

一个常见的反模式是在 liveness 探针里检查数据库或下游依赖。下游一抖动，所有实例同时被判定不健康并重启，重启后又要抢着重连依赖，故障会被放大。liveness 只应该反映进程本身是否卡死，下游健康交给 readiness 或业务降级。超时和阈值也要和 `periodSeconds` 一起算：连续失败 `failureThreshold` 次才动作，别让单次网络抖动触发重启。

## 资源限制与节点边界

`requests` 是调度依据，调度器按它判断节点剩余容量；`limits` 对应 cgroup 的上限。两者行为不同：CPU 超过 limit 会被限流，表现为延迟升高但进程仍在；内存超过 limit 则直接被内核 OOM Killer 杀掉，Pod 状态显示 `OOMKilled`，退出码通常是 137。所以内存 limit 不要贴着实际使用量设，要给堆外内存、线程栈和页缓存留余量。Java 应用尤其要注意，老版本 JDK 8 不感知容器内存限制，仍按宿主机内存计算默认最大堆，结果容器被 OOM 杀掉；需要在启动参数里显式设置 `-Xmx`，同时保证堆加元空间等不超过 limit。

当节点资源紧张时，QoS 等级也影响谁会先被驱逐：requests 和 limits 相等的 Guaranteed 最稳，只设 requests 的 Burstable 次之，什么都没设的 BestEffort 最先被驱逐。本地测试时我只给 memory 设了 limit 却没设 requests，调度器把它当零资源随意塞，节点一紧张就率先被赶走，这个问题在小集群里非常隐蔽。

入门阶段先把“控制器维持期望状态、Service 靠标签选后端、探针管流量与重启、resources 管调度与隔离”这四条吃透，再看 Ingress、配置管理和 Helm 会顺畅很多。每次遇到异常，优先用 `kubectl describe` 看 Events，大多数问题事件里已经写明了原因，比如镜像拉取失败、探针失败或调度资源不足。
