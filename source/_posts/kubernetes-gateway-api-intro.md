---
title: "Kubernetes Gateway API 入门"
date: 2024-08-23 23:14:00
description: "从 Ingress 的局限切入，梳理三类资源对象的职责划分，演示请求头匹配、权重切流和跨命名空间授权，并梳理实现差异与排障要点。"
categories:
  - 云原生
tags:
  - Kubernetes
  - Gateway API
cover: /img/covers/kubernetes-gateway-api-intro.svg
---

同一个七层入口如果既要按请求头灰度、又要让多个命名空间里的服务共用一个域名，用 Ingress 往往要在控制器专属注解里越走越远：几条路由配上一堆注解，换一个 Ingress Controller 就得全部重写。Gateway API 想解决的正是这种职责混杂的问题。它在 2023 年 10 月发布 v1.0，2024 年 5 月发布 v1.1，后者把 GRPCRoute 和 Service Mesh 支持（GAMMA）也升到了 Standard 通道，核心思路是把“谁负责什么”拆开。对只有一两个团队、路由规则简单的小集群来说，Ingress 依然够用；但平台团队要提供自助式的七层入口时，Gateway API 的模型优势就体现出来了。

<!-- more -->

## Ingress 的边界在哪里

Ingress 这一个资源把基础设施和应用路由混在了一起：负载均衡、监听端口、TLS 证书、超时重试、路径规则都塞进同一份 YAML。标准字段只覆盖了 host 和 path 的基础路由，想要 Header 匹配、按权重切流、URL 重写，就只能依赖各个控制器自己的注解，比如 `nginx.ingress.kubernetes.io/*`。注解既不可移植，也缺少 schema 约束，配错了往往要等控制器日志里报错才发现。

另外，Ingress 没有清晰的权限边界：改一条路由可能要顺手改证书和监听配置，平台团队和应用团队只能共用同一份资源。不同命名空间的后端引用规则也不统一。Gateway API 正是从职责拆分和权限边界这两个问题出发设计的。

## 三个对象的分工与绑定

Gateway API 用一组 CRD 把职责拆成三层。GatewayClass 是集群级资源，声明由哪个控制器实现，类似 StorageClass；`controllerName` 必须和集群里实际安装的控制器一致，填错时 GatewayClass 的 `Accepted` 会是 `False`，对应 Gateway 也没人接管。Gateway 是命名空间级资源，代表一个具体的入口实例，定义监听端口、协议、hostname、TLS 以及允许哪些命名空间的 Route 挂载，通常由平台团队维护。HTTPRoute 同样放在命名空间里，描述匹配条件和后端，由应用团队维护，通过 `parentRefs` 绑定到 Gateway。

这种拆分让“入口归平台、路由归应用”成为可能，同时所有绑定关系都有 status conditions 可查。最小的一份配置长这样：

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

这里监听器的 `allowedRoutes` 决定了哪些命名空间的 HTTPRoute 可以挂上来，`from` 可选 `Same`、`All` 或 `Selector`。如果应用命名空间没有打上 `gateway-access=true` 标签，HTTPRoute 的 `Accepted` 条件会变成 `False`，原因通常是 `NotAllowedByListeners`；排查时先看 condition 比翻控制器日志快。Gateway 自己的状态里还有 `Programmed` 条件、监听器的 `Accepted`/`ResolvedRefs`/`Conflicted` 以及 `attachedRoutes` 数量，能快速判断是监听配置冲突还是路由根本没挂上。`parentRefs` 除了 `name` 和 `namespace`，还可以用 `sectionName` 或 `port` 指定只挂到某个监听器。

## HTTPRoute：Header 匹配与权重切流

`app-a` 命名空间里的两条规则可以这样写：带 `x-canary: true` 的请求全部进 `orders-v2`，其余请求按 90/10 分给 v1 和 v2。权重不要求是百分比，同一规则内所有 `backendRefs` 的权重按总和归一化；`weight` 默认是 1，设为 0 表示不接收流量。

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

