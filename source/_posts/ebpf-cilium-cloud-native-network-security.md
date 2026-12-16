---
title: "eBPF + Cilium：云原生网络与安全"
date: 2026-08-23 20:53:00
description: "从 Cilium 的 eBPF 数据面与身份模型讲起，梳理 NetworkPolicy、七层策略、DNS 出口控制和 Hubble 观测的配合方式，并总结了内核兼容、策略复杂度与运行时安全的边界。"
categories:
  - 云原生
tags:
  - eBPF
  - Cilium
cover: /img/covers/ebpf-cilium-cloud-native-network-security.svg
---

一次跨命名空间调用超时，应用日志里只有一句 connection timed out。我在 Hubble 里按目的端口过滤，看到流量的策略裁决是 DENIED，但源身份显示为 world，而不是我认为的调用方 Pod——因为那个调用来自节点上的 hostNetwork 采集组件。这个细节让我把 Cilium 的身份模型、策略语义和可观测性重新梳理了一遍：eBPF 能做的事情很多，但前提是理解它在哪一层工作、看到的“谁”到底是谁。

下面基于一套本地测试集群的记录，讨论 Cilium 数据面、NetworkPolicy、七层策略与 Hubble 的配合，以及 eBPF 在可观测性和安全上的真实边界。

<!-- more -->

## 数据面：把转发与策略编译进内核钩子

传统 CNI 加 kube-proxy 的组合依赖 iptables 或 IPVS 实现 Service 的 DNAT。规则随 Service 数量线性增长，每次 Service 变更都要刷新整张表，连接跟踪表也会承受压力。Cilium 换了一个思路：把 Service 转发、NAT、连接跟踪和网络策略编译成 eBPF 程序，挂到 tc、XDP、cgroup 等内核钩子上，让数据包在进入协议栈的早期就完成决策。

Cilium 的安全模型以身份为中心。每个 Pod 根据标签生成一个数值型安全身份（security identity），策略里匹配的是身份而不是 IP 地址；Pod 重建后 IP 变化不影响策略。节点之间通过隧道或路由交换流量时，身份信息也会随包传递或在接收端查表还原。

开启 kubeProxyReplacement 后可以不部署 kube-proxy。同节点 Pod 访问 ClusterIP 时，Cilium 在 socket 的 connect 阶段就把目标改写为后端 Pod IP，省掉一次额外的 NAT 和连接跟踪。代价是它对内核版本、cgroup 版本和宿主机配置有要求，本地测试我用 5.15 内核和 cgroup v2，生产上一般会更谨慎地评估节点镜像。

## 从三层策略到七层：身份、DNS 与端口

Kubernetes 原生 NetworkPolicy 是白名单叠加模型：没有被任何策略选中的 Pod 默认全部放行；规则只覆盖三层四层，无法按 HTTP 方法或路径限制。Cilium 的 CiliumNetworkPolicy 在此基础上做了几件事：支持跨命名空间的标签选择器、基于 DNS 名称的出口控制，以及借助节点内嵌 Envoy 实现的七层策略。

下面这段策略是一个管理接口的典型配置：只允许网关命名空间的 api-gateway 以 GET 访问 /api/v1/ 下路径，同时把 DNS 查询限制在内部域名。

```yaml
apiVersion: cilium.io/v2
kind: CiliumNetworkPolicy
metadata:
  name: admin-api-policy
  namespace: platform
spec:
  endpointSelector:
    matchLabels:
      app: admin-api
  ingress:
    - fromEndpoints:
        - matchLabels:
            k8s:io.kubernetes.pod.namespace: gateway
            app: api-gateway
      toPorts:
        - ports:
            - port: "8080"
              protocol: TCP
          rules:
            http:
              - method: GET
                path: "/api/v1/.*"
  egress:
    - toEndpoints:
        - matchLabels:
            k8s:io.kubernetes.pod.namespace: kube-system
            k8s-app: kube-dns
      toPorts:
        - ports:
            - port: "53"
              protocol: UDP
          rules:
            dns:
              - matchPattern: "*.internal.example.com"
    - toEndpoints:
        - matchLabels:
            app: metadata
      toPorts:
        - ports:
            - port: "80"
              protocol: TCP
```

