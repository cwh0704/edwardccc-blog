---
title: "Kubernetes 网络：CNI、Service 与 Ingress"
date: 2022-08-21 14:50:00
description: "梳理 Kubernetes 中从 Pod 网络、CNI 插件到 Service 转发和 Ingress 七层路由的完整请求链路，结合配置示例与排错命令，整理 DNS、MTU、kube-proxy、网络策略和抓包定位的排查方法。"
categories:
  - 云原生
tags:
  - Kubernetes
  - 网络
cover: /img/covers/kubernetes-network-cni-service-ingress.svg
---

Pod 地址访问正常，Service 偶发超时，外部域名又返回五百零二，这三种现象可能来自不同层。排查需要把名字解析、三层连通、虚拟地址转发和七层代理拆开，确认每次测试经过了哪条路径。用一套隔离集群验证标签、端点与入口，再讨论 MTU 和策略边界，比一次性抓全部网络日志更容易收敛。

<!-- more -->

## CNI 建立的是 Pod 网络

### 路由与封装决定排错位置

每个 Pod 获得独立地址，容器运行时在创建网络沙箱时调用 CNI，完成接口、地址和路由配置。Kubernetes 1.24 已移除 dockershim，不能再把 kubelet 直接调用 Docker 当成通用链路。CNI 配置损坏时，Pod 可能卡在网络沙箱创建阶段，还没到应用启动。

overlay 在节点之间封装报文，路由方案则把 Pod 网段传播到节点或外部网络。两种方案都要求回程路径成立，单向连通不能证明网络正常。增加节点后偶发失败，应按源节点与目标节点组合检查，避免只在同节点测试得到过于乐观的结果。

| 实现方式 | 收益 | 额外约束 |
| --- | --- | --- |
| VXLAN overlay | 减少底层路由依赖 | 封装端口、MTU 与回程路径 |
| 三层路由 | 减少封装开销 | 路由传播、故障收敛与规模 |
| eBPF 数据面 | 合并转发与策略路径 | 内核能力、组件兼容与观测方式 |

封装会占用 MTU。小请求正常、大响应或 TLS 握手卡住，可以怀疑路径 MTU，但不能只凭这一现象确认。需要在源与目标分别测试同节点、跨节点路径，核对底层网卡、隧道和 Pod 接口的大小；不应未经测量就在全部节点上统一降低 MTU。

## Service 与 DNS 是两组状态

Service 的虚拟地址由数据面规则处理，选择器决定候选 Pod，端点状态决定哪些地址可用于转发。端口声明不会让进程监听，`targetPort` 指错时，地址和标签都正确仍然会连接失败。Kubernetes 1.24 可检查 EndpointSlice，不能只看旧 Endpoints 对象。

iptables 模式通过规则与连接跟踪完成转发，IPVS 的虚拟服务模型有所不同。虚拟地址是否出现在接口上取决于实现，不能用某一种模式的观察解释全部集群。已有连接还可能沿用旧的连接跟踪映射，更新规则后一次请求成功不足以证明所有连接都已恢复。

DNS 将名称映射到 Service 地址，Headless Service 则可返回后端地址。解析成功后仍要验证 TCP 与 HTTP；解析失败则检查 DNS Pod、解析配置和到 DNS 的网络权限。短名称依赖搜索域，跨命名空间调用应使用包含命名空间的名称，减少名字歧义。

NodePort 与外部流量策略另有边界。仅使用本节点后端可以保留源地址并减少跨节点转发，但没有本地后端的节点不能按全局后端处理。调用方看到的源地址也会受入口代理影响，不能把网络策略源身份与 HTTP 转发头混为一谈。

## 隔离环境安装 CNI 与入口控制器

### 先让基础组件就绪

实验要求 Linux、Docker、kind 0.14.0 与 kubectl 1.24，节点固定 Kubernetes 1.24.3。安装 Calico 3.23.3 与 ingress-nginx 1.3.0；前者落实网络策略，后者落实 Ingress。仅创建 `net-lab`，监听宿主回环地址，不把测试入口暴露到公网。

