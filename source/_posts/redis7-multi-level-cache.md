---
title: "缓存架构升级：Redis 7 与多级缓存"
date: 2024-10-23 23:13:00
description: "结合 Redis 7 的客户端缓存、Lua 函数和 7.4 哈希字段过期，设计本地缓存加 Redis 的多级缓存与失效通知方案，并分析一致性风险、防护策略和常见踩坑点。"
categories:
  - 架构与分布式
tags:
  - Redis
  - 缓存
cover: /img/covers/redis7-multi-level-cache.svg
---

商品详情、配置中心这类读多写少的接口，数据量不大，单靠 Redis 通常也扛得住；更难受的是网络往返、序列化和 Redis 单线程出口带宽带来的固定延迟，以及热点 key 把某个分片打满。引入本地缓存作为一级缓存后，延迟和回源量都会明显下降，但很快会遇到新问题：后台改了一条配置，各实例本地副本的过期时间不一致，用户刷新几次才看到新值。

多级缓存麻烦的地方在失效通知和一致性边界，把数据拷一份到内存反而简单。Redis 6.0 起引入的客户端缓存（`CLIENT TRACKING`）与 RESP3，加上 Redis 7.0 的 Redis Functions、Sharded Pub/Sub 与 Multi-Part AOF，以及 7.4 补上的哈希字段过期，给多级缓存提供了更多工具，但各有前提，先按链路拆开看。

<!-- more -->

## 多级缓存的读写与失效链路

典型结构是 L1 本地缓存（如 Caffeine）加 L2 Redis 加数据库。读路径先查 L1，未命中查 L2，再未命中回源数据库并依次回填；写路径先更新数据库，提交后删除 Redis，再通过 Redis Pub/Sub 或客户端缓存失效消息通知所有实例清理本地缓存。

这里有一个常见的竞态：实例 A 更新数据库后删除 Redis，实例 B 在删除之前读到旧值，紧接着把旧值回填进 Redis，于是缓存里留下脏数据直到 TTL 到期。多级缓存把这个窗口放大了一层，因为 L1 和 L2 都要删。常见处理方式是删除后延迟几百毫秒再删一次，或者更稳妥地给缓存值带版本号，回填时用 Lua 比较版本，低于当前版本的旧值不允许覆盖。L1 的 TTL 作为最后兜底，一般设得比较短，例如十几秒到一分钟，即使失效消息丢失，脏数据也只会存在有限时间。

Pub/Sub 不持久化，实例断线重连期间的消息会丢，所以订阅端必须有重连并重新订阅的逻辑，同时接受“靠 L1 短 TTL 收敛”的设计。如果业务对失效延迟极其敏感，可以用 Redis Streams 或监听 binlog 变更的方案替换 Pub/Sub，换取可重放能力，代价是消费位点管理和运维复杂度上升。

## 客户端缓存、Functions 与字段过期

**客户端缓存（Client-side Caching）** 引入于 Redis 6.0（配合 RESP3 协议），在 Redis 7.x 里仍是服务端辅助本地缓存失效的主要机制。客户端执行 `CLIENT TRACKING ON` 后，服务端记录该客户端读过的 key；当这些 key 被修改时，服务端推送失效消息，客户端就可以安全地缓存查询结果。RESP2 连接不能直接接收推送，需要配合 `CLIENT TRACKING ON REDIRECT <client-id>` 把失效消息重定向到一条订阅了 `__redis__:invalidate` 的 Pub/Sub 连接。另一种是 BCAST 模式，按前缀广播失效，不需要服务端为每个 key 维护追踪表：

```bash
# RESP3 连接：只跟踪本连接读过的 key
CLIENT TRACKING ON
# 广播模式：前缀匹配，不占用服务端逐 key 追踪表
CLIENT TRACKING ON BCAST PREFIX cache:product:
CLIENT TRACKINGINFO
```

普通模式下追踪表受 `tracking-table-max-keys` 限制，默认 100 万个 key，超过后服务端会提前淘汰追踪记录，表现为额外的失效通知；BCAST 模式不占追踪表内存，但失效消息按前缀广播，无法精细到具体 key。另外，连接池里任意一条连接断开时，客户端应清空本地缓存，因为服务端忘记该连接的追踪状态，断线期间不会补发失效消息。不同客户端库对 RESP3 跟踪的支持进度差异较大，接入前要确认所用版本和连接池管理方式。

**Redis Functions** 在 Redis 7.0 加入（同版本还引入了 Sharded Pub/Sub 与 Multi-Part AOF），用来替代 `EVAL`/`SCRIPT LOAD` 的脚本管理方式。函数库通过 `FUNCTION LOAD` 加载后会随 RDB 和 AOF 持久化，并自动复制到副本，不会出现主从切换或重启后 `NOSCRIPT` 找不到脚本的问题。这段函数实现了“值等于预期版本才删除”的原子操作，适合缓存失效防覆盖：

```lua
#!lua name=cache
local function del_if_eq(keys, args)
  if redis.call('GET', keys[1]) == args[1] then
    return redis.call('DEL', keys[1])
  end
  return 0
end
redis.register_function('del_if_eq', del_if_eq)
```