这里有两个容易忽略的点。第一，DNS 策略启用后，Pod 的 DNS 请求要经过 Cilium 的 DNS proxy，因此必须显式放行到 kube-dns 的 UDP 53，否则服务解析会失败；同时要理解 matchPattern 只校验查询名，应用如果自己缓存了解析结果，后续直连 IP 的行为不会受 DNS 规则约束。第二，L7 策略依赖每节点共享的 Envoy 代理，策略数量多、连接频繁重建时会有额外开销；如果流量是端到端 TLS，代理看不到 HTTP 内容，要么在代理处终止 TLS，要么只能退回到 SNI 或四层规则。

排查策略是否符合预期时，可以先用审计模式观察哪些流量会被拒绝，再切换为强制模式；也可以在本地用流日志反推需要放行的规则。

```bash
# 查看被策略拒绝的流量（示例命名空间）
hubble observe --namespace platform --verdict DROPPED --last 50

# 查看 gateway 命名空间最近 200 条 HTTP 流及其状态码
hubble observe --namespace gateway --protocol http --last 200

# 导出最近 10 分钟全部流，用于离线分析策略命中情况
hubble observe --since 10m -o json > hubble-flows.jsonl
```

## Hubble 与运行时安全：看得见与看得住

Hubble 的数据来自 eBPF 侧采集的流事件，配合协议解析器能给出来源身份、目的身份、策略裁决、DNS 查询和 HTTP 响应码。它的价值不只是排障，还能在策略上线前回答“如果强制这条规则，谁会挂”。需要注意，Hubble 的七层字段同样依赖代理或解析器，流量加密时信息有限；把所有原始流事件长期写入日志系统成本很高，通常会先聚合为服务依赖图和拒绝原因指标，再对异常样本做保留。

运行时安全是另一条线。Cilium 生态里的 Tetragon 用 eBPF 观测进程执行、文件访问和系统调用，并能在内核里直接执行阻断动作，适合发现“Pod 里突然起了一个 shell 脚本去读敏感文件”这类行为。它和 Falco 的区别在于事件过滤发生的位置：内核态过滤开销更低，但策略语法、内核兼容和调试难度也更高。下面是一个示意性的检测策略：

```yaml
apiVersion: cilium.io/v1alpha1
kind: TracingPolicy
metadata:
  name: detect-sensitive-file-read
spec:
  kprobes:
    - call: "security_file_permission"
      syscall: false
      args:
        - index: 0
          type: "file"
      selectors:
        - matchArgs:
            - index: 0
              operator: "Prefix"
              values: ["/etc/shadow", "/var/run/secrets/"]
          matchActions:
            - action: Post
```

## 边界与踩坑清单

- **身份不是万能的**：hostNetwork Pod、节点本地组件和集群外流量会表现为 host、remote-node 或 world 身份。给这些来源写策略时要显式考虑，不能只按业务 Pod 标签想当然。
- **策略是白名单叠加**：没有默认拒绝策略时，漏写一条规则不等于拒绝；建议按命名空间建立默认拒绝基线，再用具体规则逐条放行，并配合审计模式灰度。
- **eBPF 不是 WAF**：L7 策略适合做服务间的路径与方法级授权，但不做请求体解析、不做身份认证，也替代不了应用层的鉴权和输入校验。加密流量下它的可见性还会进一步下降。
- **组件自身是特权面**：Cilium Agent 和 Tetragon 以特权 DaemonSet 运行，镜像升级、RBAC 和 CRD 写权限都要纳入供应链与租户隔离考虑。如果租户能随意创建 CiliumNetworkPolicy 或删除策略，网络隔离就可能被绕过。
- **可观测性要控量**：本地测试集群一天就能产生可观的流事件；上线前先估算事件量、采样策略和保留周期，拒绝原因和依赖拓扑指标通常比全量流日志更有性价比。

我的结论是：Cilium 用 eBPF 把网络转发、策略执行和流观测收敛到了同一个数据面，减少了组件数量和规则刷新成本，也让排障证据更直接。但它带来的是更强的底层能力，而不是更少的设计责任——策略语义、身份边界和加密流量的可见性，仍然需要按业务逐一确认。
