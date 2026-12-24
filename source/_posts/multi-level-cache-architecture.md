---
title: "多级缓存架构：本地缓存、Redis 与 CDN"
date: 2021-10-04 23:13:00
description: "从 CDN、本地缓存到 Redis 的分层职责讲起，分析旁路缓存的并发一致性与失效广播，梳理穿透、击穿、雪崩和热点防护，并结合 Caffeine 讨论容量规划与回源降级。"
categories:
  - 架构与分布式
tags:
  - 缓存
  - 架构
cover: /img/covers/multi-level-cache-architecture.svg
---

运营改了一个首页商品的价格，用户端十分钟后才生效。逐层排查会发现 CDN 缓存了 5 分钟，回源后网关的本地缓存又拦了 5 分钟，再往后才是 Redis。多层缓存把热点请求的响应时间压到毫秒级，但每一层都引入独立的失效窗口；只想着“多加一层更快”，结果得到的就是叠在一起的脏数据时间。

做多级缓存，先要把各层的边界分清：CDN 离用户最近但失效最慢，本地缓存最快但每个实例各存一份，Redis 共享但多了一跳网络和分片约束。职责划分、一致性、异常流量防护和容量规划，这四块是这套架构里最容易出问题的地方。

<!-- more -->

## 三层缓存的职责划分

CDN 适合图片、脚本、样式这类带内容哈希的静态资源，以及允许短暂延迟的公共页面或公开接口。它按 URL 和查询参数缓存，命中后请求根本不会回到机房；代价是清理一次缓存要传播到多个边缘节点，实时性差，而且带用户身份、按 Cookie 变化的内容不能随便放进去，需要正确处理 `Vary` 或干脆不缓存。

本地缓存位于应用进程内，访问是内存读取，适合配置、类目、榜单头部这类体量不大、读多写极少、实例间短时间不一致可接受的数据。容量受 JVM 堆限制，存太多会挤压业务内存并让 GC 变差，而且每个实例各有一份，失效要通知所有实例。Redis 是共享缓存，适合商品、库存、用户会话、计数等需要跨实例保持一致视图的热点数据，容量可以水平扩展，但每次访问都有网络往返，单个热点 Key 在集群模式下只由一个分片承载，仍然可能成为瓶颈。

| 层级 | 典型内容 | 失效方式 | 一致性特点 |
| --- | --- | --- | --- |
| CDN | 静态资源、公开页面 | TTL、版本化 URL、主动刷新 | 最慢，刷新有传播延迟 |
| 本地缓存 | 配置、类目、超热只读数据 | 短 TTL + 广播通知 | 实例间短暂不一致 |
| Redis | 商品、库存、会话 | 删除失效 + TTL 兜底 | 共享视图，需处理并发回填 |
| 数据库 | 源数据 | 事务提交 | 最终事实来源 |

## 旁路缓存与失效传播

缓存最常用的是旁路模式：读请求未命中时查数据库并回填缓存；写请求先更新数据库，再删除缓存。为什么不直接更新缓存？两个并发写请求在更新数据库之后各自写缓存，执行顺序可能和数据库提交顺序相反，谁后到谁覆盖，最终缓存停在一个旧值上；删除缓存则让下一次读自然回填最新数据。

“先删缓存再更新数据库”也有漏洞：删完缓存、数据库还没提交时，读请求未命中，查到的还是旧数据并回填，更新完成后缓存里就留下了旧值。先更新数据库后删缓存同样存在竞态：读请求先查到旧值、写请求完成更新并删掉缓存、读请求再把旧值写回去。常见缓解手段有三种：延迟双删，更新后删除一次，过一小段大于主从延迟的时间再删一次；基于 binlog 的异步失效，用 Canal 之类的工具监听变更事件再通过队列删除缓存，重试和顺序由消息系统保证；给缓存值带版本号，回填时校验版本。无论哪种方案，都要保留 TTL 作为最终兜底，异步通知丢失、订阅连接断开时，TTL 是唯一自动恢复的办法。

本地缓存的一致性多了一层广播。数据库更新并删除 Redis 后，通过 Redis Pub/Sub 或消息队列通知所有应用实例清理本地条目。Pub/Sub 是发后即忘的，订阅断线期间的失效消息收不到，所以本地缓存的 TTL 要短，例如几十秒到两分钟，广播只用来把不一致窗口从分钟级缩短到秒级。实例重启后本地缓存为空，最好在启动阶段按热点 Key 预热，避免启动瞬间流量全部穿透到 Redis 或数据库。

```java
public class ProductLocalCache {
    private final LoadingCache<Long, Product> cache = Caffeine.newBuilder()
            .maximumSize(10_000)
            .expireAfterWrite(Duration.ofMinutes(2))
            .recordStats()
            .build(this::loadThrough);

    private Product loadThrough(Long id) {
        CacheEntry<Product> entry = redisCache.get(id); // 未命中返回 null；命中空值占位时 isEmpty() 为 true
        if (entry != null) {
            return entry.isEmpty() ? null : entry.value();
        }
        Product value = db.queryProduct(id);
        if (value != null) {
            redisCache.set(id, value, Duration.ofMinutes(15));
        } else {
            // 查无结果时写短 TTL 空值占位，防止缓存穿透
            redisCache.setEmpty(id, Duration.ofSeconds(30));
        }
        return value;
    }

    public Product get(Long id) {
        return cache.get(id);
    }

    public void onInvalidate(Long id) {
        cache.invalidate(id); // 收到广播只清本机，Redis 删除由写路径负责
    }
}
```

