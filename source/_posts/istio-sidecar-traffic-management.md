---
title: "服务网格 Istio 初探：Sidecar 与流量治理"
date: 2020-12-12 21:10:00
description: "从 Envoy Sidecar 流量劫持与 istiod 控制面讲起，结合 VirtualService、DestinationRule 和 PeerAuthentication 示例，演示切流、重试熔断、mTLS 与排障。"
categories:
  - 云原生
tags:
  - Istio
  - 服务网格
cover: /img/covers/istio-sidecar-traffic-management.svg
---

给测试命名空间打开自动注入后，`kubectl get pods` 里每个业务 Pod 都变成了 2/2，一次本地 `curl` 的耗时多了几毫秒；访问集群外数据库的连接也会先被 iptables 重定向进 Envoy，再按原始目标地址转发出去。服务网格常被描述成“无侵入”，但流量到底怎么被劫持、经过几层代理、哪些场景会失效，部署前必须心里有数。

<!-- more -->

## Sidecar 是怎么接管流量的

在 Istio 1.6/1.7 这套版本里，控制面已经合并为单一的 `istiod`：它把流量配置通过 xDS 下发给数据面的 Envoy，同时承担证书签发与分发、Sidecar 注入等职责。回顾版本变化：Istio 1.5 引入 `istiod`，把 Pilot、Citadel、Galley 和 sidecar injector 的功能收拢到一起，并弃用 Mixer，遥测改由 Envoy 直接产生；1.6 移除了 Citadel、Galley、sidecar injector 等独立部署，正式完成合并；Mixer 相关功能一直保留到 1.7 的维护期，到 1.8 才被彻底移除。数据面则是每个业务 Pod 注入的 `istio-proxy` 容器，以及一个在业务容器启动前运行的 `istio-init` 初始化容器。init 容器写入 iptables 规则，把出站 TCP 流量重定向到 Envoy 的 15001 端口，入站流量重定向到 15006 端口，业务进程本身完全不知道代理的存在；Envoy 侧还有 15000 的管理端口和 15021 的就绪探针端口（1.6 起从 15020 改过来）。

所以一次服务间调用实际路径是：调用方应用 → 本机 iptables → 调用方 Envoy →（启用 mTLS 时加密）→ 被调方 Envoy → 本机应用。多出来的两跳代理带来延迟、CPU 和内存开销，也让每个 Pod 需要额外配置 sidecar 的资源 request/limit。好处是治理逻辑从各语言 SDK 里抽离出来：Java、Go、Python 服务不需要各自实现重试、熔断和双向 TLS，改一份 YAML 就能统一生效。

这套机制也有清晰的边界。只对新建的 Pod 生效，已有 Pod 要滚动重建才会注入；缺省的 `istio-init` 方案需要 Pod 有 NET_ADMIN 能力，受限的集群可以改用 CNI 插件。Pod 到 Pod 的流量被拦截，但 Pod 访问集群外地址默认也会走 Envoy 出站，必要时用 `traffic.sidecar.istio.io/excludeOutboundPorts` 排除特定端口（排除后就没有网格侧的 mTLS 和策略）。启动顺序上业务容器和 sidecar 默认并行启动，应用刚起来时出站配置可能还没就绪，应用里的连接超时重试或者让代理先就绪会更稳；Istio 1.7 提供了 `values.global.proxy.holdApplicationUntilProxyStarts` 选项（默认关闭），打开后注入器会把 sidecar 排到容器列表最前并阻塞其他容器启动，直到代理就绪。还有 Job、CronJob 这类一次性 Pod：主容器结束后 sidecar 仍然常驻，Pod 不会进入 Completed，批处理任务通常选择不注入。

## 用 VirtualService 和 DestinationRule 治理流量

Istio 把流量规则拆成两层：`VirtualService` 描述“请求应该去哪”，比如按 Header 匹配、按比例分流、超时和重试；`DestinationRule` 描述“到了目标之后怎么做”，比如子集定义、负载均衡、连接池和异常实例摘除。两者都指向 Kubernetes Service 的逻辑 host，通常要配合业务 Pod 上的 `version` 标签使用：

```yaml
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata:
  name: order-service
spec:
  hosts:
    - order-service
  http:
    - match:
        - headers:
            x-gray-version:
              exact: v2
      route:
        - destination:
            host: order-service
            subset: v2
    - route:
        - destination:
            host: order-service
            subset: v1
          weight: 90
        - destination:
            host: order-service
            subset: v2
          weight: 10
      retries:
        attempts: 2
        perTryTimeout: 300ms
        retryOn: connect-failure,refused-stream,5xx
      timeout: 1s
```

```yaml
apiVersion: networking.istio.io/v1beta1
kind: DestinationRule
metadata:
  name: order-service
spec:
  host: order-service
  trafficPolicy:
    connectionPool:
      tcp:
        maxConnections: 100
      http:
        http1MaxPendingRequests: 50
        maxRequestsPerConnection: 10
    outlierDetection:
      consecutive5xxErrors: 5
      interval: 10s
      baseEjectionTime: 30s
      maxEjectionPercent: 50
  subsets:
    - name: v1
      labels:
        version: v1
    - name: v2
      labels:
        version: v2
```

