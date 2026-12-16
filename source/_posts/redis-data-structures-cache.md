---
title: "Redis 五大数据结构与典型缓存场景"
date: 2018-03-17 20:09:00
description: "介绍 Redis 五种基础数据结构的底层编码、常用命令与适用场景，结合缓存读写、过期策略和内存淘汰机制，总结缓存穿透、击穿与雪崩的应对方式以及常见使用误区。"
categories:
  - 数据与存储
tags:
  - Redis
  - 缓存
cover: /img/covers/redis-data-structures-cache.svg
---

做一个商品详情缓存时，我图省事把整个商品对象序列化成 JSON，用 String 存进 Redis。后来需求只是频繁改库存和浏览量，每次都要取出整段 JSON、反序列化、改字段、再序列化写回，既啰嗦又有并发覆盖的问题。把对象拆成 Hash 用 `HINCRBY` 之后，一行命令就完成了计数更新。借这个例子，把 Redis 五种基础结构的底层实现、适用场景，以及过期淘汰和缓存异常一起梳理一遍。

<!-- more -->

## 五种结构：不只是五种命令

| 结构 | 常见底层编码 | 典型场景 | 注意点 |
| --- | --- | --- | --- |
| String | int / embstr / raw（SDS） | 缓存 JSON、计数器、验证码、简单锁 | 大 value 序列化开销高，计数用 INCR 原子操作 |
| Hash | ziplist / hashtable | 对象字段、购物车 | 无法给单个 field 设过期时间 |
| List | ziplist / linkedlist / quicklist | 简单队列、时间线 | 缺少消费确认；3.2 起用 quicklist 平衡内存与性能 |
| Set | intset / hashtable | 去重、标签、共同关注 | 大集合做交并差计算会阻塞 |
| ZSet | ziplist / skiplist + dict | 排行榜、范围查询 | 跳表加字典分别支持按 rank 和按 score 查找 |

底层编码的选择原则是省内存。元素少且短的时候，Hash、List、Set、ZSet 会用紧凑的 ziplist 连续存储，超过 `hash-max-ziplist-entries`、`hash-max-ziplist-value` 等阈值才转为 hashtable、linkedlist 或 skiplist；Set 的元素全是整数时用 intset。String 的字符串值由 SDS 表示，根据长度选择 embstr 或 raw，计数类内容才用 int。知道编码切换阈值很有用，例如同样存商品字段，字段名很长时可能很早就撑出 ziplist，反而更费内存。除了这五种，还存在 Bitmap、HyperLogLog 和 GEO 这些基于基础结构扩展出来的能力。

```bash
# String：计数器与带过期时间的缓存
SET product:1001:stock 50
INCRBY product:1001:view 1
SET captcha:13800138000 834921 EX 300 NX

# Hash：只更新变化字段
HSET product:1001 stock 49 views 128
HINCRBY product:1001 views 1
HGETALL product:1001

# List：简单队列，阻塞消费
LPUSH queue:order 1002
BRPOP queue:order 5

# Set：标签去重与交集
SADD tag:java 1001 1002
SINTER tag:java tag:redis

# ZSet：排行榜
ZADD rank:product 3200 1001
ZREVRANGE rank:product 0 9 WITHSCORES
```

## 缓存读写模式与异常处理

最常见的模式是旁路缓存：读请求先查 Redis，未命中再查数据库，然后把结果写入缓存并设置过期时间；写请求先更新数据库，再删除缓存。为什么是删缓存而不是更新缓存？并发写时两个请求的更新顺序和写缓存顺序可能相反，导致旧值覆盖新值，删除操作更容易保持一致，下次读时再回填。如果先删缓存再更新数据库，读请求恰好在这两步之间把旧值回填，也会留下脏数据；常见补救是更新数据库后延迟再删一次，或者依赖删除失败重试的消息队列，要求极高时配合 binlog 订阅。

缓存穿透指查询根本不存在的 key，每次请求都落到数据库，应对办法是校验参数、把空结果用较短 TTL 缓存、或者在入口加布隆过滤器。缓存击穿是单个热点 key 恰好过期，大量并发同时重建，可以用互斥锁只放一个请求查库，也可以用逻辑过期：value 里带过期时间，发现过期后异步刷新，读请求先返回旧值。缓存雪崩是大量 key 同时失效或者 Redis 整体不可用，关键是给 TTL 加随机抖动、做好 Redis 高可用（当时一般用 Sentinel 主从），并对数据库访问做限流降级。

```java
// 简化示例：旁路缓存 + 空值缓存 + 互斥重建，真实代码需补异常处理和锁归属校验
public Product getProduct(long id) {
    String key = "product:" + id;
    String json = jedis.get(key);
    if (json != null) {
        return json.isEmpty() ? null : JSON.parseObject(json, Product.class);
    }
    String lockKey = "lock:" + key;
    SetParams params = new SetParams().nx().px(3000);
    if ("OK".equals(jedis.set(lockKey, "1", params))) {
        try {
            Product p = productDao.findById(id);
            if (p == null) {
                jedis.setex(key, 60, "");        // 空值短缓存，防穿透
                return null;
            }
            int ttl = 600 + ThreadLocalRandom.current().nextInt(120);
            jedis.setex(key, ttl, JSON.toJSONString(p));
            return p;
        } finally {
            jedis.del(lockKey);                  // 示例简化：先判断持有者再删除更安全
        }
    }
    try { Thread.sleep(50); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    return getProduct(id);                       // 示例简化：实际要限制重试次数
}
```

这里的锁用 `SET key value NX PX` 原子地实现，但释放时直接 `DEL` 有隐患：如果业务执行超过 3 秒，锁已经过期，其他线程拿到新锁，原线程执行完把别人的锁删掉了。更稳妥的写法是 value 放唯一随机串，释放时用 Lua 脚本比较并删除，业务超时时间也要评估清楚。

## 过期、淘汰与单线程模型

给 key 设置过期用 `EXPIRE`、`PEXPIRE`、`SET ... EX` 等命令，到期的 key 通过访问时惰性删除加后台定期抽样删除，不需要扫描全库。如果没有显式设置过期，内存又达到 `maxmemory`，AOF/RDB 用的内存和缓存共用限额，此时会根据 `maxmemory-policy` 淘汰：`noeviction` 直接报错，`allkeys-lru` 在全部 key 里近似 LRU，`volatile-lru` 只淘汰设了过期时间的 key，还有 random 和 volatile-ttl 几种。只设 `volatile-*` 策略却忘了给缓存加 TTL，表现就是内存满了但什么都淘汰不掉，写入开始失败。Redis 4.0 还增加了 LFU 策略，对访问频次更敏感。

Redis 的命令执行主体是单线程，好处是实现简单、没有锁竞争，代价是一条慢命令会阻塞所有客户端。所以生产上禁止用 `KEYS *` 搜 key，改用 `SCAN` 游标分批遍历；遍历大 Hash 用 `HSCAN`；删除大 key 在 4.0 可以用 `UNLINK` 交给后台线程，之前则只能尽量拆小。批量读写用 pipeline 或 `MGET` 减少往返，但一次 pipeline 也不要塞太多命令。把 Redis 当可靠消息队列也要慎重，`LPUSH` 加 `BRPOP` 取走即丢，消费者崩溃就丢消息，至少用 `RPOPLPUSH` 转到处理中列表，核心业务消息还是交给 RabbitMQ、Kafka 这类具备确认和重投机制的组件更合适。