匹配优先级不是简单按 YAML 顺序：规范规定先看 Exact 路径匹配，再看前缀更长（字符数更多）的路径，然后是有方法匹配、Header 匹配数量更多、查询参数匹配数量更多的规则。跨多个 Route 仍有平局时，取创建时间更早的，再按 `namespace/name` 字典序；同一个 HTTPRoute 内部条件完全相同时，才按 `rules` 列表顺序取第一条。权重分发按请求随机或轮询，不保证粘性会话；如果业务依赖同一用户稳定落在某个版本，得在 Header 或 Cookie 里自己带版本信息。改完配置后可以用 `kubectl get httproute orders-route -n app-a -o yaml` 看 `Accepted` 和 `ResolvedRefs` 两个条件，后端 Service 名字写错时 `ResolvedRefs` 会给出 `BackendNotFound` 等原因。

## 跨命名空间路由与 ReferenceGrant

路由跨命名空间引用后端在默认配置下是不允许的：HTTPRoute 在 `app-a`，Service 在 `shared-backend`，必须由后端所在命名空间显式放行。Gateway API 用 `ReferenceGrant` 表达这种同意关系，和 Ingress 那种通过注解到处放权相比清晰很多。监听器的 `allowedRoutes` 和后端的 `ReferenceGrant` 是两道独立检查，前者管 Route 能不能挂到 Gateway，后者管 Route 能不能引用别处的 Service。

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

这份授权只针对 `app-a` 的 HTTPRoute 访问指定 Service，粒度可控；省略 `to.name` 会放行该命名空间下同类型的所有 Service，生产里最好写到具体名称。Gateway 引用 TLS 证书 Secret 遵循同样的边界：默认要求与 Gateway 处于同一命名空间，如果证书集中在独立命名空间管理，可以在 Secret 所在命名空间创建 `ReferenceGrant`（`from` 指定 `Gateway`，`to` 指定 `Secret`）显式授权跨命名空间引用。

## 实现差异与迁移取舍

先看实现差异。Gateway API 用 conformance 测试划分了 core、extended 等能力级别，基础路径、Header 精确匹配在多数实现里都支持，但方法匹配、查询参数匹配、正则路径、请求镜像、URL 重写等属于 extended 或实现相关能力，不同控制器支持程度不同。选型前要看目标控制器的 conformance 报告，不要假设所有特性都有。

CRD 版本和 channel 也要留意。项目提供 standard 和 experimental 两个发布通道（v1.1 的会话保持、客户端证书校验等新特性还在 experimental），生产集群只装 standard 通道更稳妥，并确认控制器支持的 Gateway API 版本与 CRD 版本匹配。升级 CRD 时新旧版本可能同时服务一段时间，先看控制器升级说明再动集群。

从 Ingress 迁移不要一步切死。很多控制器支持同时监听 Ingress 和 Gateway API 资源，可以先用独立测试域名或灰度子域验证路由、证书、超时行为，确认一致后再切 DNS，旧资源保留一个观察周期。迁移中还要注意 `status.addresses` 的地址是否已经分配、status conditions 里的 `observedGeneration` 是否追上最新配置，否则改了 YAML 以为生效，控制器可能还没处理。

Gateway API 在 2024 年已经可以承接大部分南北向 HTTP 流量，v1.1 把 Service Mesh 支持（GAMMA）也放进了 Standard 通道，不过各控制器对网格场景的实现进度并不一致，不能只看规范就假定能力齐全。实际选择时，单团队小规模场景继续用 Ingress 没问题；需要多团队自助、渐进式发布和跨命名空间治理时，Gateway API 的职责拆分才划算。

## 参考文档

- [Gateway API — API Overview](https://gateway-api.sigs.k8s.io/docs/concepts/api-overview/)
- [Gateway API — Traffic Matching](https://gateway-api.sigs.k8s.io/docs/concepts/traffic-matching/)
- [Gateway API — Cross-Namespace Routing](https://gateway-api.sigs.k8s.io/guides/user-guides/multiple-ns/)
- [Gateway API — HTTP Traffic Splitting](https://gateway-api.sigs.k8s.io/guides/user-guides/traffic-splitting/)
- [Kubernetes Blog — Gateway API v1.1: Service Mesh, GRPCRoute, and More](https://kubernetes.io/blog/2024/05/09/gateway-api-v1-1/)
