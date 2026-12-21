---
title: "Redis 大 Key 与热 Key 治理"
date: 2022-04-09 22:44:00
description: "从延迟指标与扫描命令入手识别 Redis 大 Key 和热 Key，拆解拆分、压缩、本地缓存、副本读与限流的取舍，并说明删除阻塞、缓存击穿和集群分片倾斜等常见问题。"
categories:
  - 数据与存储
tags:
  - Redis
  - 性能优化
cover: /img/covers/redis-big-key-hot-key.svg
---

Redis 线上变慢时，慢查询日志里往往什么都没有：热 Key 上的单条命令都很快，问题出在某个分片的单线程事件循环被高频命令占满，请求在客户端排队；大 Key 的表现则不同，常是单条命令耗时突增、网络流量放大，或者一次 `DEL` 把整个实例卡住。两者症状不同，但发现手段和排查指标有重叠，治理思路却完全不一样。

<!-- more -->

## 大 Key 与热 Key 的判定和发现

“大”没有统一标准，要看 QPS 和访问方式：一个 50KB 的 String 每秒读 5000 次就是灾难，而一个几十万元素的冷门 Hash 可能一直没人注意。工程上通常设经验阈值：String 超过 10KB，Hash、List、Set、ZSet 元素数超过 5000 或总内存超过 1MB 就值得登记。热 Key 的核心指标是单 Key QPS 远高于均值，并且集中落在同一个分片、同一个 CPU 核上；Cluster 模式下 Key 所在 slot 不可拆，一个 Key 只能落在一个分片上。

发现手段要分线上和离线：

- `redis-cli --bigkeys` 基于 `SCAN` 和 `TYPE`，每种类型只报告元素最多的一个 Key，开销可控，但报告的是元素数而不是内存占用，也不适合高频跑；
- `redis-cli --memkeys`（Redis 5.0.4 起提供）用 `MEMORY USAGE` 采样估算内存，采样数用 `--memkeys-samples` 控制；
- 离线分析 RDB（如 rdbtools）更全，但需要在从库或备份上做；
- `redis-cli --hotkeys` 可以按访问频率排序找出热点 Key，前提是淘汰策略为 LFU（`allkeys-lfu` 或 `volatile-lfu`），也可以用 `OBJECT FREQ key` 查看单个 Key 的对数访问频率；LFU 计数器会随时间衰减，短时突发不一定能排到前面；
- 生产环境更可靠的是客户端 SDK 按比例采样记录 Key 访问，或在代理层统计，成本比 `MONITOR` 可控得多。

```bash
# 扫描大 Key：只报告每种类型最大的一个，-i 控制每 100 次 SCAN 的间隔
redis-cli -h 10.0.0.11 -p 6379 --bigkeys -i 0.01

# 按内存估算（Redis 5.0.4+ 的 redis-cli），每个 Key 采样 5 个元素
redis-cli -h 10.0.0.11 -p 6379 --memkeys --memkeys-samples 5 -i 0.01

# 查找热点 Key：要求 maxmemory-policy 为 *-lfu
redis-cli -h 10.0.0.11 -p 6379 --hotkeys
```

`SCAN` 会重复返回 Key，统计时要去重；`--hotkeys` 本身也会遍历键空间并增加实例负载，不要在高峰对核心实例执行。在从库上执行扫描前要确认连接允许读从库，Cluster 模式下直接连副本需要先发送 `READONLY`。延迟排查时把 `latency`、`SLOWLOG`、客户端排队时间和 `INFO commandstats` 放在一起看，才能区分是“命令慢”还是“排队慢”。

## 大 Key 的治理：拆、压、懒删

大 Key 的风险来自四个方面：Cluster 下内存和流量倾斜；单次读写占用大量带宽与序列化时间；`HGETALL`、`DEL`、过期释放阻塞单线程；RDB 写入和主从同步被放大。

治理优先级通常是先“拆”：

1. 大 Hash 按字段分桶，例如按字段的 CRC32 取模拆成 16 个 Key，每次只操作一个桶。若为了集群均衡，不要让所有桶共享同一个 hash tag；反过来，若希望同一用户的多个桶落在同一 slot 以便批量操作或 Lua 原子执行，则保留相同的 `{userId}` hash tag，但要接受压力集中在一个分片。
2. 大 String 如果存的是 JSON 或文档，考虑压缩（LZ4、gzip）后存储，或把正文放到对象存储，Redis 只保存元数据。
3. 读多写少的集合改成分页读取，用 `HSCAN`、`SSCAN` 增量遍历，或按排名分段读取 `ZRANGE key start stop`，客户端把批量 `MGET` 切成小批，避免 `HGETALL`、`KEYS` 这类全量命令。

删除和过期要走异步释放。Redis 4.0 起支持 `UNLINK`，把 Key 从键空间摘除后由后台线程释放内存；配合配置 `lazyfree-lazy-eviction yes`、`lazyfree-lazy-expire yes`、`lazyfree-lazy-server-del yes` 以及 6.0 起的 `lazyfree-lazy-user-del yes`，可以覆盖淘汰、过期、覆盖写或重命名和显式删除场景，从库全量同步清空可用 `replica-lazy-flush`。一个几十万元素的 Hash，直接 `DEL` 在本地测试就能看到事件循环停顿上百毫秒，改成 `UNLINK` 后主线程只做键空间摘除，耗时接近常数；不过后台释放期间内存并不会立刻归还，内存水位紧张时仍要配合错峰和限流。

