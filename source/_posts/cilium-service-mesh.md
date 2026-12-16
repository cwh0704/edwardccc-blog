---
title: "服务网格的新选择：Cilium Service Mesh"
date: 2024-09-17 23:12:00
description: "解释 Cilium 基于 eBPF 的数据面、无代理七层策略与流量观测能力，比较代理模式和无代理模式在资源开销、升级影响和功能覆盖上的取舍及落地边界。"
categories:
  - 云原生
tags:
  - Cilium
  - 服务网格
cover: /img/covers/cilium-service-mesh.svg
---

过去提到服务网格，默认方案就是每个 Pod 注入一个 sidecar：Envoy 跟着业务容器一起启动，所有进出流量经过它。这套模式功能完整，但规模上来以后问题也明显：几百个 Pod 就多出几百个代理进程，内存和 CPU 都是实实在在的成本，升级代理版本还要滚动重启业务 Pod。Cilium 给出了另一条路线：用 eBPF 做数据面，在每个节点上部署共享代理，sidecar 不再是必需品。

我在测试环境用 Cilium 1.16 搭了一套包含南北向 Gateway 和东西向七层策略的小集群，下面记录它的工作机制和实际感受。

<!-- more -->

## eBPF 数据面：从 iptables 到内核钩子

传统 CNI 加 kube-proxy 的组合依赖 iptables 或 IPVS 做 Service 的 DNAT，规则数量随 Service 数量线性增长，每次更新都要刷整张表。Cilium 把 Service 转发、NAT、连接跟踪和网络策略编译成 eBPF 程序，挂到 tc、XDP、cgroup 等内核钩子上，包在进入协议栈的早期阶段就完成处理。开启 `kubeProxyReplacement` 之后，kube-proxy 可以直接不部署。

另一个收益是 socket 层负载均衡：同节点 Pod 访问 ClusterIP 时，Cilium 在 connect 系统调用阶段就把目标地址改写为后端 Pod IP，流量不经过额外的 NAT 环节，延迟和连接跟踪表压力都更小。代价是对内核版本和配置有要求，一般建议 5.10 以上的内核，1.16 版本虽然支持更低的内核，但新特性依赖较新的内核能力。安装参数大致如下：

```yaml
# cilium-values.yaml（示例，可用字段随版本变化）
kubeProxyReplacement: true
routingMode: tunnel
tunnelProtocol: vxlan
ipam:
  mode: kubernetes
hubble:
  enabled: true
  relay:
    enabled: true
```

Cilium 也支持 native routing 和云厂商 ENI 模式，性能更好但要求节点网络互通、配置好路由同步。测试环境我用默认的 VXLAN 隧道，先验证策略和可观测性，再考虑是否切到 native routing。

## 基于身份的安全策略与七层治理

Cilium 的安全模型以身份为中心：每个 Pod 根据标签生成安全身份，策略里匹配的是标签而不是 IP，Pod 重建换 IP 不影响策略生效。传统 `NetworkPolicy` 只能做到三层四层，Cilium 的 `CiliumNetworkPolicy` 可以下推到七层，借助节点上内嵌的 Envoy 解析 HTTP/gRPC 流量，实现按方法、路径、请求头的细粒度控制。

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

这条策略只放行网关对订单服务的 GET 请求，连 POST 都会被拒绝，比在应用里写鉴权更靠前，也能防止配置错误导致写接口被误调用。南北向流量上，Cilium 实现了 Gateway API，`GatewayClass` 指向 Cilium 后可以直接创建 `Gateway` 和 `HTTPRoute`，支持按路径、Header 路由和权重切流，省掉了额外部署一套 Ingress Controller。

需要注意，2024 年 Cilium 的 mTLS 能力还处在 beta 阶段，如果合规要求服务间强制双向认证，需要先确认目标版本的支持状态和密钥轮换方案，不能默认它和 Istio 的 mTLS 一样成熟。另外默认集群是未启用策略即全放行的模式，生产上建议按命名空间逐步从审计过渡到默认拒绝。

## Hubble 与排障体验

eBPF 带来的最大惊喜是 Hubble。它在数据面收集流信息，不依赖应用埋点，就能看到每个连接的源、目标、身份、协议、七层请求和策略裁决结果。策略写错导致丢包时，不用再一台台节点抓包：

```bash
# 查看最近的 HTTP 请求流，确认单行策略是否命中
hubble observe --namespace app-a --protocol http --last 20

# 只看被策略或网络层丢弃的流量，并显示原因
hubble observe --namespace app-a --verdict DROPPED --last 50

# 排查节点与 agent 状态
cilium status --wait
cilium connectivity test
```

有一次本地策略里路径写成了 `/api/v1/order`，少了一个 s，应用侧只看到超时，服务日志没有任何请求记录，Hubble 里直接显示 DROPPED 和策略名称，两分钟就定位了问题。Hubble 还暴露 Prometheus 指标，可以把丢包率、DNS 延迟接入现有监控告警。

## Sidecar 与 Sidecarless 怎么选

两种方案不是谁替代谁，关键看需求：

| 维度 | Sidecar 网格 | Cilium Sidecarless |
| --- | --- | --- |
| 资源开销 | 每 Pod 一个代理，规模大时明显 | 每节点共享代理，开销小 |
| 升级影响 | 升级代理需重启业务 Pod | 升级节点组件，影响节点上所有 Pod |
| 七层能力 | 生态成熟，认证、Wasm 插件丰富 | 常用 HTTP/gRPC 策略足够，高级能力较少 |
| 东西向互通 | 需显式接入网格命名空间 | CNI 本身即数据面，天然覆盖集群流量 |
| 排障方式 | 代理日志与配置分 Pod 查看 | Hubble 统一流视图，但内核态调试门槛高 |

如果集群已经用 Cilium 作为 CNI，又主要需要东西向 L7 策略、流量可见性和 Gateway API 入口，Cilium 是低改造成本的选择，也少维护一套控制面。但要注意耦合风险：网络数据面和七层网格绑在一起，Cilium 升级出问题会同时影响连通性和业务路由；对 Wasm 扩展、JWT 认证、复杂多集群治理有强需求的场景，Istio 的 sidecar 或者其 ambient 模式在当时的生态上仍更稳。落地前一定先在预发跑通升级与回滚流程，并确认宿主内核、eBPF 限制以及 hostNetwork Pod 等边界场景的行为。
