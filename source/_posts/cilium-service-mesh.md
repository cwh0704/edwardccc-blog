---
title: "服务网格的新选择：Cilium Service Mesh"
date: 2024-09-17 23:12:00
description: "解释 Cilium 基于 eBPF 的数据面、无代理七层策略与流量观测能力，比较代理模式和无代理模式在资源开销、升级影响和功能覆盖上的取舍和适用条件。"
categories:
  - 云原生
tags:
  - Cilium
  - 服务网格
cover: /img/covers/cilium-service-mesh.svg
---

过去提到服务网格，默认方案就是每个 Pod 注入一个 sidecar：Envoy 跟着业务容器一起启动，所有进出流量经过它。这套模式功能完整，但规模上来以后问题也明显：几百个 Pod 就多出几百个代理进程，内存和 CPU 都是实实在在的成本，升级代理版本还要滚动重启业务 Pod。Cilium 给出了另一条路线：用 eBPF 做数据面，在每个节点上部署共享代理，Pod 里不再需要 sidecar。以 Cilium 1.16 为例，把它的工作机制、七层策略、可观测性和选型边界过一遍。

<!-- more -->

## eBPF 数据面：从 iptables 到内核钩子

传统 CNI 加 kube-proxy 的组合依赖 iptables 或 IPVS 做 Service 的 DNAT，规则数量随 Service 数量线性增长，每次更新都要刷整张表。Cilium 把 Service 转发、NAT、连接跟踪和网络策略编译成 eBPF 程序，挂到 tc、XDP、cgroup 等内核钩子上，包在进入协议栈的早期阶段就完成处理。开启 `kubeProxyReplacement` 之后，kube-proxy 可以直接不部署。

另一个收益是 socket 层负载均衡：同节点 Pod 访问 ClusterIP 时，Cilium 在 TCP `connect()` 阶段就把目标地址改写为后端 Pod IP，流量不经过额外的 NAT 环节，延迟和连接跟踪表压力都更小。代价是对内核版本和配置有要求：kube-proxy 替换依赖 socket LB，要求内核至少 4.19.57 或 5.1.16/5.2 以上，生产上通常会用 5.10 LTS 或更新的内核；1.16 还支持把 Envoy 作为独立 DaemonSet 部署，默认对新安装启用，Envoy 与 Cilium agent 的生命周期可以分开管理。安装参数大致是这些：

```yaml
# cilium-values.yaml（示例，字段随版本略有变化）
kubeProxyReplacement: true
k8sServiceHost: "10.0.0.10"   # 控制面 API Server 地址；kubeadm 集群可试 "auto"
k8sServicePort: "6443"
routingMode: tunnel
tunnelProtocol: vxlan
ipam:
  mode: kubernetes
hubble:
  enabled: true
  relay:
    enabled: true
gatewayAPI:
  enabled: true
```

`kubeProxyReplacement=true` 时 Cilium agent 启动会校验内核能力，并需要知道 API Server 地址；`k8sServiceHost` 没配或配错会导致节点启动异常。Cilium 也支持 native routing 和云厂商 ENI 模式，性能更好，但要求节点网络互通、配置好路由同步。测试环境可以先用默认的 VXLAN 隧道验证策略和可观测性，再考虑是否切到 native routing。

## 基于身份的安全策略与七层治理

Cilium 的安全模型以身份为中心：每个 Pod 根据标签生成安全身份，策略里匹配的是标签而不是 IP，Pod 重建换 IP 不影响策略生效。传统 `NetworkPolicy` 只能做到三层四层，Cilium 的 `CiliumNetworkPolicy` 能下推到七层，借助 Envoy 解析 HTTP/gRPC 流量，实现按方法、路径、请求头的细粒度控制。七层规则里的 `method`、`path`、`host` 都是正则表达式，路径默认要求匹配整个 URL 路径，写前缀要像 `/api/v1/orders/.*` 这样显式带上 `.*`。

```yaml
apiVersion: cilium.io/v2
kind: CiliumNetworkPolicy
metadata:
  name: orders-allow-get
  namespace: app-a
spec:
  endpointSelector:
    matchLabels:
      app: orders
  ingress:
    - fromEndpoints:
        - matchLabels:
            app: api-gateway
      toPorts:
        - ports:
            - port: "8080"
              protocol: TCP
          rules:
            http:
              - method: GET
                path: "/api/v1/orders/.*"
```

这条策略只放行网关对订单服务的 GET 请求，连 POST 都会被拒绝，比在应用里写鉴权更靠前，也能防止配置错误导致写接口被误调用。拦截发生在 Envoy 代理层，客户端收到的通常是 HTTP 403，而不是 TCP 超时；只有三层四层的策略丢包才会让连接超时或建立失败。策略写得太窄同样会把正常请求拦掉，上线前可以先放行全部路径观察 Hubble 里的实际 L7 流量，再逐步收紧。

