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

每个 Pod 带一个代理，网络策略与发布动作容易一起耦合到应用生命周期。Cilium 把三四层转发交给 eBPF，七层解析交给节点上的 Envoy，不要求每个业务 Pod 注入 sidecar。少了进程数量，仍需检查共享代理容量、节点故障范围和身份策略是否正确。以 Cilium 1.16.0 的隔离实验说明这些边界。

<!-- more -->

## 数据面分工与节点故障范围

### eBPF 不承担所有七层解析

eBPF 程序参与连接跟踪、Service 后端选择和网络策略执行，身份与地址映射保存在内核数据结构中。HTTP 方法和路径需要 Envoy 解析，匹配七层规则的流量会被重定向到代理。没有 sidecar 只改变代理部署位置，不能据此认为 HTTP 请求完全不经过用户态。

安全身份由标签表达，Pod 换地址后可以继续匹配相同策略。标签也成为权限输入，能够修改工作负载标签的人可能改变其网络权限。应用团队的部署权限、策略管理权限和命名空间边界需要一起检查，身份策略无法替代业务鉴权，更不能把网络身份等同于已登录用户。

节点共享代理将故障范围从单个业务 Pod 扩大到节点上的相关流量。升级 Envoy 可以减少业务 Pod 重启，但 agent、内核程序与代理版本仍需兼容。资源规划应按并发连接、七层请求量与规则数量测量，不能用代理数量减少直接推导固定比例的内存收益。

| 路径 | 执行组件 | 检查重点 |
| --- | --- | --- |
| 三四层转发与策略 | eBPF 与 agent | 内核能力、身份映射、丢包原因 |
| HTTP 方法与路径 | 节点 Envoy | 代理容量、规则编译、七层拒绝 |
| 流量观测 | Hubble 与 Relay | 缓冲、采集范围、Relay 就绪 |
| API 对象调和 | operator 与 agent | CRD、权限、配置版本 |

## 安装一个不混用 CNI 的实验环境

实验要求 Linux 内核具备 Cilium 所需功能，建议采用五点十或更新的受支持内核；Docker、kind 0.24.0、kubectl 1.30 和 Helm 3.15 已安装。节点镜像固定 Kubernetes 1.30.3。只创建 `mesh-lab`，不在已有集群上替换 CNI，也不向业务集群安装共享资源。

关闭 kind 默认 CNI 与 kube-proxy，再安装 Cilium。API 地址取 kind 网络内的控制面地址，避免在没有 Service 转发时依赖 Kubernetes 的虚拟入口。Hubble Relay 是额外组件，启用观测会消耗资源，实验只部署一个 operator 副本，不能当成生产高可用配置。

```bash
set -eu
cat > mesh-kind.yaml <<'YAML'
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
networking:
  disableDefaultCNI: true
  kubeProxyMode: none
nodes:
  - role: control-plane
  - role: worker
YAML
kind create cluster --name mesh-lab --image kindest/node:v1.30.3 --config mesh-kind.yaml
API_IP=$(docker inspect mesh-lab-control-plane --format '{{(index .NetworkSettings.Networks "kind").IPAddress}}')
helm repo add cilium https://helm.cilium.io/
helm repo update cilium
helm install cilium cilium/cilium --version 1.16.0 -n kube-system \
  --set kubeProxyReplacement=true --set k8sServiceHost="$API_IP" \
  --set k8sServicePort=6443 --set ipam.mode=kubernetes \
  --set routingMode=tunnel --set tunnelProtocol=vxlan \
  --set operator.replicas=1 --set envoy.enabled=true \
  --set hubble.enabled=true --set hubble.relay.enabled=true
kubectl -n kube-system rollout status daemonset/cilium --timeout=180s
kubectl -n kube-system rollout status daemonset/cilium-envoy --timeout=180s
kubectl -n kube-system rollout status deployment/hubble-relay --timeout=180s
kubectl wait --for=condition=Established crd/ciliumnetworkpolicies.cilium.io --timeout=90s
kubectl wait --for=condition=Ready nodes --all --timeout=180s
```

安装需要集群管理员权限，agent 需要访问宿主网络与内核相关设施。业务容器不应获得相同权限。API 地址错误、内核模块缺失或镜像无法拉取，都可能让节点保持未就绪；此时先恢复基础网络，不能继续把策略拒绝与网络不可达混在一起测试。

