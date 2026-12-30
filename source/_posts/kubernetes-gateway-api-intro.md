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

一个域名由多个团队共享时，证书、监听器和业务路由不宜由同一份资源承载。Gateway API v1.1 将基础设施选择、入口实例与应用路由拆开，还把跨命名空间授权写成可检查的对象。实验使用真实的 Cilium 1.16.0 控制器，验证请求头切流与后端授权，不把安装 CRD 当成网关已经工作。

<!-- more -->

## 资源拆分怎样形成权限边界

### 每次绑定都需要双方同意

GatewayClass 是集群级对象，标识实现入口的控制器；Gateway 描述命名空间内的监听器；HTTPRoute 描述业务匹配与后端。类名存在只能证明对象已保存，`controllerName` 不匹配或控制器没有安装时，资源可能长期无人处理，不能固定假设一定出现某个失败 condition。

平台团队管理 Gateway 与证书，应用团队只管理自己的 Route。监听器的 `allowedRoutes` 限制可以挂载的命名空间，Route 的 `parentRefs` 表示应用愿意绑定哪个入口。两边同时满足才形成路由关系，这比仅凭应用资源引用公共入口更容易控制暴露范围。

跨命名空间后端还需要目标方的 ReferenceGrant，允许挂载入口不等于允许访问任意 Service。命名空间标签同样是权限输入，应由平台维护；如果普通应用账号能改标签，就可能扩大入口挂载范围。网络策略和业务鉴权继续承担各自责任，授权引用本身不建立网络连通性。

| 对象 | 维护者 | 主要检查 |
| --- | --- | --- |
| GatewayClass | 集群管理员 | 控制器名称与 Accepted |
| Gateway | 平台团队 | 监听器、允许挂载范围与 Programmed |
| HTTPRoute | 应用团队 | 匹配、父引用与 ResolvedRefs |
| ReferenceGrant | 后端所有者 | 来源命名空间与目标资源名称 |

## 安装控制器与本地监听器

实验要求 Linux、Docker、kind 0.24.0、kubectl 1.30 和 Helm 3.15，节点固定 Kubernetes 1.30.3。创建独立 `gateway-lab`，关闭默认 CNI 与 kube-proxy，由 Cilium 提供数据面。宿主网络入口监听八千零八十八端口，再映射到宿主回环，避免依赖额外 LoadBalancer 实现。

```bash
set -eu
cat > gateway-kind.yaml <<'YAML'
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
networking:
  disableDefaultCNI: true
  kubeProxyMode: none
nodes:
  - role: control-plane
    extraPortMappings:
      - {containerPort: 8088, hostPort: 18082, listenAddress: "127.0.0.1"}
YAML
kind create cluster --name gateway-lab --image kindest/node:v1.30.3 --config gateway-kind.yaml
kubectl apply -f https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.1.0/standard-install.yaml
kubectl apply -f https://raw.githubusercontent.com/kubernetes-sigs/gateway-api/v1.1.0/config/crd/experimental/gateway.networking.k8s.io_tlsroutes.yaml
kubectl wait --for=condition=Established crd/gateways.gateway.networking.k8s.io --timeout=90s
API_IP=$(docker inspect gateway-lab-control-plane --format '{{(index .NetworkSettings.Networks "kind").IPAddress}}')
helm repo add cilium https://helm.cilium.io/
helm repo update cilium
helm install cilium cilium/cilium --version 1.16.0 -n kube-system \
  --set kubeProxyReplacement=true --set k8sServiceHost="$API_IP" --set k8sServicePort=6443 \
  --set ipam.mode=kubernetes --set operator.replicas=1 --set envoy.enabled=true \
  --set gatewayAPI.enabled=true --set gatewayAPI.hostNetwork.enabled=true
kubectl -n kube-system rollout status daemonset/cilium --timeout=180s
kubectl -n kube-system rollout status daemonset/cilium-envoy --timeout=180s
kubectl wait --for=condition=Ready nodes --all --timeout=180s
kubectl wait --for=condition=Accepted gatewayclass/cilium --timeout=90s
kubectl create namespace gw-infra
kubectl create namespace app-a
kubectl label namespace app-a gateway-access=true
kubectl create namespace shared-backend
for version in v1 v2; do
  kubectl apply -f - <<YAML
apiVersion: apps/v1
kind: Deployment
metadata: {name: orders-${version}, namespace: shared-backend}
spec:
  replicas: 1
  selector:
    matchLabels: {app: orders-${version}}
  template:
    metadata:
      labels: {app: orders-${version}}
    spec:
      restartPolicy: Always
      automountServiceAccountToken: false
      containers:
        - name: echo
          image: hashicorp/http-echo:1.0.0
          args: ["-listen=:8080", "-text=${version}"]
          ports: [{name: http, containerPort: 8080}]
          readinessProbe:
            httpGet: {path: /, port: http}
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
metadata: {name: orders-${version}, namespace: shared-backend}
spec:
  selector: {app: orders-${version}}
  ports: [{port: 8080, targetPort: http}]
YAML
  kubectl -n shared-backend rollout status deployment/orders-${version} --timeout=120s
done
```