部署后通过 `FCALL del_if_eq 1 cache:product:42 v3` 调用。注意 Functions 同样运行在 Redis 单线程模型下，库函数里不要写大循环或阻塞命令；集群模式下涉及多个 key 时要保证它们落在同一个 slot。

**哈希字段过期**在 Redis 7.4 加入，提供了 `HEXPIRE`、`HPEXPIRE`、`HTTL`、`HPERSIST` 等命令，可以让一个 hash 里不同字段拥有各自的 TTL。以前做一个用户的多项临时属性，要么每个属性一个 key 显得碎片化，要么整个 hash 统一过期；现在可以把同一用户的一组带时效字段放在一个 hash 里：

```bash
HSET user:1001 name "tom" token "t-abc" credits "20"
HEXPIRE user:1001 3600 FIELDS 2 token credits
HTTL user:1001 FIELDS 2 token credits
```

过期字段的清理分惰性和主动两种：`HGET`、`HMGET`、`HGETALL`、`HSCAN` 等读命令会把已过期字段当作不存在，其中 `HGETALL` 会过滤掉它们，`HSCAN` 遍历时直接跳过；但 `HLEN` 为了保持 O(1)，在字段尚未被惰性删除或后台清理前可能仍把过期字段计入。需要依赖计数做统计时，别假设过期瞬间数量就准确。另外，字段带 TTL 会引入额外的过期元数据，小 hash 的编码也可能从紧凑 listpack 变成带过期信息的结构；超大 hash 上给大量字段设置不同过期时间，会增加过期扫描开销，单 key 热写也会成为瓶颈。注意托管 Redis 的版本可能停留在 7.2 或更早，使用前先确认服务端版本。

## 本地缓存与失效通知的代码骨架

用一个简化的 Spring 示例串起更新和通知：更新时删 Redis 并广播，监听容器收到消息后清除 Caffeine 中的本地副本。实际项目里还要补上 L1 容量和过期配置、序列化以及异常处理。

```java
public void updateProduct(Product p) {
    productMapper.update(p);
    redis.delete("cache:product:" + p.getId());
    // 先删 L2 再广播，通知各实例删除 L1；广播失败时靠 L1 短 TTL 兜底
    redis.convertAndSend("cache:invalidate", "product:" + p.getId());
}

@Bean
RedisMessageListenerContainer cacheInvalidationContainer(RedisConnectionFactory cf,
                                                          LocalProductCache localCache) {
    RedisMessageListenerContainer container = new RedisMessageListenerContainer();
    container.setConnectionFactory(cf);
    container.addMessageListener((message, pattern) -> {
        String key = new String(message.getBody(), StandardCharsets.UTF_8);
        localCache.invalidate(key); // 订阅线程只做轻量操作
    }, new ChannelTopic("cache:invalidate"));
    return container;
}
```

`RedisMessageListenerContainer` 会在断线重连后自动重新订阅，不需要自己写重订阅循环；但监听回调运行在订阅线程上，里面只适合做 `invalidate` 这类内存操作。如果失效通知后还要触发复杂清理，应丢给业务线程池，避免拖慢后续消息消费。

读路径防击穿同样重要。热点 key 失效瞬间可能有大量并发回源，可以在单实例内按 key 做 single-flight：Caffeine 的 `LoadingCache` 对同一个 key 的并发加载有合并机制，第一个线程回源并回填，其余线程等待结果。跨实例再配合逻辑过期：缓存不设真实 TTL，值里带一个逻辑过期时间，发现过期后由一个后台线程异步重建，旧值先继续服务。空值也要缓存一个短 TTL 的占位符防止穿透，TTL 加随机抖动避免同一批 key 同时失效引发雪崩。

## 观测指标与降级开关

多级缓存把一致性问题的范围从 Redis 与数据库之间，扩大到了每个实例内存与数据库之间。适合它的场景是读多写少、能接受秒级最终一致的数据，比如商品详情、配置、类目；账户余额、库存扣减这类强一致数据不要放进 L1。上线前还要评估 JVM 内存和 GC：本地缓存容量必须有上限，容器 cgroup 内存限制下要留出堆外和线程栈的空间，否则缓存反而把服务拖垮。

观测上至少看 L1 命中率、L2 命中率、回源 QPS、失效广播延迟，以及 Redis 连接数、出口流量和内存变化。用客户端缓存时还要监控追踪表大小、失效消息积压和客户端处理耗时，及时清理异常断开的订阅连接；连接重建期间客户端本地缓存会整体失效，短时间内回源量可能突然升高，需要余量。降级开关也要提前准备：Redis 故障时允许短时间依赖本地旧值并熔断回源，比所有请求直接压到数据库安全得多。

## 参考文档

- [Redis Docs — Client-side Caching Introduction](https://redis.io/docs/latest/develop/clients/client-side-caching/)
- [Redis Docs — Redis Functions](https://redis.io/docs/latest/develop/programmability/functions-intro/)
- [Redis Docs — HPEXPIRE Command](https://redis.io/docs/latest/commands/hpexpire/)
- [Spring Data Redis Reference — Pub/Sub Messaging](https://docs.spring.io/spring-data/redis/reference/redis/pubsub.html)
- [Redis Blog — Server-Assisted Client-Side Caching in Python](https://redis.io/blog/redis-assisted-client-side-caching-in-python/)