## 热 Key 的治理：缓存、分散与保护

热 Key 把读压力集中到一个分片，单纯扩容集群并不能解决，因为一个 Key 只能落在一个 slot 或分片上。按对一致性的要求，常见的做法有几种：

| 手段 | 做法 | 代价与适用条件 |
| --- | --- | --- |
| 本地缓存 | 在应用进程内用 Caffeine 缓存热点数据，TTL 设 1–5 秒，配合 single-flight 防止过期瞬间并发回源 | 多实例之间有短暂不一致，适合商品详情、配置、榜单这类可容忍秒级延迟的数据 |
| 副本读 | 从节点默认 `replica-read-only yes`，可以把读流量发到副本；非 Cluster 模式直接连接副本即可，Cluster 模式下客户端连接副本后需要先发送 `READONLY` 才允许读 | 能摊薄读 QPS，但复制延迟会让刚写入的数据读不到，写后立即读的场景要避开，必要时可以用 `WAIT` 让写入等待指定数量的副本确认 |
| Key 复制打散 | 把热点 Key 复制成 N 份（如 `hot:item:1001:0` 到 `:7`），读请求按随机后缀分散到不同 slot 甚至不同节点；写操作或定时刷新时同步所有副本 | 用额外的写和一致性换读并发，只适合读多写少 |
| 限流与降级 | 网关按 Key 或用户维度做令牌桶限流，Redis 客户端设置短超时与有限重试，下游异常时返回本地缓存或兜底值 | 超时和重试配置不当会让故障放大：一超时就重试，本来只是排队慢的分片会被重试流量打垮 |

```java
// 本地缓存 + single-flight（Caffeine），示例 TTL 2 秒
Cache<String, String> local = Caffeine.newBuilder()
        .maximumSize(10_000)
        .expireAfterWrite(2, TimeUnit.SECONDS)
        .build();

String getHotValue(String key) {
    // 同进程内同一 key 的并发 load 会合并，但 loader 变慢会阻塞等待中的线程
    return local.get(key, k -> loadFromRedis("hot:item:" + k));
}

// 大 Hash 分桶：按字段的 CRC32 取模，落到 16 个 Key 中的一个
static String bucketKey(long userId, String field) {
    CRC32 crc = new CRC32();
    crc.update(field.getBytes(StandardCharsets.UTF_8));
    int bucket = (int) (crc.getValue() % 16);
    return "user:profile:" + userId + ":" + bucket;
}
```

## 缓存击穿与原子性

热 Key 加本地缓存后，最常见的问题是过期瞬间的击穿：Caffeine 的 `get(key, loader)` 能把单进程内同一 Key 的并发加载合并，但多实例仍会同时回源；如果缓存条目集中过期，回源流量会同时打到同一个 Redis 分片。解决办法是逻辑过期加异步刷新，或者用单飞锁加较长 TTL，刷新失败时继续返回旧值；loader 抛异常时 Caffeine 不会缓存异常，必须捕获并降级，否则异常会直接穿透到业务线程。

拆大 Key 时还容易破坏原有的原子性：原本一个 `HSET`、`HMSET` 或 Lua 脚本操作的字段分散到多个 Key，就需要重新设计批量更新和一致性，不能盲目拆。Cluster 模式下多 Key 操作还要求同 slot，拆法要在“分散压力”和“操作原子”之间明确选择。

热 Key 的发现也常常滞后。业务突发（比如整点秒杀、活动推送）出现前并没有访问统计数据可依，临时靠 `--hotkeys` 往往来不及，需要在业务侧对已知热点维度做白名单预热和本地缓存兜底。监控上除了看实例 CPU，还应关注每个分片的 QPS、网络出入流量、`INFO commandstats` 的单命令耗时、复制延迟和客户端超时率，才能把大 Key 与热 Key 从“整体慢”里分离出来。大 Key 治理要把单次操作和内存释放拆小，热 Key 治理要把读压力从单个分片摊开；前者改数据布局，后者改流量路径。

## 参考文档

- [Redis Docs — Diagnosing Latency Issues](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/latency/)
- [Redis Docs — SCAN Command](https://redis.io/docs/latest/commands/scan/)
- [Redis Docs — UNLINK Command](https://redis.io/docs/latest/commands/unlink/)
- [Redis Blog — The Little-Known Feature of Redis 4.0 That Will Speed Up Your Applications](https://redis.io/blog/the-little-known-feature-of-redis-4-0-that-will-speed-up-your-applications/)
- [Alibaba Cloud Community — A Detailed Explanation of the Detection and Processing of BigKey and HotKey in Redis](https://www.alibabacloud.com/blog/a-detailed-explanation-of-the-detection-and-processing-of-bigkey-and-hotkey-in-redis_598143)
