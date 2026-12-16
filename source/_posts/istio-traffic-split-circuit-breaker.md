---
title: "Service Mesh 落地：Istio 流量切分与熔断"
date: 2021-06-21 21:36:00
description: "拆解 Istio 按权重切流、超时重试、异常点驱逐与连接池熔断的配置方式，说明故障注入的边界，并总结重试放大、端口协议识别和按实例统计等常见坑点。"
categories:
  - 云原生
tags:
  - Istio
  - 服务网格
cover: /img/covers/istio-traffic-split-circuit-breaker.svg
---

一次版本发布想把 10% 的流量切到新版本。VirtualService 里的权重写得很顺，上线后新版本接口偶发 500，调用方的线程却越积越多。进 Pod 看 Envoy 的配置才发现：权重是配了，超时、重试和异常点驱逐一个都没设，新版本偶发的慢请求把调用方的连接池占满，故障又顺着调用链传了回去。Service Mesh 把流量治理下沉到了 Sidecar，但“配置项存在”不等于“故障时行为正确”，切流、超时、重试和熔断必须作为一组来设计。

Istio 的流量治理配置主要落在两个核心 CRD 上：VirtualService 管“请求怎么走”，DestinationRule 管“连到目标之后怎么建连、怎么判断实例健康”。下面以 `order-service` 为例整理一份能直接落地的配置，以及几个容易踩的坑。

<!-- more -->

## VirtualService 与 DestinationRule 的分工

VirtualService 负责七层路由：按路径、Header、方法匹配，然后把请求分发到一个或多个 destination。DestinationRule 通过 Pod 标签定义 subset，并描述连接池、负载均衡和被动健康检查策略，两者通过 `host + subset` 关联。只调用 `order-service` 这个服务名、不带 subset 时，走 DestinationRule 根级别的 `trafficPolicy`；要按版本分流，必须先定义 subset，再在 VirtualService 里引用它。

路由规则按书写顺序匹配，第一条命中即停止。想给测试账号开小灶，把带 `x-canary: true` 的请求直接打到 v2 的规则放在权重规则前面即可；否则请求会先落入 90/10 的权重路由。多个 VirtualService 声明同一个 host 时规则会合并，匹配顺序很容易和预想的不一样，生产上建议一个服务只保留一个入口 VirtualService；跨命名空间引用时，hosts 要写全限定域名，短名只在 VirtualService 所在命名空间内解析。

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
            x-canary:
              exact: "true"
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
      timeout: 800ms
      retries:
        attempts: 2
        perTryTimeout: 300ms
        retryOn: 5xx,reset,connect-failure
```

这份配置里 `timeout` 是整次请求的总超时，从第一次尝试开始计算，重试也包含在内，超时后客户端 Sidecar 返回 504；`perTryTimeout` 是单次尝试的超时。`attempts: 2` 表示最多重试 2 次，加上首次请求最坏会产生 3 次尝试，每次 300ms，合计 900ms，已经超过 800ms 的总超时，最后一次会被外层超时截断。

重试不是免费的：三层调用链如果每层都重试两次，下游最坏要承受 3 的 3 次方倍流量，而且 `retryOn` 里的 5xx 会把 POST 这类非幂等请求也一并重试，可能造成重复下单。实际只在入口层或只对查询类 GET 开启有限重试，写接口靠幂等键兜底，`retryOn` 也要尽量收敛，不要随手写全量 5xx。

## 连接池熔断与异常点驱逐

DestinationRule 里有两类经常被混在一起的“熔断”。第一类是 `connectionPool`：限制当前 Sidecar 发往目标服务的连接数和在途请求数。`tcp.maxConnections` 限制 TCP/HTTP1 连接数，`http.http1MaxPendingRequests` 限制等待可用连接的排队请求数，`http.http2MaxRequests` 限制在途请求数（对 HTTP/1.1 和 HTTP/2 都生效），`maxRequestsPerConnection` 设为 0 表示不限制单连接请求数、复用长连接，设为 1 则关闭 keep-alive。超过阈值时请求被直接拒绝，表现为 503，Envoy 的响应 flags 会带 `UO` / `upstream_reset_before_response_started{overflow}`，集群统计里 `upstream_rq_pending_overflow` 上升。它防的是调用方把下游连接耗尽，阈值是单个调用方 Pod 的 Sidecar 口径，不是全局长连接总数。

第二类是 `outlierDetection` 被动健康检查：统计某个后端实例在一段时间内的连续错误，超过阈值就把它从负载均衡列表里临时摘除，过一段时间再放回来。HTTP 场景下用 `consecutive5xxErrors`（不设置时默认 5，设为 0 表示关闭）统计 5xx，或者用 `consecutiveGatewayErrors` 统计 502、503、504 以及连接超时；两者可以同时使用，但 gateway errors 本身也计入 5xx。`interval`（默认 10s）是扫描周期，`baseEjectionTime`（默认 30s）是最短摘除时间，实际摘除时间会随连续被驱逐次数累乘；`maxEjectionPercent` 默认只有 10%，一般会调高一些，但几乎被摘空时不应把全部实例踢掉。它只处理已经返回的响应，不主动探活，也没有为本地故障单独统计的概念；`maxEjectionPercent` 要留有余量，否则某个依赖批次性超时可能把实例踢空。两者叠加，才能同时限制“别把别人打挂”和“别请求已经坏掉的实例”。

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
        http2MaxRequests: 200
        maxRequestsPerConnection: 0   # 0 表示不限制单连接请求数，复用长连接
    outlierDetection:
      consecutive5xxErrors: 5
      interval: 10s
      baseEjectionTime: 30s
      maxEjectionPercent: 50
    loadBalancer:
      simple: LEAST_CONN
  subsets:
    - name: v1
      labels:
        version: v1
    - name: v2
      labels:
        version: v2
```

