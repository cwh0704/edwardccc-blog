---
title: "Kubernetes 网络：CNI、Service 与 Ingress"
date: 2022-08-21 14:50:00
description: "梳理 Kubernetes 中从 Pod 网络、CNI 插件到 Service 转发和 Ingress 七层路由的完整请求链路，结合配置示例与排错命令总结 DNS、MTU、kube-proxy、网络策略和抓包定位等常见坑点。"
categories:
  - 云原生
tags:
  - Kubernetes
  - 网络
cover: /img/covers/kubernetes-network-cni-service-ingress.svg
---

一个 Pod 里访问同命名空间的 `http://order-svc:8080/health` 偶发超时，直接 `curl` 后端 Pod IP 却一直正常；把 Pod 调度到另一台节点，现象又消失了。Kubernetes 网络把 Pod、CNI、kube-proxy、CoreDNS 和 Ingress 串成一条链，任何一环配置不一致都可能表现为"偶发超时"。要查清楚，得先知道一个请求从发出到返回经过了哪些地方。

<!-- more -->

## Pod 网络与 CNI

Kubernetes 对 Pod 网络的要求很明确：每个 Pod 有独立 IP；Pod 之间、Pod 与节点之间可以直接通信，不需要 NAT；Pod 看到的自己的 IP 和其他组件看到的一致。这个模型由 CNI 插件实现，kubelet 通过容器运行时（1.24 起移除 dockershim，普遍是 containerd）在创建 Pod sandbox 时调用 `/etc/cni/net.d/` 下的 CNI 配置，由插件完成 veth 创建、IP 分配和路由下发。

常见 CNI 的实现方式决定了排错重点：

- **Flannel**：默认 VXLAN overlay，每节点一个 Pod 网段，跨节点流量封装在 UDP 8472 中；简单好装，但不支持 NetworkPolicy。`host-gw` 模式靠二层直连路由，性能更好但要求节点在同一二层网络。
- **Calico**：三层路由方案，可用 BGP 与物理网络交换路由，或使用 IPIP tunnel；支持完整的 NetworkPolicy，大规模时要注意路由表规模和 BIRD 配置。
- **Cilium**：基于 eBPF 做转发、负载均衡和策略，能替换部分 kube-proxy 功能，2022 年在生产上逐步增多，但对内核版本和运维能力要求更高。

overlay 带来一个经典问题：**MTU**。VXLAN 封装有额外头部，若节点网卡是 1500，Pod 网络 MTU 通常要下调（例如 1450），IPIP 也要减去封装开销。小包正常、大包或 TLS 握手卡住，往往是 MTU 没对齐：`ping -M do -s 1472 <pod-ip>` 从不同节点测试，一步步减小包长就能定位。排查时先 `kubectl get pod -o wide` 确认节点和 Pod IP，再进入 Pod 看 `ip link`、`ip route`，用临时 debug Pod 在源、目标两侧分别测同节点与跨节点路径。

## Service 与 kube-proxy

Service 的 ClusterIP 是虚拟地址，不配置在任何网卡上，由每个节点的 kube-proxy 监听 Service、EndpointSlice 变化并写入数据面规则。默认 iptables 模式下，请求访问 `ClusterIP:Port` 先命中 `KUBE-SERVICES` 链，再 DNAT 到某个就绪 Pod 的 IP:Port，连接跟踪表记录映射关系，回包时反向转换；规则里用概率分布实现负载均衡。Pod 规模大、Service 多时，iptables 规则线性匹配和频繁刷新会成为瓶颈，节点多时通常切到 IPVS 模式，用内核哈希表做转发，支持更多调度算法。

几个容易搞混的点：

- **Endpoints/EndpointSlice 为空**，Service 一定不通。先看 `kubectl get endpointslice -l kubernetes.io/service-name=<svc>`，检查标签选择器是否匹配、Pod 是否 Ready、Service 的 `targetPort` 是否和容器端口一致。
- **Endpoints 与 EndpointSlice**：Kubernetes 1.21 起 EndpointSlice 成为默认后端（GA），切分结果避免单个 Endpoints 对象过大；排查时要看 EndpointSlice 而不是只盯着旧的 `kubectl get endpoints`。
- **NodePort 与外部访问**：外部流量打到任意节点的 NodePort，再由 kube-proxy 转发到 Pod，默认可能多一跳；`externalTrafficPolicy: Local` 保留源 IP 且避免二次转发，但节点间负载可能不均。
- **Headless Service**：`clusterIP: None` 不做虚拟 IP 转发，CoreDNS 直接返回 Pod IP，常用于 StatefulSet 的有状态服务发现。
- **DNS**：Pod 的 `/etc/resolv.conf` 默认带 `search` 域和 `ndots:5`，短域名会依次尝试补全搜索域；CoreDNS 故障或 UDP 53 的 conntrack 竞态会导致间歇性 5 秒 DNS 超时，可以考虑 NodeLocal DNSCache 缓解。

