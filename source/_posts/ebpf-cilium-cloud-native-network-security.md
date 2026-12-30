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

排查跨命名空间调用超时，常见的一幕是应用日志里只有一句 connection timed out，Hubble 按目的端口过滤后却显示流量的裁决为 DROPPED，源身份显示为 world，和预期的调用方 Pod 对不上。继续追下去，调用方往往是节点上的 hostNetwork 采集组件或者集群外客户端。这个例子能说明，用 Cilium 做网络和安全之前，得先清楚它在哪一层工作、看到的“谁”到底是谁。

Cilium 的数据面参与转发、网络策略与观测，排查需先核对身份模型和策略语义，再检查流量裁决与应用日志。hostNetwork、节点本地组件和集群外客户端应按各自身份来源验证。

<!-- more -->

## 数据面：转发与策略编译进内核钩子

传统 CNI 加 kube-proxy 的组合依赖 iptables 或 IPVS 做 Service 的 DNAT，规则数量随 Service 线性增长，每次变更都要刷新整张表，连接跟踪表也会承受压力。Cilium 换了个思路：把 Service 转发、NAT、连接跟踪和网络策略编译成 eBPF 程序，挂到 tc、XDP、cgroup 等内核钩子上，让数据包在进入协议栈的早期就完成决策。

安全模型以身份为中心：每个 Pod 根据标签生成数值型安全身份（security identity），策略匹配身份，IP 只是附加信息，Pod 重建后 IP 变化不影响策略。节点之间通过隧道或路由交换流量时，身份信息随包携带或在接收端查表还原；hostNetwork、节点本地组件和集群外流量则有 host、remote-node、world 等保留身份，不能按普通 Pod 标签去理解。

开启 `kubeProxyReplacement` 后可以不部署 kube-proxy。同节点 Pod 访问 ClusterIP 时，Cilium 在 socket 的 connect 阶段通过 cgroup 钩子把目标直接改写为后端 Pod IP，省掉一次额外的 NAT 和连接跟踪；跨节点则配合隧道或原生路由、DSR 等模式。代价是它对内核版本、cgroup v2、BPF 文件系统和宿主机配置有要求，旧内核或混合节点镜像上兼容性排查成本不低，生产上要先把节点基线收齐。

## 从三层策略到七层：身份、DNS 与端口

Kubernetes 原生 NetworkPolicy 是白名单叠加模型：没有被任何策略选中的 Pod 默认全部放行；一旦某条策略选中了它，默认拒绝就按方向生效，策略带 ingress 段隔离 ingress，带 egress 段隔离 egress。原生规则只覆盖三层四层，没法按 HTTP 方法或路径限制。CiliumNetworkPolicy 在此基础上支持跨命名空间标签选择器、基于 DNS 名称的出口控制，以及借助节点内嵌 Envoy 实现的七层策略。

这段策略限制管理接口：只允许网关命名空间的 `api-gateway` 以 GET 访问 `/api/v1/` 下路径，并收紧它的 DNS 查询范围：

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
            "k8s:io.kubernetes.pod.namespace": gateway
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
            "k8s:io.kubernetes.pod.namespace": kube-system
            "k8s:k8s-app": kube-dns
      toPorts:
        - ports:
            - port: "53"
              protocol: UDP
            - port: "53"
              protocol: TCP
          rules:
            dns:
              - matchPattern: "*.internal.example.com"
              - matchPattern: "*.*.svc.cluster.local."
    - toEndpoints:
        - matchLabels:
            "k8s:io.kubernetes.pod.namespace": default
            app: metadata
      toPorts:
        - ports:
            - port: "80"
              protocol: TCP
```

这里有几个容易忽略的点。DNS 七层策略启用后，Pod 的 DNS 请求要经过 Cilium 的 DNS proxy，因此必须显式放行到 kube-dns 的 53 端口，UDP 和 TCP 都要考虑。`matchPattern` 只校验查询名，`*.internal.example.com` 匹配子域名，但不匹配根域名本身；Kubernetes 服务名和 search list 补全出来的 FQDN 也要逐一放行，否则解析会直接失败。

DNS 规则只约束查询名，不约束应用随后直连 IP 的行为，要限制域名对应的出口地址还得配合 `toFQDNs` 与相应的 L3 规则。如果只想做 DNS 审计、又不希望第一条策略就把 Pod 切到默认拒绝，可以用 `enableDefaultDeny` 按方向关闭默认拒绝，但 L7 规则本身仍会拦截未匹配流量。

L7 策略依赖每节点共享的 Envoy 代理，策略条数多、连接频繁重建时有额外开销。如果流量是端到端 TLS，代理看不到 HTTP 内容，要么在代理或网关处终止 TLS，要么只能退回 SNI 或四层规则。排查策略是否符合预期时，可以先用审计模式观察哪些流量会被拒绝，再切换为强制模式。

## Hubble 与 Tetragon：观测和运行时防护

Hubble 的数据来自 eBPF 侧采集的流事件，配合协议解析器能给出源身份、目的身份、策略裁决、DNS 查询和 HTTP 响应码。常用命令：

```bash
# 查看被策略拒绝的流量及命中的策略名
hubble observe --namespace platform --verdict DROPPED --print-policy-names --last 50