这份配置实现三件事：带 `x-gray-version: v2` 的请求强制进 v2；其余流量按 90/10 分发；单次尝试 300ms，最多再试 2 次，总超时 1s。DestinationRule 则限制连接数，并在某个实例连续出现 5 次 5xx 后把它摘除 30 秒，最多摘除一半实例，避免异常节点一直吞流量。几个字段的实际语义容易踩坑：`consecutive5xxErrors` 默认就是 5，`interval` 默认 10s，`baseEjectionTime` 默认 30s，而且实际摘除时长会乘以该实例被摘除的次数，反复失败的节点会被越摘越久；`maxEjectionPercent` 默认只有 10%，上面的例子调到了 50%，小集群里要留意它是否会导致异常实例摘除不充分。`minHealthPercent` 默认是 0，如果把它设成非 0，健康实例比例过低时摘除会整体失效，转而把流量发给所有节点。异常摘除只对负载均衡选中的实例生效，单实例服务或者请求根本不经过负载均衡时，它起不到多大约束作用。

几个容易踩的坑直接体现在配置语义里。**重试必须考虑幂等性**：上面的规则会重试 5xx，如果路由里包含非幂等的 POST 下单请求，下游超时但实际已处理时重试就会重复下单；通常只给查询类路由配重试，或者依赖业务幂等键，写入接口宁可快速失败。**超时要有层级**：`timeout` 覆盖所有重试的总时长，而 `perTryTimeout` 是单次尝试上限，下游超时要小于上游给它的超时，否则一层层堆积线程。**host 要写清楚**：同一命名空间里多份 VirtualService 如果都写短名称 `order-service`，合并或冲突时难以判断哪条生效，跨命名空间场景最好写全限定名 `order-service.default.svc.cluster.local`。

最受关注的安全能力是双向 TLS。1.5 之后用 `PeerAuthentication` 控制，迁移时先设为 `PERMISSIVE`（同时接受明文和 mTLS 流量），确认所有调用方都注入了 sidecar 后再切到 `STRICT`：

```yaml
apiVersion: security.istio.io/v1beta1
kind: PeerAuthentication
metadata:
  name: default
  namespace: default
spec:
  mtls:
    mode: STRICT
```

不带 selector 的策略会作用到所在命名空间的所有工作负载；放在根命名空间（通常是 `istio-system`）则作用于整个网格。切 STRICT 之前一定要盘点集群外调用方：比如直接访问 Pod 地址的监控采集、运维脚本、未注入网格的 Job，切完会直接连接失败。另外，如果只对某个工作负载配了带 selector 的策略，出站方向的 mTLS 不会自动聚合，需要给调用方补一份 `DestinationRule`，把 `trafficPolicy.tls.mode` 设为 `ISTIO_MUTUAL`。证书由 istiod 通过 SDS 下发和轮换，证书轮换不再需要重启 Envoy，业务不用管，但排查 TLS 握手问题时要在 Envoy 侧看配置和密钥状态，而不是只看应用日志。

## 排障与引入时机

服务网格把问题从“应用日志”转移到了“代理配置”，所以 `istioctl` 是必备工具：

```bash
kubectl label namespace default istio-injection=enabled --overwrite
istioctl analyze -n default
istioctl proxy-status
istioctl proxy-config endpoint order-service-6b8d7f9c9-xxxxx -n default
istioctl proxy-config route order-service-6b8d7f9c9-xxxxx -n default
istioctl proxy-config secret order-service-6b8d7f9c9-xxxxx -n default
```

最常见的现象是 503 或 `upstream connect error`：先看 `proxy-config endpoint` 里对应 subset 有没有健康实例，十有八九是 Pod 标签没对上 `version: v1`，或者 Service 端口没有按约定命名（`http-`、`http2-`、`grpc-`、`tcp-`、`tls-` 前缀，或 Kubernetes 1.18 的 `appProtocol` 字段）导致协议识别错误，也可能是应用没就绪就被打进流量。遇到“配置明明改了却不生效”，用 `istioctl analyze` 查配置冲突，再看 `proxy-config route` 确认下发内容，比反复重启 Pod 靠谱；`proxy-status` 则能看出某个 Envoy 是否没有收到最新配置，也就是所谓的 stale 状态。

还有两个容易被低估的问题。一是重试叠加：网关、网格、应用自身各配一次重试，下游抖动时请求量可能被放大很多倍，应该明确只在一层做重试并设置预算或重试比例上限。二是运维复杂度：Istio 版本更新快，从 1.5 到 1.6 去掉独立控制面组件，1.6 开始提供 `istioctl install` 和粗粒度的金丝雀升级能力，升级前看变更说明和兼容矩阵、用 `istioctl analyze` 做静态检查，比直接原地跨版本升级安全得多。

要不要上 Istio，可以按团队实际情况判断：服务语言栈多、需要统一的 mTLS、流量切分和可观测性，且有人力承担控制面运维，值得从 ingress gateway 加少量核心服务开始小范围试点；如果只是单一语言栈、已有成熟的 Spring Cloud 或 RPC 治理方案，全量替换成网格的成本很可能大于收益。先把 Sidecar 的流量路径和 `istioctl` 排障练熟，再谈全面接入。

## 参考文档

- [Istio 1.7 — Virtual Service](https://istio.io/v1.7/docs/reference/config/networking/virtual-service/)
- [Istio 1.7 — Destination Rule](https://istio.io/v1.7/docs/reference/config/networking/destination-rule/)
- [Istio 1.7 — PeerAuthentication](https://istio.io/v1.7/docs/reference/config/security/peer_authentication/)
- [Istio 1.7 — Traffic Management](https://istio.io/v1.7/docs/concepts/traffic-management/)
- [What's new in Istio 1.6, a quick walkthrough](https://banzaicloud.github.io/blog/istio-1.6/)