## Ingress 与完整请求链路

Ingress 本身只是七层路由规则（域名、路径、TLS），真正干活的是 Ingress Controller。以常见的 ingress-nginx 为例，Controller 以 Pod 形式运行（常以 DaemonSet + hostNetwork 或前端挂 LoadBalancer 暴露），监听 Ingress、Service 和 EndpointSlice，动态生成 nginx 配置并 reload。外部请求路径大致是：

```text
客户端 -> 云负载均衡 / NodePort -> Ingress Controller Pod
       -> nginx 根据 Host/Path 选择 Service
       -> 默认直接转发到后端 Pod IP:Port（由 EndpointSlice 解析，绕过 kube-proxy）
       -> 后端 Pod
```

下面是一个通过 Ingress 暴露服务的示例，`networking.k8s.io/v1` 要求 `pathType` 必填：

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: order-api
  namespace: prod
  annotations:
    nginx.ingress.kubernetes.io/proxy-body-size: "10m"
    nginx.ingress.kubernetes.io/proxy-read-timeout: "30"
spec:
  ingressClassName: nginx
  tls:
    - hosts: ["api.example.com"]
      secretName: api-tls
  rules:
    - host: api.example.com
      http:
        paths:
          - path: /orders
            pathType: Prefix
            backend:
              service:
                name: order-svc
                port:
                  number: 8080
```

ingress-nginx 默认按 EndpointSlice 直接把请求发给 Pod IP，不经过 kube-proxy 的 ClusterIP 转发，所以 Service 上的一些特性行为可能和集群内调用不同；反之，如果开启了 `service-upstream` 注解，流量会先走 ClusterIP，再由 kube-proxy 转发。排错时先确认 Controller 的转发模式。

## NetworkPolicy 与排错清单

NetworkPolicy 由 CNI 执行，Flannel 不支持，Calico/Cilium 支持。策略默认允许所有流量，一旦对某个 Pod 选定了 ingress/egress 策略，未明确允许的流量就会被拒绝。常见坑是只配了 ingress 策略忘了放行 DNS egress，结果 Pod 无法解析任何域名；另外策略里的端口要按容器端口匹配，命名端口需要与容器 `ports[].name` 一致。

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: order-api-allow
  namespace: prod
spec:
  podSelector:
    matchLabels:
      app: order-api
  policyTypes: ["Ingress", "Egress"]
  ingress:
    - from:
        - podSelector:
            matchLabels:
              app: gateway
      ports:
        - protocol: TCP
          port: 8080
  egress:
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: kube-system
      ports:
        - protocol: UDP
          port: 53
```

一次完整的排查顺序我会按层走：

1. **DNS 与服务发现**：在 debug Pod 中 `nslookup order-svc`，确认解析到 ClusterIP；失败先查 CoreDNS 和 NetworkPolicy。
2. **Service 后端**：`kubectl get endpointslice`、`kubectl describe svc`，空后端或端口错配是最高频原因。
3. **集群内直连**：分别测同节点、跨节点访问 Pod IP，区分是应用问题、CNI 路由/MTU 问题还是 kube-proxy 问题；`kubectl get pods -n kube-system` 检查 CNI 和 kube-proxy 日志。
4. **数据面规则**：iptables 模式查看 `iptables-save -t nat | grep <cluster-ip>`，IPVS 模式看 `ipvsadm -Ln`，确认规则存在且指向正确端点。
5. **Ingress 层**：`kubectl describe ingress` 看事件和 TLS Secret 是否在同命名空间；Controller 日志里找 upstream 连接错误；区分 502（后端连接失败或端口错）、504（超时）、413（body 过大）和 404（Host/Path 规则不匹配）。
6. **抓包**：`tcpdump -i any host <pod-ip> and port <port>`，看 SYN 是否有去无回、是否反复重传，快速判断是丢包、MTU 还是策略拦截。

Kubernetes 网络排错的诀窍不是背命令，而是始终把"Pod 到 Pod 的三层连通"和"Service/Ingress 的虚拟地址转换"分开验证：先证明后端 Pod 直连没问题，再逐层往上查命名解析、转发规则和七层代理，问题通常一两步就能收敛。
