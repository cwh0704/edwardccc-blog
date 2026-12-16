---
title: "Service Mesh 落地：Istio 流量切分与熔断"
date: 2021-06-21 21:36:00
description: "拆解 Istio 按权重切流、超时重试、异常点驱逐与连接池熔断的配置方式，并总结重试预算、端口协议识别和按实例统计等常见坑点。"
categories:
  - 云原生
tags:
  - Istio
  - 服务网格
cover: /img/covers/istio-traffic-split-circuit-breaker.svg
---

一次版本发布想把 10% 的流量切到新版本。VirtualService 里的权重写得很顺，上线后新版本接口偶发 500，调用方的线程却越积越多。进 Pod 看 Envoy 的配置才发现：权重是配了，超时、重试和异常点驱逐一个都没设，新版本偶发的慢请求把调用方的连接池占满，故障又顺着调用链传了回去。Service Mesh 把流量治理下沉到了 Sidecar，但“配置项存在”不等于“故障时行为正确”，切流、超时、重试和熔断必须作为一组来设计。

Istio 1.7 这一代把配置拆成两个核心 CRD：VirtualService 管“请求怎么走”，DestinationRule 管“连到目标之后怎么建连、怎么判断实例健康”。下面以示例服务 `order-service` 为例，整理一份能直接落地的配置，以及当时实际踩过的几个坑。

<!-- more -->

## VirtualService 与 DestinationRule 的分工

VirtualService 负责七层路由：按路径、Header、方法匹配，然后把请求分发到一个或多个 destination。DestinationRule 则通过 Pod 标签定义 subset，并描述连接池、负载均衡和被动健康检查策略。两者通过 `host + subset` 关联。只调用 `order-service` 这个服务名，默认会走 DestinationRule 根级别的 `trafficPolicy`；要按版本分流，就必须先定义 subset，再在 VirtualService 里引用它。

路由规则按书写顺序匹配，第一条命中即停止。想给测试账号开小灶，把带 `x-canary: true` 的请求直接打到 v2 的规则放在权重规则前面即可；否则请求会先落入 90/10 的权重路由。多个 VirtualService 声明同一个 host 时规则会合并，匹配顺序很容易和预想的不一样，生产上建议一个服务只保留一个入口 VirtualService。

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

这份配置里 `timeout` 是整次请求的总超时，超时后客户端 Sidecar 直接返回 504；`perTryTimeout` 是单次尝试的超时。`attempts: 2` 最坏情况下会产生三次尝试，用时 900ms，已经超过 800ms 的总超时，最后一次会被外层超时截断。重试不是免费的：三层调用链如果每层都重试两次，下游最坏要承受 3 的 3 次方倍流量，而且 POST 这类非幂等请求重试可能造成重复下单。实际只在入口层或只对查询类 GET 开启有限重试，写接口靠幂等键兜底。

## 连接池熔断与异常点驱逐

DestinationRule 里有两类经常被混在一起的“熔断”。第一类是 `connectionPool`：限制当前 Sidecar 发往目标服务的连接数和在途请求数，超过 `http1MaxPendingRequests` 或 `http2MaxRequests` 时直接拒绝，表现为 503 和 Envoy 的 `reset reason: overflow`。它防的是调用方把下游连接耗尽，阈值是单个调用方 Pod 的口径，不是全局长连接的总数。

第二类是 `outlierDetection` 被动健康检查：统计某个后端实例在一段时间内的连续错误，超过阈值就把它从负载均衡列表里临时摘除，过一段时间再放回来。注意它只处理已经到达客户端的响应，不主动探活；`maxEjectionPercent` 要留有余量，否则某个依赖批次性超时可能把实例踢空。两者叠加，才能同时限制“别把别人打挂”和“别请求已经坏掉的实例”。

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
      consecutiveErrors: 5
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

## 用故障注入验证治理规则

熔断参数怕的是“拍脑袋配完，真出事才发现没生效”。在预发环境用故障注入更可控：让一半请求延迟 2 秒，观察调用方是否在 800ms 处超时、是否触发重试、重试有没有把错误率进一步放大；再注入 20% 的 503，观察连续失败后实例是否按预期被摘除。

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

这段要写在 VirtualService 对应 http 路由里。故障注入规则会随配置下发到所有匹配的 Sidecar，演练结束后一定记得删掉；另外注入中止发生在规则所在的代理上，请求不会到达上游，验证的是调用方行为，而不是提供方本身。

## 落地时容易忽略的坑

第一是端口命名。Istio 根据 Service 的端口名前缀识别协议，`http`、`http2`、`grpc` 才会走七层处理。如果端口叫 `web` 或 `tcp`，会被当成纯 TCP 转发，VirtualService 里的权重、超时、重试全部不生效，线上表现就是“配置明明写了却没反应”。

第二是 subset 必须对得上真实 Pod 标签。新增 v2 时先给 Deployment 打上 `version: v2`，再在 DestinationRule 增加 subset，否则流量不会报错，只是根本没有可用后端。改完后用命令行确认规则确实下发到了 Envoy：

```bash
istioctl analyze -n prod
istioctl proxy-config route deploy/order-service -n prod -o json | head -n 40
```

第三是应用监听地址。Sidecar 通过 iptables 把流量重定向进 Envoy 再转发给应用，应用必须监听 `0.0.0.0`；只绑定 `127.0.0.1` 时，Pod 会被判定为健康但通过 Service 访问失败。

第四是视角问题。每个调用方 Pod 各有一份熔断统计和连接池，副本数越多，同一个下游看到的其实是一组彼此独立的熔断器。调阈值时要按单实例的并发来算，并且在预发用单个调用方压测验证，别拿入口总 QPS 直接往 `http2MaxRequests` 上套。我最后定下的顺序是：先把所有调用的超时配齐，再决定哪些接口允许重试，连接池与异常点驱逐作为兜底；Mesh 只是把治理逻辑从代码搬进了 YAML，判断和取舍仍然要人来背。