## 故障注入与验证的边界

熔断参数最怕“拍脑袋配完，真出事才发现没生效”。在预发环境可以用故障注入演练，但必须先了解一个容易被忽略的限制：Istio 的故障注入跑在客户端 Sidecar 的 fault filter 上，位置在 router filter 之前。一条路由上一旦配置了 `fault`，这条路由自己的 `timeout` 和 `retries` 都不会生效；abort 由本地 Sidecar 直接返回，请求根本不会到达上游，因此既验证不了重试，也不会计入上游实例的错误统计、触发不了 `outlierDetection`。把延迟和超时写在同一份 VirtualService 里测试，看到的现象会是“延迟 2 秒后返回 200”，而不是 500ms 后的 504。

```yaml
fault:
  delay:
    percentage:
      value: 50.0
    fixedDelay: 2s
  abort:
    percentage:
      value: 20.0
    httpStatus: 503
```

这段要写在 VirtualService 对应 http 路由里；delay 和 abort 可以同时配置，彼此独立，`percentage.value` 是浮点数形式的百分比。想验证超时、重试和异常点驱逐，需要在更靠近上游的地方注入故障，例如在上游命名空间用 EnvoyFilter 注入 fault filter，或者准备一个真的会 sleep、会返回 503 的测试后端，让调用方 Sidecar 看到真实的上游响应；客户端侧故障注入更适合观察应用自身在慢响应、错误响应下的行为、降级和告警是否符合预期。演练结束后一定记得删掉注入规则，它跟随配置下发到所有匹配的 Sidecar。

## 落地时容易忽略的坑

端口命名和协议识别是最容易“配置写了没反应”的原因。Istio 优先根据 Service 端口名的前缀识别协议，格式是 `<protocol>[-<suffix>]`，`http`、`http2`、`grpc` 等才会走七层处理，Kubernetes 1.18+ 也可以用 `appProtocol` 字段显式指定。明确写成 `tcp` 的端口会按纯 TCP 转发，VirtualService 里的权重、超时、重试、故障注入全部不生效。端口名没按规范命名（例如叫 `web`）时，Istio 会退化为自动协议探测：Envoy 根据连接开始时的少量字节判断协议，默认探测超时 5 秒，判断不出来或遇到 Server First 协议时按 TCP 转发，零流量或非标准协议很容易探测不准。生产上建议显式命名端口，用 `istioctl analyze` 关注端口命名提示，并用 `istioctl proxy-config listener` 确认生成的是 HTTP filter chain 而不是纯 TCP 监听。

subset 必须对得上真实 Pod 标签。新增 v2 时先给 Deployment 模板打上 `version: v2` 再在 DestinationRule 增加 subset，否则 subset 没有任何端点，请求会直接返回 503（no healthy upstream），而不是悄悄回退到 v1。改完后用命令行确认规则确实下发到了 Envoy：

```bash
istioctl analyze -n prod
istioctl proxy-config route deploy/order-service -n prod -o json | head -n 40
kubectl get pods -n prod -l app=order-service -L version
```

应用监听地址也要注意。Sidecar 和业务容器共享网络命名空间，应用监听 `0.0.0.0`（或双栈的 `::`）最稳妥；只绑定 `127.0.0.1` 时，kubelet 探针和通过 Service 的访问都可能失败。另外，Pod 被删除时 Endpoints 摘除有延迟，业务要配合 readiness 和 `preStop` 优雅下线，避免滚动更新期间仍有请求被打到正在退出的实例。

最后是视角问题。每个调用方 Pod 各有一份熔断统计和连接池，副本数越多，同一个下游看到的其实是一组彼此独立的熔断器。调阈值时要按单实例的并发来算，并且在预发用单个调用方压测验证，别拿入口总 QPS 直接往 `http2MaxRequests` 上套；HTTP/2 多路复用下连接数很少，限制实际落在在途流数量上。落地顺序建议是：先把所有调用的超时配齐，再决定哪些接口允许重试，连接池与异常点驱逐作为兜底；Mesh 只是把治理逻辑从代码搬进了 YAML，判断和取舍仍然要人来背。

## 参考文档

- [Istio Documentation — Traffic Shifting](https://istio.io/latest/docs/tasks/traffic-management/traffic-shifting/)
- [Istio Documentation — Circuit Breaking](https://istio.io/latest/docs/tasks/traffic-management/circuit-breaking/)
- [Istio Documentation — Fault Injection](https://istio.io/latest/docs/tasks/traffic-management/fault-injection/)
- [Istio Documentation — Destination Rule](https://istio.io/latest/docs/reference/config/networking/destination-rule/)
- [Istio circuit breaker (Banzai Cloud Blog)](https://banzaicloud.github.io/blog/istio-circuit-breaking/)