# 查看 gateway 命名空间最近 200 条 HTTP 流
hubble observe --namespace gateway --protocol http --last 200

# 导出最近 10 分钟仍在缓冲区中的流，用于离线分析
hubble observe --since 10m -o json > hubble-flows.jsonl
```

`--since` 只能返回还在节点缓冲区里的流，长期分析要在 Agent 侧打开 Hubble metrics，把 `hubble_drop_total`（按 `reason` 聚合）和服务依赖拓扑转成指标，再对异常样本做保留；全量流事件写入日志系统的成本很高。策略上线前，结合 Hubble 流事件与已配置规则核对受影响的来源和接口，再按观测结果调整策略；历史流查询不等同于重新执行流量。加密流量下七层字段有限，这一点要提前和业务对齐。

运行时安全是另一条线。Tetragon 用 eBPF 观测进程执行、文件访问和系统调用，并能在内核态直接执行阻断动作，适合发现“Pod 里突然起了一个 shell 去读敏感文件”这类行为。和基于用户态规则引擎的方案相比，它的事件过滤发生点更靠前、开销更低，但策略语法、内核兼容和调试难度也更高。一个监测读取敏感路径的策略：

```yaml
apiVersion: cilium.io/v1alpha1
kind: TracingPolicy
metadata:
  name: detect-sensitive-file-read
spec:
  kprobes:
    - call: "security_file_permission"
      syscall: false
      return: true
      args:
        - index: 0
          type: "file"
        - index: 1
          type: "int"
      returnArg:
        index: 0
        type: "int"
      returnArgAction: "Post"
      selectors:
        - matchArgs:
            - index: 0
              operator: "Prefix"
              values: ["/etc/shadow", "/var/run/secrets/"]
            - index: 1
              operator: "Equal"
              values: ["4", "6"]   # MAY_READ(4) 与 MAY_READ|MAY_WRITE(6，对应 O_RDWR)
```

注意 `security_file_permission` 的参数 1 是访问掩码，`4` 表示 `MAY_READ`，`6` 表示同时含读写（对应 `O_RDWR`，即 `MAY_READ|MAY_WRITE`）；同时匹配 `4` 和 `6` 能覆盖读写方式打开敏感文件的场景，又能过滤纯写操作带来的噪音。

生产上更常用 `returnArgAction` 在函数返回时记录结果，或者配合 enforcement 动作阻断；阻断前要确认策略不会误伤正常进程，先从观测和告警跑一段时间更稳妥。

## 策略上线前要确认的几件事

hostNetwork Pod、节点本地组件和集群外流量会表现为 host、remote-node 或 world 身份。给这些来源写策略时要显式考虑，不能只按业务 Pod 标签想当然。原生 NetworkPolicy 的模型是白名单叠加：没有默认拒绝策略时，漏写一条规则不等于拒绝。建议按命名空间建立默认拒绝基线，再用具体规则逐条放行，配合审计模式灰度；修改或新增 L7 规则也会改变默认拒绝行为，需要重新验证。

L7 策略适合做服务间的路径和方法级授权，但它不解析请求体、不做身份认证，替代不了应用层的鉴权和输入校验，加密流量下可见性还会进一步下降。另外，Cilium Agent 和 Tetragon 以特权 DaemonSet 运行，镜像升级、RBAC 和 CRD 写权限都要纳入供应链与租户隔离的考虑；如果租户能随意创建或删除 CiliumNetworkPolicy，网络隔离就可能被绕过。

可观测性同样要控量。流事件是节点本地环形缓冲，上线前要估算事件量、采样策略和保留周期；拒绝原因和依赖拓扑指标通常比全量流日志更有性价比。

Cilium 将转发、策略执行和流观测关联到同一数据面，排查可对照身份、规则和流事件。组件部署与规则刷新开销仍需在目标环境测量；策略语义、身份边界及加密流量的可见性按业务逐项验证。

## 参考文档

- [Cilium 文档 — Network Policy Language](https://docs.cilium.io/en/stable/security/policy/language/)
- [Cilium 文档 — Network Observability with Hubble](https://docs.cilium.io/en/stable/observability/hubble/)
- [Cilium 文档 — eBPF Datapath](https://docs.cilium.io/en/stable/network/ebpf/)
- [Tetragon 文档 — Tracing Policy](https://tetragon.io/docs/concepts/tracing-policy/)
- [Isovalent Blog — Cilium 1.14: Mutual Authentication, Service Mesh and More](https://isovalent.com/blog/post/cilium-release-114/)