```bash
set -eu
cat > net-kind.yaml <<'YAML'
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
networking:
  disableDefaultCNI: true
  podSubnet: 192.168.0.0/16
nodes:
  - role: control-plane
    kubeadmConfigPatches:
      - |
        kind: InitConfiguration
        nodeRegistration:
          kubeletExtraArgs:
            node-labels: "ingress-ready=true"
    extraPortMappings:
      - {containerPort: 80, hostPort: 18081, listenAddress: "127.0.0.1"}
      - {containerPort: 443, hostPort: 18444, listenAddress: "127.0.0.1"}
  - role: worker
YAML
kind create cluster --name net-lab --image kindest/node:v1.24.3 --config net-kind.yaml
kubectl apply -f https://raw.githubusercontent.com/projectcalico/calico/v3.23.3/manifests/calico.yaml
kubectl -n kube-system rollout status daemonset/calico-node --timeout=180s
kubectl wait --for=condition=Ready nodes --all --timeout=180s
kubectl apply -f https://raw.githubusercontent.com/kubernetes/ingress-nginx/controller-v1.3.0/deploy/static/provider/kind/deploy.yaml
kubectl -n ingress-nginx rollout status deployment/ingress-nginx-controller --timeout=180s
```

CNI 安装涉及宿主网络与集群级权限，不能交给普通应用账号。入口控制器还会读取路由与后端对象，证书管理需要额外 Secret 权限。实验不配置 TLS，验证 HTTP 路由即可；生产证书不能放进应用公开配置，也不能允许任意团队改共享监听器。

保存业务配置为 `net-app.yaml`。两个副本使用命名端口，探针不检查外部依赖。策略允许同命名空间的诊断 Pod，以及入口命名空间中的控制器；两种来源是并列的允许项，命名空间与 Pod 选择器写在同一项时则同时满足。

```yaml
apiVersion: v1
kind: Namespace
metadata: {name: net-app}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: orders, namespace: net-app}
spec:
  replicas: 2
  selector:
    matchLabels: {app: orders}
  template:
    metadata:
      labels: {app: orders}
    spec:
      restartPolicy: Always
      automountServiceAccountToken: false
      containers:
        - name: web
          image: nginx:1.23.1-alpine
          ports: [{name: http, containerPort: 80}]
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
metadata: {name: orders, namespace: net-app}
spec:
  selector: {app: orders}
  ports: [{name: http, port: 8080, targetPort: http}]
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata: {name: orders, namespace: net-app}
spec:
  ingressClassName: nginx
  rules:
    - host: orders.test
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: orders
                port: {number: 8080}
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: orders-ingress, namespace: net-app}
spec:
  podSelector:
    matchLabels: {app: orders}
  policyTypes: [Ingress]
  ingress:
    - from:
        - podSelector:
            matchLabels: {app: diagnostic}
        - namespaceSelector:
            matchLabels: {kubernetes.io/metadata.name: ingress-nginx}
          podSelector:
            matchLabels: {app.kubernetes.io/component: controller}
      ports: [{protocol: TCP, port: 80}]
```

## 入口转发与网络策略的独立边界

Ingress 描述 Host 与路径，控制器负责生成代理配置。ingress-nginx 默认直接使用后端 Pod 地址，不必经过 Service 的 ClusterIP 转发。集群内 Service 正常，不能直接推出入口代理正常；反过来，入口正常也不能证明 kube-proxy 的全部路径正确。

```mermaid
flowchart LR
  C[客户端] --> I[Ingress 控制器]
  I --> P[后端 Pod]
  D[集群内调用方] --> S[Service 虚拟地址]
  S --> P
  R[标签与就绪状态] --> E[EndpointSlice]
  E --> I
  E --> S
```

网络策略选中某个方向后，未被允许的流量会受到限制；多条允许策略通常取并集。示例只限制入站，不会阻止业务 Pod 自身解析 DNS。如果增加出站默认拒绝，需同时放行实际 DNS 地址的 UDP 与 TCP 端口，并根据 CNI 的地址转换位置验证匹配结果。

五百零二通常指向上游连接或响应错误，五百零四侧重等待超时，四百零四可能来自入口规则不匹配，也可能是应用返回。应结合控制器日志中的上游地址与应用访问日志判断来源，不能只按状态码直接修改 NetworkPolicy。

## 从空端点复现到配置恢复

### 一次只改变一层

验证正常服务后，仅改坏 Service 选择器，使端点消失，再应用原配置恢复。诊断 Pod 显式使用 `Never`，带上允许标签。实验不修改 CNI 路由、不清空节点规则，不用破坏宿主网络的动作制造故障。