## 用一条七层策略观察身份与方法

### 规则命中需要三层条件同时成立

保存完整资源为 `mesh-policy.yaml`。HTTP 回显服务监听八千零八十端口，读写请求都能返回成功，便于把代理拒绝与应用返回区分开。探针只检查本服务，不引用数据库等外部依赖；业务 Pod 不挂载 API 令牌，限制资源并以普通用户运行。

```yaml
apiVersion: v1
kind: Namespace
metadata: {name: mesh-app}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: orders, namespace: mesh-app}
spec:
  replicas: 1
  selector:
    matchLabels: {app: orders}
  template:
    metadata:
      labels: {app: orders}
    spec:
      restartPolicy: Always
      automountServiceAccountToken: false
      securityContext: {runAsNonRoot: true, runAsUser: 1000}
      containers:
        - name: orders
          image: hashicorp/http-echo:1.0.0
          args: ["-listen=:8080", "-text=orders"]
          ports: [{name: http, containerPort: 8080}]
          securityContext:
            allowPrivilegeEscalation: false
            capabilities: {drop: [ALL]}
          readinessProbe:
            httpGet: {path: /api/orders/health, port: http}
            periodSeconds: 5
          livenessProbe:
            tcpSocket: {port: http}
            initialDelaySeconds: 10
          resources:
            requests: {cpu: 100m, memory: 64Mi}
            limits: {cpu: 500m, memory: 128Mi}
---
apiVersion: v1
kind: Service
metadata: {name: orders, namespace: mesh-app}
spec:
  selector: {app: orders}
  ports: [{port: 8080, targetPort: http}]
---
apiVersion: cilium.io/v2
kind: CiliumNetworkPolicy
metadata: {name: orders-get-only, namespace: mesh-app}
spec:
  endpointSelector:
    matchLabels: {app: orders}
  ingress:
    - fromEndpoints:
        - matchLabels: {app: api-gateway}
      toPorts:
        - ports: [{port: "8080", protocol: TCP}]
          rules:
            http:
              - {method: GET, path: "/api/orders/.*"}
```

目的标签、来源身份、端口与七层规则共同决定能否访问。此规则选中的目标会进入相应方向的策略约束，未选中的 Pod 不会因此自动隔离。其他允许策略可能与它叠加，上线前需要查看有效策略集合，不能只阅读这一份文件就断言所有写接口已经禁止。

路径字段采用正则匹配，子路径需显式表达。规则允许指定前缀中的 GET，但没有放行 POST，也没有覆盖另一个命名空间的任意调用者。三四层拒绝常表现为连接失败或超时，七层代理拒绝可返回四百零三；不同失败形态帮助区分身份、端口与 HTTP 规则问题。

## 验证放行、拒绝与策略回退

### 应用日志缺失时检查代理裁决

客户端是一次性独立 Pod，明确使用 `Never`，在实验命名空间中带上允许的来源标签。命令等待服务可用后比较 GET 与 POST，再删除实验策略验证行为恢复。删除策略只适合这个隔离沙箱；生产回退应恢复上一份已审核规则，避免扩大权限。

```bash
set -eu
kubectl apply -f mesh-policy.yaml
kubectl -n mesh-app rollout status deployment/orders --timeout=120s
kubectl -n mesh-app run caller --image=curlimages/curl:8.9.1 \
  --labels=app=api-gateway --restart=Never --command -- sleep 600
kubectl -n mesh-app wait --for=condition=Ready pod/caller --timeout=90s
kubectl -n mesh-app get deployment orders -o jsonpath='ready={.status.readyReplicas}{"\n"}'
kubectl -n mesh-app exec caller -- curl -sS -o /dev/null -w 'GET=%{http_code}\n' http://orders:8080/api/orders/7
kubectl -n mesh-app exec caller -- curl -sS -o /dev/null -w 'POST=%{http_code}\n' -X POST http://orders:8080/api/orders/7
kubectl -n kube-system exec daemonset/cilium -- cilium-dbg status
kubectl -n mesh-app delete ciliumnetworkpolicy orders-get-only
kubectl -n mesh-app exec caller -- curl -sS -o /dev/null -w 'rollback_POST=%{http_code}\n' -X POST http://orders:8080/api/orders/7
kind delete cluster --name mesh-lab
```

