---
title: "Redis 五大数据结构与典型缓存场景"
date: 2018-03-17 20:09:00
description: "介绍 Redis 五种基础数据结构的底层编码、常用命令与适用场景，结合缓存读写、过期策略和内存淘汰机制，梳理缓存穿透、击穿与雪崩的应对方式以及常见使用误区。"
categories:
  - 数据与存储
tags:
  - Redis
  - 缓存
cover: /img/covers/redis-data-structures-cache.svg
---

把整个商品对象序列化成 JSON 存进一个 String，字段少、读多写少时最省事；一旦需要频繁修改库存、浏览量这类单个字段，每次都要取出整段 JSON、反序列化、改字段、再序列化写回，多一次序列化开销，并发更新也容易互相覆盖。换成 Hash 后用 `HINCRBY` 就能原子地只更新一个字段。Redis 的五种基础结构各有对应的底层编码和适用场景，选对结构往往比单纯加内存更有效。

<!-- more -->

## 五种结构的底层编码与适用场景

| 结构 | Redis 4.0 中的常见编码 | 典型场景 | 注意点 |
| --- | --- | --- | --- |
| String | int / embstr / raw（SDS） | 缓存 JSON、计数器、验证码、简单锁 | 大 value 序列化开销高，计数用 INCR 原子操作 |
| Hash | ziplist / hashtable | 对象字段、购物车 | 无法给单个 field 设过期时间 |
| List | quicklist | 简单队列、时间线 | 缺少消费确认；3.2 起由 quicklist 统一实现 |
| Set | intset / hashtable | 去重、标签、共同关注 | 大集合做交并差计算会阻塞 |
| ZSet | ziplist / skiplist + dict | 排行榜、范围查询 | 跳表和字典分别支持按 rank 和按 score 查找 |

底层编码的选择原则是省内存。元素少且短的时候，Hash、Set、ZSet 会用紧凑的 ziplist 或 intset 连续存储，超过阈值才转成 hashtable 或 skiplist 加 dict：Hash 对应 `hash-max-ziplist-entries`（默认 512）和 `hash-max-ziplist-value`（默认 64 字节），ZSet 对应 `zset-max-ziplist-entries`（默认 128）和 `zset-max-ziplist-value`（默认 64 字节），Set 全是整数且数量不超过 `set-max-intset-entries`（默认 512）时用 intset。List 在 3.2 之后统一为 quicklist，也就是由多个 ziplist 节点组成的双向链表，默认 `list-max-ziplist-size -2` 表示单个节点约 8KB，`list-compress-depth` 控制中间节点的压缩。String 的值用 SDS 表示，长度不超过 44 字节时使用 embstr 把对象和字符串放在同一块内存里，更长的用 raw。编码转换一般不可逆，可以用 `OBJECT ENCODING key` 查看当前编码；知道这些阈值有用，比如商品字段名很长时，Hash 可能很早就不满足 ziplist 条件，内存占用会明显上升。

```bash
# String：计数器与带过期时间的缓存
SET product:1001:stock 50
INCRBY product:1001:view 1
SET captcha:13800138000 834921 EX 300 NX
OBJECT ENCODING product:1001:stock    # int

# Hash：只更新变化字段
HSET product:1001 stock 49 views 128
HINCRBY product:1001 views 1
OBJECT ENCODING product:1001          # ziplist 或 hashtable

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

除了这五种，还有基于基础结构扩展的能力：Bitmap 用 `SETBIT`/`GETBIT` 做签到和状态统计，非常省内存；HyperLogLog 用 `PFADD`/`PFCOUNT` 做基数统计，固定只占约 12KB，标准误差约 0.81%；GEO 底层用 ZSet 存经纬度编码，支持 `GEOADD`、`GEODIST` 和范围查询。

## 缓存读写模式与异常处理

最常见的模式是旁路缓存：读请求先查 Redis，未命中再查数据库，然后把结果写入缓存并设置过期时间；写请求先更新数据库，再删除缓存。不直接更新缓存，原因在并发写：两个请求的更新顺序与写缓存顺序可能相反，旧值覆盖新值；删除操作更容易保持一致，下次读时再回填。如果先删缓存再更新数据库，读请求恰好在这两步之间把旧值读出来并回填，也会留下脏数据，常见补救是更新数据库后延迟再删一次，或者订阅 binlog 异步删除，一致性要求很高时还需要接受短暂不一致并做好补偿。

缓存穿透指查询根本不存在的 key，每次请求都落到数据库，应对办法是校验参数、把空结果用较短 TTL 缓存，或者在入口加布隆过滤器。布隆过滤器判断不存在一定准确，判断存在有误判率，且删除元素麻烦，适合 id 空间固定的场景。缓存击穿是单个热点 key 恰好过期，大量并发同时重建，可以用互斥锁只放一个请求查库，也可以在 value 里带逻辑过期时间，发现过期后异步刷新、读请求先返回旧值。缓存雪崩是大量 key 同时失效或 Redis 整体不可用，常见处理是给 TTL 加随机抖动、做好主从加 Sentinel 高可用，同时对数据库访问做限流降级和熔断。

```java
private static final String UNLOCK_LUA =
        "if redis.call('get', KEYS[1]) == ARGV[1] then " +
        "return redis.call('del', KEYS[1]) else return 0 end";