```bash
set -eu
kubectl apply -f net-app.yaml
kubectl -n net-app rollout status deployment/orders --timeout=120s
kubectl -n net-app get endpointslice -l kubernetes.io/service-name=orders \
  -o jsonpath='{range .items[*].endpoints[*]}{.conditions.ready}{"\n"}{end}'
kubectl -n net-app run check --image=busybox:1.35.0 --labels=app=diagnostic \
  --restart=Never --attach=true --rm --command -- sh -c \
  'nslookup orders >/dev/null && wget -q -O /dev/null http://orders:8080 && printf "dns=ok service=ok\n"'
curl --noproxy '*' -sS -o /dev/null -w 'ingress=%{http_code}\n' -H 'Host: orders.test' http://127.0.0.1:18081/
kubectl -n net-app patch service orders --type=merge -p '{"spec":{"selector":{"app":"no-match"}}}'
kubectl -n net-app get endpointslice -l kubernetes.io/service-name=orders -o yaml
kubectl apply -f net-app.yaml
kubectl -n net-app get deployment orders -o jsonpath='ready={.status.readyReplicas}{"\n"}{range .status.conditions[*]}{.type}={.status}{"\n"}{end}'
curl --noproxy '*' -sS -o /dev/null -w 'rollback_ingress=%{http_code}\n' -H 'Host: orders.test' http://127.0.0.1:18081/
kind delete cluster --name net-lab
```

本地测试环境预期输出，未执行真实集群实验。端点生成和控制器更新异步发生，改坏后应等切片中的端点清空，恢复后应等就绪地址重新出现，再检查入口。此实验验证标签与端点链路，不构成跨节点 MTU、丢包率或性能测量证据。

```text
true
true
dns=ok service=ok
ingress=200
ready=2
Available=True
Progressing=True
rollback_ingress=200
```

恢复业务对象无法修复 CNI、DNS 或节点 conntrack 故障。若端点已经正确，应进一步比较 Pod 直连与 Service 路径，核对数据面规则和节点事件。抓包只针对已授权的实验地址与端口，保留必要的连接信息，避免收集业务载荷或把凭据写进排错记录。

### 固定探测路径才能比较结果

每次探测记录源命名空间、源节点、目的地址与端口，区分短名称、完整名称、虚拟地址和直接后端地址。仅比较成功次数会丢掉路径信息，同一服务的请求可能经过不同节点与不同代理。使用新建探测连接可以减少已有连接映射的干扰，结果仍需和端点变化时间对应。

直连某个后端正常，只证明该实例和这条路径可用，其他后端可能仍有错误端口或资源故障。服务转发通常会选择多个就绪后端，间歇失败应逐个比较后端与节点组合。若所有后端直连都正常，再看虚拟地址规则与连接跟踪，避免先把应用日志当成唯一依据。

网络策略根据实际网络身份与端口执行，入口代理转发后看到的来源不一定是外部客户端。转发头属于应用层数据，不能直接作为三层策略的来源选择器。策略更新前先确定代理是否使用后端地址、是否经过地址转换，以及目标容器最终接收的端口，减少权限放错位置。

域名解析也可能因搜索域和缓存产生不同请求。相同短名称在不同命名空间指向不同服务，负缓存会让修复后的名字短暂仍解析失败。应比较完整名称与直接地址，并检查解析返回值，而非仅看命令退出码；测试记录不保留无关业务域名与请求载荷。

节点规则与连接跟踪属于共享数据面，清空规则可能影响全部工作负载。排查只读取授权范围内的状态，不把全表重置作为首个动作。修改隧道或接口参数前保存原配置，先在隔离节点验证回程路径与大报文，再逐步扩大范围，恢复时同时核对已有连接和新连接。

## 参考文档

- [Kubernetes Documentation — Cluster Networking](https://kubernetes.io/docs/concepts/cluster-administration/networking/)
- [Kubernetes Documentation — Service](https://kubernetes.io/docs/concepts/services-networking/service/)
- [Kubernetes Documentation — Ingress](https://kubernetes.io/docs/concepts/services-networking/ingress/)
- [Kubernetes Documentation — Network Policies](https://kubernetes.io/docs/concepts/services-networking/network-policies/)
- [Opensource.com — A Visual Guide to Kubernetes Networking Fundamentals](https://opensource.com/article/22/6/kubernetes-networking-fundamentals)