Cilium 1.16.0 的启动依赖包括 TLSRoute CRD，实验安装它只为满足控制器依赖，不配置 TLS 透传。使用自动创建的 `cilium` GatewayClass，其控制器名为 `io.cilium/gateway-controller`。共享资源的安装权限只授予管理员，业务发布不需要修改 CRD。

宿主网络模式不创建默认的 LoadBalancer 服务，端口必须避免节点冲突。选用非特权端口可减少绑定低端口的能力要求，监听仍可能覆盖节点全部接口。回环映射只限制宿主暴露位置，不能替代集群与节点防火墙，生产应单独规划入口节点与证书管理。

## Header 与权重规则如何同时生效

### 匹配优先级不等于文件顺序

保存 `gateway-routes.yaml`。带灰度请求头的匹配有更多匹配条件，指向新版；普通请求在两个后端之间按相对权重分配。前缀匹配按路径元素边界处理，订单路径的子资源可以命中，名称只是相似的另一条路径不应命中。

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata: {name: orders-entry, namespace: gw-infra}
spec:
  gatewayClassName: cilium
  listeners:
    - name: http
      protocol: HTTP
      port: 8088
      hostname: orders.test
      allowedRoutes:
        namespaces:
          from: Selector
          selector:
            matchLabels: {gateway-access: "true"}
---
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata: {name: orders-route, namespace: app-a}
spec:
  parentRefs:
    - {name: orders-entry, namespace: gw-infra, sectionName: http}
  hostnames: [orders.test]
  rules:
    - matches:
        - path: {type: PathPrefix, value: /api/orders}
          headers: [{name: x-canary, value: "true"}]
      backendRefs:
        - {name: orders-v2, namespace: shared-backend, port: 8080, weight: 1}
    - matches:
        - path: {type: PathPrefix, value: /api/orders}
      backendRefs:
        - {name: orders-v1, namespace: shared-backend, port: 8080, weight: 90}
        - {name: orders-v2, namespace: shared-backend, port: 8080, weight: 10}
---
apiVersion: gateway.networking.k8s.io/v1beta1
kind: ReferenceGrant
metadata: {name: allow-orders, namespace: shared-backend}
spec:
  from:
    - {group: gateway.networking.k8s.io, kind: HTTPRoute, namespace: app-a}
  to:
    - {group: "", kind: Service, name: orders-v1}
    - {group: "", kind: Service, name: orders-v2}
```

权重默认一，按同一规则内的总和归一化，零权重不接收该规则分发的流量。九十与十并不保证每十次请求恰好一条新版，也不保证用户粘性。需要稳定分组时，应由可信入口生成分组标记，再按精确请求头匹配，不让客户端任意决定内部发布身份。

更具体的路径与匹配条件具有优先级，跨 Route 还存在创建时间与名称的裁决规则，不能仅靠调换 YAML 顺序解决冲突。多个团队共享同一 hostname 时，应约定路径所有权；条件被接受仍可能与另一条更具体路由竞争，验证需要覆盖实际 Host、路径与请求头组合。

## 引用授权与状态传播怎样检查

ReferenceGrant 位于被引用资源的命名空间，示例限定两个 Service 名称。去掉目标名称会扩大授权到同类资源，通常不适合共享后端。Gateway 引用别处的证书 Secret 也需要目标方授权，但 Route 挂载 Gateway 使用监听器允许规则，两种关系不能互相替代。

```mermaid
flowchart LR
  A[app-a 的 HTTPRoute] --> B[gw-infra 的 Gateway]
  L[监听器 allowedRoutes] --> B
  A --> S[shared-backend 的 Service]
  G[后端方 ReferenceGrant] --> S
  B --> C[节点 Envoy]
  C --> S
