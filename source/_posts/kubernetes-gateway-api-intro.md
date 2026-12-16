---
title: "Kubernetes Gateway API 入门"
date: 2024-08-23 23:14:00
description: "从 Ingress 的局限切入，梳理三类资源对象的职责划分，演示请求头匹配、权重切流和跨命名空间授权，并总结落地时的实现差异与排障坑点。"
categories:
  - 云原生
tags:
  - Kubernetes
  - Gateway API
cover: /img/covers/kubernetes-gateway-api-intro.svg
---

前段时间一个后台系统要做灰度发布：按请求头把一小部分流量切到新版本，同时让两个命名空间里的服务挂在同一个域名下面。我第一反应还是写 Ingress，结果配了三四条控制器专属注解，换一个 Ingress Controller 就得全部重写。这件事让我认真看了下 Gateway API：它在 2023 年发布 v1.0，2024 年的 v1.1 又补齐了更多能力，核心思路是把“谁负责什么”拆开。

对只有一两个团队、路由规则简单的小集群来说，Ingress 依然够用；但一旦平台团队需要提供自助式的七层入口，Ingress 的短板就很明显了。下面结合本地 kind 集群里的例子，把几个核心对象和容易踩的坑讲清楚。

<!-- more -->

## Ingress 的边界在哪里

Ingress 这一个资源把基础设施和应用路由混在了一起：负载均衡、监听端口、TLS 证书、超时重试、路径规则都塞进同一份 YAML。标准字段只覆盖了 host 和 path 的基础路由，想要 Header 匹配、按权重切流、URL 重写，就只能依赖各个控制器自己的注解，比如 `nginx.ingress.kubernetes.io/*`。注解既不可移植，也缺少 schema 约束，配错了往往要等控制器日志里报错才发现。

另外，Ingress 没有清晰的权限边界：改一条路由可能要顺手改证书和监听配置，平台团队和应用团队只能共用同一份资源。Gateway API 正是从这两个问题出发设计的。

## 三个对象的分工与绑定

Gateway API 用一组 CRD 把职责拆成三层：

- **GatewayClass**：集群级资源，声明由哪个控制器实现，类似 StorageClass。
- **Gateway**：命名空间级资源，代表一个具体的入口实例，定义监听端口、协议、hostname、TLS 以及允许哪些命名空间的 Route 挂载，通常由平台团队维护。
- **HTTPRoute**：命名空间级资源，描述匹配条件和后端，由应用团队维护，通过 `parentRefs` 绑定到 Gateway。

这种拆分让“入口归平台、路由归应用”成为可能，同时所有绑定关系都有 status conditions 可查。下面是一份最小示例：

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: GatewayClass
metadata:
  name: example-gateway
spec:
  controllerName: example.com/gateway-controller
---
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: public-gateway
  namespace: infra-gateway
spec:
  gatewayClassName: example-gateway
  listeners:
    - name: http
      protocol: HTTP
      port: 80
      hostname: "app.example.com"
      allowedRoutes:
        namespaces:
          from: Selector
          selector:
            matchLabels:
              gateway-access: "true"
```

这里监听器的 `allowedRoutes` 决定了哪些命名空间的 HTTPRoute 可以挂上来。我在本地故意没给应用命名空间打标签，结果 HTTPRoute 的 `Accepted` 条件直接变成 `False`，提示不被监听器允许，排查时先看 condition 比翻控制器日志快得多。

## HTTPRoute：Header 匹配与权重切流

下面的例子在 `app-a` 命名空间里定义了两条规则：带 `x-canary: true` 的请求全部进 `orders-v2`，其余请求按 90/10 分给 v1 和 v2。权重不要求是百分比，控制器会按总和归一化。

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: orders-route
  namespace: app-a
spec:
  parentRefs:
    - name: public-gateway
      namespace: infra-gateway
  hostnames:
    - "app.example.com"
  rules:
    - matches:
        - path:
            type: PathPrefix
            value: /api/orders
          headers:
            - name: x-canary
              value: "true"
      backendRefs:
        - name: orders-v2
          port: 8080
          weight: 1
    - matches:
        - path:
            type: PathPrefix
            value: /api/orders
      backendRefs:
        - name: orders-v1
          port: 8080
          weight: 90
        - name: orders-v2
          port: 8080
          weight: 10
```

关于匹配优先级，规范规定先比路径长度，再比方法、Header 数量、查询参数数量，更具体的规则优先，而不是按 YAML 顺序。权重分发是按请求随机或轮询，不保证粘性会话；如果业务依赖同一用户稳定落在某个版本，得在 Header 里自己带版本信息。改完配置后我会用 `kubectl get httproute orders-route -o yaml` 看 `Accepted` 和 `ResolvedRefs` 两个条件，后端 Service 名字写错时 `ResolvedRefs` 会直接给出原因。

## 跨命名空间路由与 ReferenceGrant

路由跨命名空间引用后端在默认配置下是不允许的：HTTPRoute 在 `app-a`，Service 在 `shared-backend`，必须由后端所在命名空间显式放行。Gateway API 用 `ReferenceGrant` 表达这种同意关系，和 Ingress 那种通过注解到处放权相比清晰很多。

```yaml
apiVersion: gateway.networking.k8s.io/v1beta1
kind: ReferenceGrant
metadata:
  name: allow-app-a-orders
  namespace: shared-backend
spec:
  from:
    - group: gateway.networking.k8s.io
      kind: HTTPRoute
      namespace: app-a
  to:
    - group: ""
      kind: Service
      name: orders-v1
```

这份授权只针对 `app-a` 的 HTTPRoute 访问指定 Service，粒度可控。同样，Gateway 的 TLS 证书 Secret 必须和 Gateway 在同一个命名空间，不能跨命名空间引用，所以证书一般统一放在 `infra-gateway` 里维护。

## 落地坑点与取舍

第一，**实现差异**。Gateway API 用 conformance 测试划分了 core、extended 等能力级别，基础路径、Header 匹配、权重切流通常属于核心能力，但正则路径、请求镜像、URL 重写等在不同控制器上支持程度不同。选型前要看目标控制器的 conformance 报告，不要假设所有特性都有。

第二，**CRD 版本与 channel**。官方提供 standard 和 experimental 两个发布通道，实验通道里有仍在演进的资源类型，生产集群只装 standard 通道即可。

第三，**从 Ingress 迁移不要一步切死**。很多控制器支持同时监听 Ingress 和 Gateway API 资源，我会先让新入口和旧 Ingress 指向同一个域名做影子验证，确认路由、证书、超时行为一致后再切 DNS，旧资源保留一个观察周期。迁移中还要注意 `status.addresses` 的地址是否已经分配、`observedGeneration` 是否追上最新配置，否则改了 YAML 以为生效，其实控制器还没处理。

Gateway API 在 2024 年已经可以承接大部分南北向 HTTP 流量，GAMMA 方向也在推进东西向网格的统一。我的判断是：单团队小规模场景继续用 Ingress 没问题；需要多团队自助、渐进式发布和跨命名空间治理时，Gateway API 的职责拆分值得付出迁移成本。
