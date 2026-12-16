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

一个商品和配置查询接口平时 QPS 不低，数据量却不大，每次都走 Redis 虽然扛得住，但网络往返、序列化加上 Redis 单线程的出口带宽，让 P99 一直卡在两三毫秒，大促前还要担心热点 key 打满某个分片。后来我们引入本地缓存作为一级缓存，命中率上来了，却立刻遇到新问题：后台修改一条配置后，各实例本地缓存的过期时间不一致，用户刷新几次才能看到新值。

多级缓存的核心难点从来不是“缓存一份到内存”，而是失效通知和一致性边界。正好 Redis 7 几个版本陆续补齐了客户端缓存、Lua 函数和哈希字段过期，我把这套方案整理了下来。

<!-- more -->

## 多级缓存的读写与失效链路

典型结构是 L1 本地缓存（如 Caffeine）+ L2 Redis + 数据库。读路径先查 L1，未命中查 L2，再未命中回源数据库并依次回填；写路径先更新数据库，提交后删除 Redis，再通过 Redis Pub/Sub 通知所有实例失效本地缓存。

这里存在一个经典竞态：实例 A 更新数据库后删除 Redis，但实例 B 在删除之前已经读到旧值，紧接着把旧值写回 Redis，于是缓存里留下脏数据直到 TTL 到期。多级缓存把这个窗口又放大了一层，因为 L1 和 L2 都要删。常见处理方式是删除后延迟几百毫秒再删一次，或者更稳妥地给缓存值带上版本号，回填时用 Lua 比较版本，低于当前版本的旧值不允许覆盖。L1 的 TTL 则作为最后兜底，一般设置得比较短，例如十几秒到一分钟，即使失效消息丢失，脏数据也只会存在有限时间。

Pub/Sub 本身不持久化，实例断线重连期间的消息会丢，所以订阅端必须有重连逻辑，并且接受“靠 L1 短 TTL 收敛”的设计。如果业务对失效延迟极其敏感，可以用 Redis Streams 或者监听 binlog 的方案替代 Pub/Sub，换取可重放能力，但复杂度会上升。

## Redis 7 的三个能力点

**客户端缓存（Client-side Caching）** 是 Redis 7.0 配合 RESP3 引入的能力。客户端执行 `CLIENT TRACKING ON` 后，服务端记录该客户端读过的 key；当这些 key 被修改时，服务端推送失效消息，客户端就可以安全缓存查询结果而不需要业务自己广播通知。它支持普通模式和 BCAST 模式，BCAST 通过订阅前缀广播失效，不需要服务端记录每个 key。这个能力很适合直接用客户端驱动的本地缓存，但接入前要确认所用客户端库的版本和连接池是否支持 RESP3 跟踪，并关注服务端追踪表占用的内存。

**Redis Functions** 也是 7.0 加入的，用来替代 `EVAL`/`SCRIPT LOAD` 的脚本管理方式。函数库通过 `FUNCTION LOAD` 加载后会随 RDB 和 AOF 持久化，并自动复制到副本，不会出现主从切换或重启后 `NOSCRIPT` 找不到脚本的问题。下面这个函数实现了“值等于预期版本才删除”的原子操作，适合缓存失效防覆盖：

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

部署后通过 `FCALL del_if_eq 1 cache:product:42 v3` 调用。注意 Functions 同样运行在 Redis 单线程模型下，库函数里不要写大循环或阻塞命令。

**哈希字段过期**在 Redis 7.4 加入，提供了 `HEXPIRE`、`HPEXPIRE`、`HTTL`、`HPERSIST` 等命令，可以让一个 hash 里不同字段拥有各自的 TTL。以前做一个用户的多项临时属性，要么每个属性一个 key 显得碎片化，要么整个 hash 统一过期；现在可以把同一用户的一组带时效字段放在一个 hash 里：

```bash
HSET user:1001 name "tom" token "t-abc" credits "20"
HEXPIRE user:1001 3600 FIELDS 2 token credits
HTTL user:1001 FIELDS 2 token credits
```

需要留意的是过期字段的清理有惰性和主动两种方式，`HLEN`、`HSCAN` 等命令面对已过期字段时的可见性存在细节差异，不要假设过期瞬间计数就准确，涉及统计逻辑时最好在测试环境验证目标版本的命令行为。另外超大 hash 上设置大量不同过期时间，会增加过期扫描开销，单 key 热写在大 hash 上也会成为瓶颈。

## 本地缓存与失效通知的代码骨架

下面是一个简化的 Java 示例：更新时删 Redis 并广播，监听端清除 Caffeine 中的本地副本。实际项目里还要加上 L1 过期配置、序列化和异常处理。

```java
public void updateProduct(Product p) {
    productMapper.update(p);
    redis.delete("cache:product:" + p.getId());
    // 先删 L2 再广播，通知各实例删除 L1；若广播失败，L1 的短 TTL 仍会兜底
    redis.convertAndSend("cache:invalidate", "product:" + p.getId());
}

@EventListener
public void onInvalidate(String message) {
    // 本地缓存 key 直接与消息中的 key 对齐，移除即可
    localCache.invalidate(message);
}
```

读路径防击穿同样重要。热点 key 失效瞬间可能有大量并发回源，我会在单实例内用按 key 的互斥锁做 single-flight：第一个线程回源并回填，其余线程等待后重查缓存。跨实例再配合逻辑过期——缓存不设真实 TTL，而是值里带一个逻辑过期时间，发现过期后由一个后台线程异步重建，旧值先继续服务。空值也要缓存一个短 TTL 的占位符防止穿透，TTL 加随机抖动避免同一批 key 同时失效引发雪崩。

## 坑点与观测

多级缓存不是默认选项，它把一致性从“Redis 与数据库”之间扩大到了“每个实例内存与数据库”之间。适合它的场景是读多写少、能接受秒级最终一致的数据，比如商品详情、配置、类目；账户余额、库存扣减这类强一致数据不要放进 L1。上线前还要评估 JVM 内存和 GC：本地缓存容量必须有上限，cgroup 内存限制下堆外占用也要算进去，否则缓存反而把服务拖垮。

观测上至少要看 L1 命中率、L2 命中率、回源 QPS、失效广播延迟以及 Redis 的连接数和出口流量变化。如果引入客户端缓存的 TRACKING，还要监控失效消息队列积压和客户端处理是否阻塞，及时清理失效的订阅连接，避免服务端为断开的客户端保留追踪状态。最后准备降级开关：Redis 故障时允许短时间依赖本地旧值并熔断回源，比所有请求直接压到数据库要安全得多。