```

检查 Route 的每个父引用下的 `Accepted` 与 `ResolvedRefs`，Gateway 则检查 `Programmed` 及监听器状态。对象保存成功还不代表配置进入代理，`observedGeneration` 应追上期望版本。后端就绪、路由引用有效、入口已编程是独立条件，任何一项都不能替代 HTTP 验证。

删除授权后，已有连接与正在处理的请求可能仍完成，授权变化也需要控制器传播。权限收紧不能靠一次立即失败的请求验收，应等待相应 condition 变化，并从多个连接持续验证。无法解析的后端引用可能产生五百错误，不宜误诊为应用进程崩溃。

## 验证拒绝路径与迁移回退

### 保留原入口直到新链路验收

命令验证强制新版与路径边界，再删除授权检查引用失败，最后恢复完整配置。此处测试的是权限撤销，恢复时重新发布授权与路由即可；真实发布若改了后端镜像，还需独立检查 Deployment 的就绪状态和发布历史。

```bash
set -eu
kubectl apply -f gateway-routes.yaml
kubectl -n gw-infra wait --for=condition=Programmed gateway/orders-entry --timeout=120s
kubectl -n app-a wait --for=jsonpath='{.status.parents[0].conditions[?(@.type=="ResolvedRefs")].status}'=True httproute/orders-route --timeout=120s
kubectl -n app-a get httproute orders-route -o jsonpath='{range .status.parents[0].conditions[*]}{.type}={.status}{"\n"}{end}'
curl --noproxy '*' -fsS -H 'Host: orders.test' -H 'x-canary: true' http://127.0.0.1:18082/api/orders/7
curl --noproxy '*' -sS -o /dev/null -w 'boundary=%{http_code}\n' -H 'Host: orders.test' http://127.0.0.1:18082/api/orders-extra
kubectl -n shared-backend delete referencegrant allow-orders
kubectl -n app-a wait --for=jsonpath='{.status.parents[0].conditions[?(@.type=="ResolvedRefs")].status}'=False httproute/orders-route --timeout=120s
kubectl -n app-a get httproute orders-route -o jsonpath='revoked={.status.parents[0].conditions[?(@.type=="ResolvedRefs")].status}{"\n"}'
kubectl apply -f gateway-routes.yaml
kubectl -n app-a wait --for=jsonpath='{.status.parents[0].conditions[?(@.type=="ResolvedRefs")].status}'=True httproute/orders-route --timeout=120s
curl --noproxy '*' -fsS -H 'Host: orders.test' -H 'x-canary: true' http://127.0.0.1:18082/api/orders/7
kind delete cluster --name gateway-lab
```

本地测试环境预期输出，未执行真实集群或网格实验。入口状态、授权撤销与恢复分别等待，避免把旧配置短暂仍可用误认为授权没有作用。普通请求的分流比例需另做足量采样，本实验只验证确定性匹配，不提供权重精度测量。

```text
Accepted=True
ResolvedRefs=True
v2
boundary=404
revoked=False
v2
```

迁移时用独立域名与入口并行验证 Host、TLS、超时和长连接，再改变外部流量指向。旧 Ingress 保留观察窗口，回退恢复原入口，不直接删除集群级 CRD。方法匹配、重写与网格功能存在实现差异，选型应检查目标版本的能力报告，避免仅凭规范列出的字段推断控制器支持。

### 回退需要覆盖所有匹配分支

只把普通规则中的新版权重调到零，强制请求头规则仍然可能全部指向新版。回退需要同时检查精确匹配、普通匹配和其他路由，分别用请求样本验证。总请求量中灰度主体较少时，总体错误率可能掩盖这条分支的失败，监控应按实际目标版本拆分。

授权来源限定到命名空间，不等于限定到其中某一个应用。能在该命名空间创建路由的主体，都可能引用授权范围中的后端；后端方应把目标资源名称收窄，平台方则限制路由写权限。授权对象只表达同意关系，不能替代调用身份验证或后端的网络访问控制。

后端引用无效时，不能默认控制器会把对应权重转交给其他健康服务。部分流量可能进入错误响应路径，仍可用的后端也可能让总体探测看起来正常。检查全部后端引用、就绪地址与错误分布，避免只测强制新版分支就遗漏普通规则中的旧版配置错误。

路由状态是控制器对声明的观察，代理连接与外部域名解析有各自的更新节奏。修改域名指向后，客户端可能继续使用缓存地址和已有连接，旧入口不能立即撤除。迁移验收应覆盖新连接、重复访问与证书主机名，回退窗口也需要保留旧入口的真实容量。

共享监听器变化影响多个团队，证书更新、端口变更与业务路由发布不宜混在同一批次。平台权限可以读写监听器，并不要求应用账号读取证书内容。对公共入口的修改先确认挂载路由清单与影响范围，再在隔离监听器验证，避免一次配置错误让所有业务同时失去入口。

## 参考文档

- [Gateway API v1.1.0 — API Overview](https://github.com/kubernetes-sigs/gateway-api/blob/v1.1.0/site-src/concepts/api-overview.md)
- [Gateway API v1.1.0 — HTTPRoute Matching and Backend Weights](https://github.com/kubernetes-sigs/gateway-api/blob/v1.1.0/apis/v1/httproute_types.go)
- [Gateway API v1.1.0 — Cross-Namespace Routing](https://github.com/kubernetes-sigs/gateway-api/blob/v1.1.0/site-src/guides/multiple-ns.md)
- [Gateway API v1.1.0 — HTTP Traffic Splitting](https://github.com/kubernetes-sigs/gateway-api/blob/v1.1.0/site-src/guides/traffic-splitting.md)
- [Kubernetes Blog — Gateway API v1.1: Service Mesh, GRPCRoute, and More](https://kubernetes.io/blog/2024/05/09/gateway-api-v1-1/)
