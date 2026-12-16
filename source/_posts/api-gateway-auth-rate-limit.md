---
title: "API 网关设计：鉴权、限流与协议转换"
date: 2022-11-16 21:19:00
description: "梳理 API 网关的核心职责：认证与粗粒度授权、限流算法与维度、路由协议转换与 WebSocket 代理，并比较自研网关和开源网关的边界，强调不把业务编排塞进网关。"
categories:
  - 架构与分布式
tags:
  - API 网关
  - 微服务
cover: /img/covers/api-gateway-auth-rate-limit.svg
---

微服务拆分之后，最先失控的往往不是服务间的调用，而是入口。Web、App、开放平台三个客户端各自维护一套后端地址，token 校验、签名、CORS、限流在每个服务里抄了一遍。有一次签名规则调整，客户端升级节奏不同，几个服务分别兼容了三个版本。后来把入口收到网关统一处理，这些横切逻辑终于只写一处。但网关也很快变成谁都想往里塞逻辑的地方，这段经历让我对它的边界想得更清楚。

<!-- more -->

## 认证与鉴权：网关做粗粒度，服务做细粒度

认证回答“你是谁”，鉴权回答“你能干什么”。网关适合做认证和路由级的粗粒度鉴权，比如校验 JWT 签名、issuer、audience 和过期时间，或者对开放接口校验 AppKey 加时间戳、nonce 的 HMAC 签名；具体到“这个订单是否属于当前用户”这类数据级权限，必须留给业务服务判断，因为网关不知道业务资源归属，放上去只会反复查库。

JWT 校验有几个常见坑：算法必须锁定白名单，拒绝 `alg=none` 和任意切换算法；密钥轮换要通过 `kid` 支持多把公钥缓存；过期时间要留少量时钟偏差，但不能无限放宽；JWT 难以主动吊销，敏感操作要么用短有效期加刷新令牌，要么维护 jti 黑名单。还有一条底线：客户端发来的 `X-User-Id` 之类身份头绝不可信，网关必须在转发前全部移除，校验通过后再注入可信身份头。内部服务也不应直接暴露，至少要限制只有网关能访问，否则任何内网机器都能伪造这些头。

在 Spring Cloud Gateway 里，这类逻辑适合放进全局过滤器，注意执行顺序要早于业务转发：

```java
@Component
@RequiredArgsConstructor
public class IdentityHeaderFilter implements GlobalFilter, Ordered {
    private final JwtVerifier verifier; // 封装 JWKS 获取、算法白名单与签名校验
    @Override
    public Mono<Void> filter(ServerWebExchange exchange, GatewayFilterChain chain) {
        ServerHttpRequest req = exchange.getRequest();
        String auth = req.getHeaders().getFirst(HttpHeaders.AUTHORIZATION);
        String token = (auth != null && auth.startsWith("Bearer ")) ? auth.substring(7) : null;
        Claims claims = null;
        if (token != null) {
            try { claims = verifier.verify(token); } catch (JwtException ignored) { }
        }
        if (claims == null) {
            exchange.getResponse().setStatusCode(HttpStatus.UNAUTHORIZED);
            return exchange.getResponse().setComplete();
        }
        // 先清掉客户端可能伪造的身份头，再注入校验通过的身份
        ServerHttpRequest mutated = req.mutate()
                .headers(h -> {
                    h.remove("X-User-Id");
                    h.remove("X-Tenant-Id");
                    h.set("X-User-Id", claims.getSubject());
                    h.set("X-Tenant-Id", String.valueOf(claims.get("tenant_id")));
                }).build();
        return chain.filter(exchange.mutate().request(mutated).build());
    }
    @Override
    public int getOrder() { return -100; }
}
```

## 限流：先选算法，再定维度