Caffeine 的 `LoadingCache.get` 在同一个 Key 未命中时只会让一个线程加载，其余线程等待结果，实例内不会出现数百个线程同时回源；但多个实例仍然会各自查一次 Redis 或数据库，必要时还要在回源路径上加分布式互斥或概率提前刷新。本地缓存的值尽量放不可变对象，避免调用方修改缓存中的集合导致状态互相污染。`recordStats()` 默认不开，开了才能取到命中率和加载耗时，接入监控后比凭感觉调容量可靠。

静态资源的 CDN 策略则和动态数据相反：文件名带内容哈希，就可以设置很长的缓存时间并标记 `immutable`，版本更新靠换 URL 完成；入口 HTML 和带业务数据的接口用短 TTL 或不缓存。

```nginx
# 文件名带内容哈希：长期缓存，内容变更通过新文件名生效
location ~* ^/assets/.*\.[0-9a-f]{8}\.(js|css|png|svg)$ {
    add_header Cache-Control "public, max-age=31536000, immutable";
}

# 入口 HTML：浏览器和 CDN 都不长缓存
location = /index.html {
    add_header Cache-Control "no-cache, max-age=0, must-revalidate";
}
```

这里不要同时写 `expires 30d` 和 `add_header Cache-Control`，`expires` 自己会生成一条 `Cache-Control: max-age=...`，再加 `add_header` 会在响应里出现两个同名字段。只留一条 `Cache-Control` 更清晰，也避免代理或浏览器解析行为不一致。

## 穿透、击穿、雪崩与热点

缓存穿透是查询大量不存在的 Key，每次都落到数据库。处理方式是校验参数、对空结果也做短缓存，或者在前面加布隆过滤器拦截明显不存在的 ID；空缓存时间要短，避免新数据写入后长时间读不到。布隆过滤器有误判且不方便删除元素，数据更新频繁时要么重建，要么使用计数布隆过滤器。

缓存击穿是单个热点 Key 过期的瞬间，大量并发请求同时回源。除了前面说的单机内加锁，还可以用“逻辑过期”：缓存里保存值和逻辑过期时间，过期后仍然先返回旧值，同时由一个线程异步刷新。这样牺牲一点新鲜度换取响应稳定，适合价格、榜单这类可以容忍秒级延迟的页面。跨实例的分布式锁要设置合理超时和降级路径，不能因为抢锁失败就让请求无限等待。

缓存雪崩是一大批 Key 集中失效，或者 Redis 整体不可用，流量瞬间压到数据库。预防手段包括给 TTL 加随机抖动、在低峰预热、限制同时回源的并发数。Redis 故障时，本地缓存能挡住一部分热点，其余请求要靠超时、熔断和限流保护数据库，必要时返回旧值或默认值，避免线程全部卡在取缓存上。

热点 Key 的热度还会被分片放大：Redis Cluster 里一个 Key 只属于一个槽位、一个节点，单 Key 的 QPS 上限就是那个节点的处理能力。读多写少的热点可以加本地缓存，或者把 Key 复制成带随机后缀的多个副本分散到不同槽位，读时随机挑一个；复制会让更新涉及多个 Key，一致性更难保证。命令层面可以开启 LFU 淘汰策略后用 `redis-cli --hotkeys` 找出热 Key，再针对性处理；这个命令依赖 LFU 策略，并且需要遍历键空间，最好在从库或低峰执行。

## 容量规划与回源保护

本地缓存的容量要按实际对象大小估算，不能拍一个条数。一个商品对象序列化后约 2KB，缓存一万个约 20MB 原始数据，算上对象头、索引和序列化开销按两倍估，对单实例堆内存来说尚可；如果缓存的是包含上百个 SKU 的大对象，条数不大也可能撑爆堆。可以用 Caffeine 的 `maximumWeight` 配合按字节称重的 `weigher`，把内存预算变成硬约束；`maximumWeight` 和 `maximumSize` 不能同时设置，需要选一个口径，然后观察命中率和 Full GC。

Redis 侧要明确 `maxmemory` 和淘汰策略。默认策略是 `noeviction`，达到上限后写命令会直接报错，纯缓存实例应明确设成 `allkeys-lru` 或 `allkeys-lfu`；与持久化数据混部时用 `volatile-*` 只淘汰带过期时间的 Key，更好的办法是拆分实例。线上监控至少看内存使用、碎片率、命中率和被淘汰 Key 数：

```bash
redis-cli INFO memory | grep -E 'used_memory_human|maxmemory_human|mem_fragmentation_ratio'
redis-cli INFO stats | grep -E 'keyspace_hits|keyspace_misses|evicted_keys'
```

如果 `evicted_keys` 持续增长、命中率下滑，说明容量不足或淘汰策略不合适，此时加本地缓存只能缓解部分热 Key，根本还是要扩容或缩短数据保留周期。`mem_fragmentation_ratio` 长期偏高则要看内存分配器碎片和批量删除带来的空洞。回源保护方面，应用连接 Redis 的超时和重试要短，缓存不可用时快速降级到本地缓存或数据库限流，写路径在数据库提交后把删除缓存的消息投递到可靠队列重试，同步删除失败不能直接丢掉。多级缓存不要求每一层都 100% 命中，只要每一层清楚自己挡什么流量、失效窗口有多长、失效时谁兜底；这几件事定义清楚，价格更新十分钟不生效这类问题才有办法定位和收敛。

## 参考文档

- [Caffeine Wiki — Design](https://github.com/ben-manes/caffeine/wiki/Design)
- [Redis Documentation — Key eviction](https://redis.io/docs/latest/develop/reference/eviction/)
- [Redis Documentation — Redis cluster specification](https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/)
- [Cloudflare Docs — Default Cache Behavior](https://developers.cloudflare.com/cache/concepts/default-cache-behavior/)
- [USENIX NSDI 2013 — Scaling Memcache at Facebook](https://www.usenix.org/system/files/conference/nsdi13/nsdi13-final170_update.pdf)