南北向流量上，Cilium 实现了 Gateway API，开启 `gatewayAPI.enabled=true` 后会创建 Cilium 的 GatewayClass，直接创建 `Gateway` 和 `HTTPRoute` 就能按路径、Header 路由和权重切流，省掉额外部署一套 Ingress Controller。前提是开启 kube-proxy replacement 和 L7 代理（`l7Proxy` 默认开启）；Gateway 默认会创建 LoadBalancer 类型的 Service，1.16 也可以把 Envoy 暴露在 host network 上。节点如果没装 iptables 相关模块，默认的 TPROXY 实现可能让 Gateway 连接超时而流量到不了 Envoy，必要时启用 beta 的 `bpf.tproxy`。1.16 支持 Gateway API 1.1，也增加了 GAMMA 的东西向路由支持，但相关资源在具体控制器上的成熟度仍需确认。

2024 年 Cilium 的 mTLS 能力还处在 beta 阶段：它通过节点 agent 之间的带外握手和 SPIFFE/SPIRE 身份体系实现，需要同时开启加密（WireGuard 或 IPsec）才能满足完整的安全模型，且只适用于 Cilium 管理的集群内部，不支持跨集群单一信任域，也还不能当作 Istio mTLS 的等价替代。如果合规要求服务间强制双向认证，需要先确认目标版本的支持状态和密钥轮换方案。另外默认集群是未启用策略即全放行的模式，生产上建议按命名空间逐步从审计过渡到默认拒绝。

## 用 Hubble 看流和策略命中

Hubble 直接从数据面收集流信息，不依赖应用埋点，就能看到每个连接的源、目标、身份、协议、七层请求和策略裁决结果。策略写错导致丢包时，不用再一台台节点抓包：

```bash
# 本地使用 CLI 前先做端口转发：cilium hubble port-forward &

# 查看最近的 HTTP 请求流，确认单行策略是否命中
hubble observe --namespace app-a --protocol http --last 20

# 只看被策略或网络层丢弃的流量，并显示原因
hubble observe --namespace app-a --verdict DROPPED --last 50

# 排查节点与 agent 状态
cilium status --wait
cilium connectivity test
```

常见的排查场景是策略里路径写成了 `/api/v1/order`，少了一个 s：调用方收到 403，应用日志里没有任何请求记录，Hubble 里能看到对应的 HTTP 请求 `DROPPED`，带着 method、URL 和策略名称，很快就能定位。Hubble 还能区分 L4 丢包和 L7 拒绝，看 flow 里有没有 HTTP 字段就知道该改 `endpointSelector` 还是 `http` 规则。Hubble 的 Prometheus 指标需要在 Helm values 里显式配置 `hubble.metrics.enabled`，例如启用 `drop`、`tcp`、`http` 等指标集，默认并不导出所有指标；配置好之后可以把丢包率、DNS 延迟接入现有监控告警。

## Sidecar 与 Sidecarless 怎么选

两种方案会长期并存，取舍集中在资源开销、升级方式、功能覆盖和排障这几项：

| 维度 | Sidecar 网格 | Cilium Sidecarless |
| --- | --- | --- |
| 资源开销 | 每 Pod 一个代理，规模大时明显 | 每节点共享代理，开销小 |
| 升级影响 | 升级代理需重启业务 Pod | 升级节点组件，影响节点上所有 Pod；1.16 起 Envoy 可独立升级 |
| 七层能力 | 方案成熟，认证、Wasm 插件丰富 | 常用 HTTP/gRPC 策略足够，高级能力较少 |
| 东西向互通 | 需显式接入网格命名空间 | CNI 本身即数据面，天然覆盖集群流量 |
| 排障方式 | 代理日志与配置分 Pod 查看 | Hubble 统一流视图，但内核态调试门槛高 |

如果集群已经用 Cilium 作为 CNI，又主要需要东西向 L7 策略、流量可见性和 Gateway API 入口，Cilium 是低改造成本的选择，也少维护一套控制面。但有几点耦合风险要提前想清楚：网络数据面和七层网格绑在一起，Cilium agent 升级出问题会同时影响连通性和业务路由；L7 流量集中到每节点共享的 Envoy，极端场景下会受单节点代理扩展性限制；hostNetwork Pod 和部分外部流量也可能不完全经过 L7 代理。对 Wasm 扩展、JWT 认证、复杂多集群治理有强需求的场景，Istio 的 sidecar 生态仍更成熟，其 ambient 无 sidecar 模式也提供了另一种选择，但需要评估当时的成熟度。上线前先在预发跑通升级与回滚流程，并确认宿主内核、eBPF 限制以及 hostNetwork 等边界场景的行为。

## 参考文档

- [Cilium 1.16 — Network Policy Language](https://docs.cilium.io/en/v1.16/security/policy/language/)
- [Cilium 1.16 — Network Observability with Hubble](https://docs.cilium.io/en/v1.16/observability/hubble/)
- [Cilium 1.16 — Kubernetes Without kube-proxy](https://docs.cilium.io/en/v1.16/network/kubernetes/kubeproxy-free/)
- [Cilium 1.16 — Gateway API Support](https://docs.cilium.io/en/v1.16/network/servicemesh/gateway-api/gateway-api/)
- [Isovalent — Cilium 1.16: High-Performance Networking With Netkit, Gateway API Gamma Support, BGPV2 and More](https://isovalent.com/blog/post/cilium-1-16/)