固定窗口实现最简单，但在窗口交界处可能瞬间放过两倍流量；滑动窗口日志精确但占内存；滑动窗口计数用近似值换取空间；令牌桶允许一定突发，适合接口型流量；漏桶则把流量整形得更平滑。网关一般按场景组合使用：面向租户或 AppKey 的令牌桶控制整体配额，按接口的滑动窗口防止热点被刷，按 IP 的限流兜底恶意扫描。

维度比算法更容易出错。只按 IP 限流，办公区或 NAT 后面的几百个用户会互相拖累；只用 `X-Forwarded-For` 又要确认它只信任自家负载均衡追加的节点，否则客户端可以随便伪造。限流粒度至少区分租户、用户和接口；大客户与普通用户可以用不同配额。拒绝时返回 429 和 `Retry-After`，并带上 `X-RateLimit-Limit/Remaining` 让调用方有据可依。

如果要全集群精确限流，通常用 Redis 加 Lua 脚本保证原子性。下面是一个按固定时间桶计数的简化实现，它简单但有边界突发，严格场景应换成记录时间戳的滑动窗口或令牌桶；“时间戳由网关传入”是为了避免脚本内取时间带来的不确定性：

```lua
-- KEYS[1]: 限流key, ARGV[1]: 窗口毫秒, ARGV[2]: 上限, ARGV[3]: 当前毫秒时间戳
-- 返回 1 放行，0 拒绝
local now = tonumber(ARGV[3])
local window = tonumber(ARGV[1])
local bucket = KEYS[1] .. ":" .. math.floor(now / window)
local count = redis.call("INCR", bucket)
if count == 1 then
  redis.call("PEXPIRE", bucket, window * 2)
end
if count > tonumber(ARGV[2]) then
  return 0
end
return 1
```

这里还有一个取舍：Redis 挂了是放行还是拒绝？对核心交易入口，拒绝会直接影响收入，可能选本地兜底限流后放行；对防刷接口，拒绝更安全。这个决定要按路由写清楚，不能一刀切。所有实例都用本地内存限流则更快，但实际总配额会被放大为实例数倍，适合作为第一道粗限流。

## 路由、协议转换与长连接

路由负责路径重写、请求头增删、超时和重试策略。超时链条要逐层收敛：客户端超时大于网关超时，网关超时大于后端服务超时，否则上游早已断开而下游还在空转。重试只对幂等请求或连接失败开启，并设置次数上限和退避，POST 请求超时重试很可能是重复下单。透传请求 ID 或 trace ID，能让日志串起来。

协议转换常见于把 HTTP/JSON 转成内部 gRPC，或者在 WebSocket 入口做统一鉴权。WebSocket 代理本身不复杂，关键是记住它是长连接：转发时要有 `Upgrade` 和 `Connection` 头，读超时不能太短，缓冲应关闭；扩容或下线实例时连接不会自动迁走，需要排空策略。SSE 流式响应的缓冲与超时同理。CORS 放在网关统一处理，别让服务和网关各加一遍，重复的 `Access-Control-Allow-Origin` 会让浏览器直接报错。

## 自研还是开源，以及网关的边界

常见选择有 OpenResty 系（Kong、APISIX）、Spring Cloud Gateway、Envoy 等。开源方案插件生态成熟，但版本升级、插件二次开发和动态配置的维护成本要提前评估；自研的优点是贴合内部鉴权和发布体系，代价是安全、限流、观测这些基础能力都得自己补齐并长期维护。如果团队没有专门的网关维护人力，优先选开源并在插件层做扩展。

无论哪种方案，有几条边界应该守住：不要往网关塞业务编排和接口聚合，否则它会变成新的单体；网关数据面保持无状态，配置放数据库或 etcd 并支持版本化、审计和灰度；插件顺序要明确，先清身份头再认证、先认证再按租户限流、紧急全局限流放在最前面；网关自己也要有容量冗余、监控和降级预案，因为它故障时影响的是所有接入方。服务内部的熔断降级仍应留在服务里，网关的超时与重试只是最后一道保护，不能替代业务侧治理。