// 简化示例：旁路缓存 + 空值缓存 + 互斥重建
public Product getProduct(long id) {
    String key = "product:" + id;
    String json = jedis.get(key);
    if (json != null) {
        return json.isEmpty() ? null : JSON.parseObject(json, Product.class);
    }
    String lockKey = "lock:" + key;
    String token = UUID.randomUUID().toString();
    for (int i = 0; i < 3; i++) {
        if ("OK".equals(jedis.set(lockKey, token, "NX", "PX", 3000))) {
            try {
                json = jedis.get(key);              // 拿锁后双重检查
                if (json != null) {
                    return json.isEmpty() ? null : JSON.parseObject(json, Product.class);
                }
                Product p = productDao.findById(id);
                if (p == null) {
                    jedis.setex(key, 60, "");       // 空值短缓存，防穿透
                    return null;
                }
                int ttl = 600 + ThreadLocalRandom.current().nextInt(120);
                jedis.setex(key, ttl, JSON.toJSONString(p));
                return p;
            } finally {
                jedis.eval(UNLOCK_LUA, Collections.singletonList(lockKey),
                        Collections.singletonList(token));
            }
        }
        try {
            Thread.sleep(50);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("等待缓存重建被中断", e);
        }
    }
    return productDao.findById(id);              // 重试仍拿不到锁，直接查库降级
}
```

这里的锁在 Jedis 2.9 中通过 `jedis.set(key, value, "NX", "PX", 3000)` 对应 Redis 的 `SET key value NX PX` 命令，一次原子地完成加锁和设置过期时间。老写法先 `SETNX` 再 `EXPIRE`，两步之间进程崩溃就会留下永不过期的锁。释放锁时直接 `DEL` 也有隐患：业务执行超过锁租期后，其他线程可能已经拿到新锁，原线程执行完会把别人的锁删掉，所以 value 要放唯一随机串，释放时用 Lua 脚本比较并删除。锁的租期要结合业务耗时评估，不能太长也不能短到频繁被抢占。

## 过期回收、内存淘汰与单线程模型

给 key 设置过期用 `EXPIRE`、`PEXPIRE`、`SET ... EX/PX` 等命令，到期的 key 通过访问时惰性删除加后台定期抽样删除，不需要扫描全库。如果没有显式设置过期，内存又达到 `maxmemory`，就会按 `maxmemory-policy` 淘汰：默认 `noeviction` 直接返回错误；`allkeys-lru` 在所有 key 里近似 LRU；`volatile-lru`、`volatile-ttl`、`volatile-random` 只淘汰设置了过期时间的 key；Redis 4.0 新增了 `allkeys-lfu` 和 `volatile-lfu`，用访问频率计数决定淘汰对象，对偶发批量扫描更不敏感，另外还有 `allkeys-random`。近似 LRU 通过采样 `maxmemory-samples`（默认 5）个 key 选择淘汰对象，并不维护完整链表。如果只配置 `volatile-*` 策略却忘了给缓存设置 TTL，表现就是内存满了但什么都淘汰不掉，写入开始报错。另外 `maxmemory` 的检查基于 Redis 自身统计的内存，持久化 fork 产生的写时复制、内存碎片等不会完全体现在这个数字里，容量规划仍要留余量。

Redis 的命令执行主体是单线程，好处是模型简单、没有锁竞争，代价是一条慢命令会阻塞所有客户端。所以生产上禁止用 `KEYS *` 搜索 key，改用 `SCAN` 游标分批遍历；`SCAN` 在全量遍历期间可能返回重复元素，遍历过程中增删的 key 也可能出现遗漏或额外返回，需要按业务去重。遍历大 Hash 用 `HSCAN`，删除大 key 在 4.0 可以用 `UNLINK` 交给后台线程释放，之前只能尽量拆小或避免使用大 key。批量读写用 `MGET` 或 pipeline 减少网络往返，但一次 pipeline 也不要塞太多命令。把 Redis 当可靠消息队列也要慎重，`LPUSH` 加 `BRPOP` 取走即丢，消费者崩溃就丢消息；至少用 `RPOPLPUSH` 转到处理中列表，处理完再确认，核心业务消息还是交给带持久化和重投机制的专用消息队列更合适。

## 参考文档

- [Redis Docs — SET](https://redis.io/docs/latest/commands/set/)
- [Redis Docs — OBJECT ENCODING](https://redis.io/docs/latest/commands/object-encoding/)
- [Redis Docs — Redis sorted sets](https://redis.io/docs/latest/develop/data-types/sorted-sets/)
- [Redis Docs — Key eviction](https://redis.io/docs/latest/develop/reference/eviction/)
- [Random notes on improving the Redis LRU algorithm — antirez](https://antirez.com/news/109)