本地测试环境预期输出，未执行真实 Kubernetes 或网格实验。策略分发是异步的，删除后需要等 agent 收敛再重试请求；一条立即发出的请求仍可能命中旧策略。检查状态与持续探测，不把单次请求成功当成全部节点已经更新。

```text
ready=1
GET=200
POST=403
Cilium: OK
Hubble: Ok
rollback_POST=200
```

Hubble 的七层事件需要流量经过七层代理，不能保证所有 HTTP 流量都有路径字段。Relay 故障会影响集中查询，不等于网络转发停止；事件缓冲也可能丢失历史流。排查时结合 agent 状态、应用日志和代理裁决，缺少观测记录不能证明请求没有发生。

监控指标集需要明确启用，不能把 Relay 就绪等同于所有 Prometheus 指标已导出。较大的七层规则集、长连接与连接突发可能先耗尽 Envoy 容量，CPU 与内存应分组件观察。策略上线前保留原配置，并验证拒绝范围与回退后的允许范围。

## 认证、入口与升级的选择边界

### 分发水位与节点容量分别验收

策略提交后，控制器、节点代理与内核状态需要逐步收敛。单个客户端持续成功，可能只覆盖一个节点和一条已有连接；应增加不同节点上的调用方，并验证新连接、域名解析与拒绝请求。发布完成条件需要覆盖目标节点，不能把 API 保存成功当成全网策略已经一致。

七层规则要求代理能解析对应协议。应用自行加密的连接需要核对解密或终止位置，协议识别不提供自动解密能力。普通端口放行也不代表该连接已经接受方法与路径检查，验收时需要区分纯三四层流、被重定向的七层流和不在接管范围内的流量。

连接数量增加会同时消耗代理连接资源、连接跟踪和内核映射容量，瓶颈不只在业务容器。节点代理过载可能让同节点的多个服务一起抖动，业务副本增加却未必分散这部分压力。应检查副本所在节点、代理资源用量与拒绝原因，再决定扩应用还是增加节点容量。

观测数据也包含敏感信息，路径、请求参数与域名可能暴露业务标识。集中查询权限、保留时间与导出范围需要限制，排错只保留必要字段。拒绝事件用于定位策略命中情况；观测为空时，应核对采集范围、缓冲状态与查询通道，并结合请求验证隔离效果。

Gateway API 入口还需要安装对应 CRD，并启用实现所要求的 NodePort 或 kube-proxy replacement 与七层代理。默认 LoadBalancer 暴露方式依赖外部地址分配，宿主网络模式则占用节点端口。入口能力不应仅凭 CRD 存在判断，仍需检查控制器和资源 conditions。

Cilium 的双向认证能力处于 beta，需要 SPIFFE 身份设施，认证握手与数据加密分工不同。它不能直接替代完整的服务间加密方案，也不能把集群内认证能力推导到外部客户端或多集群统一信任域。合规要求应逐项核对身份、加密、轮换与故障降级。

已经采用 Cilium 且主要需要常见七层策略的集群，可以减少重复数据面。需要复杂代理扩展、认证插件或不同网络故障域隔离时，要比较其他网格方案。升级先在少量节点验证连通性与策略，再扩大范围；CNI 故障时业务发布回滚无效，必须准备网络组件自身的恢复路径。

## 参考文档

- [Cilium 1.16.0 — Network Policy Language](https://github.com/cilium/cilium/blob/v1.16.0/Documentation/security/policy/language.rst)
- [Cilium 1.16.0 — Setting up Hubble Observability](https://github.com/cilium/cilium/blob/v1.16.0/Documentation/gettingstarted/hubble_setup.rst)
- [Cilium 1.16.0 — Kubernetes Without kube-proxy](https://github.com/cilium/cilium/blob/v1.16.0/Documentation/network/kubernetes/kubeproxy-free.rst)
- [Cilium 1.16.0 — Gateway API Support](https://github.com/cilium/cilium/blob/v1.16.0/Documentation/network/servicemesh/gateway-api/gateway-api.rst)
- [Isovalent — Cilium 1.16: High-Performance Networking With Netkit, Gateway API Gamma Support, BGPV2 and More](https://isovalent.com/blog/post/cilium-1-16/)
