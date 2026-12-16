---
title: "Redis 大 Key 与热 Key 治理"
date: 2022-04-09 22:44:00
description: "从延迟指标与扫描命令入手识别 Redis 大 Key 和热 Key，拆解拆分、压缩、本地缓存、副本读与限流的取舍，并总结删除阻塞、缓存击穿和集群分片倾斜等实践坑点。"
categories:
  - 数据与存储
tags:
  - Redis
  - 性能优化
cover: /img/covers/redis-big-key-hot-key.svg
---

晚上收到告警：Redis 集群某一个分片 CPU 接近打满，其余分片却很空闲，应用侧 P99 从几毫秒涨到一百多毫秒。翻 slowlog 几乎没有记录，因为热 Key 上的单条命令本身都很快，问题出在单线程事件循环被高频命令占满、请求在客户端排队。大 Key 则相反，往往是某条命令执行时间异常长、网络流量突增，或者一次 `DEL` 把整个实例卡住。

<!-- more -->

## 大 Key 与热 Key 的判定和发现

"大"没有统一标准，要看 QPS 和访问方式：一个 50KB 的 String 每秒读 5000 次就是灾难，而一个几十万元素的冷门 Hash 可能一直没人注意。工程上通常设经验阈值：String 超过 10KB，Hash/List/Set/ZSet 元素数超过 5000 或总内存超过 1MB 就值得登记。热 Key 的核心指标是单 Key QPS 远高于均值，并且被打在同一个分片、同一个 CPU 核上（Cluster 模式下 Key 所在 slot 不可拆）。

发现手段要分线上线下：

- `redis-cli --bigkeys` 基于 `SCAN` 和 `TYPE`，每种类型只报告最大的一个 Key，开销可控，但看不到总内存，也不适合高频跑；
- `redis-cli --memkeys`（Redis 6.0 起）用 `MEMORY USAGE` 采样估算内存，采样数用 `--memkeys-samples` 控制；
- 离线分析 RDB（如 rdbtools）更全，但需要在从库或备份上做；
- 热 Key 可以用 `redis-cli --hotkeys`，前提是淘汰策略为 LFU（`allkeys-lfu` 或 `volatile-lfu`），采样窗口可能漏掉短时突发；
- 生产环境更可靠的是客户端 SDK 按比例采样记录 Key 访问，或在代理层统计，成本比 `MONITOR` 可控得多。

```bash
# 扫描大 Key：只报告每类最大的一个，生产建议低峰执行
redis-cli -h 10.0.0.11 -p 6379 --bigkeys -i 0.01

# 按内存估算（Redis 6.0+），每个 Key 采样 5 个元素
redis-cli -h 10.0.0.11 -p 6379 --memkeys --memkeys-samples 5 -i 0.01

# 找出热点 Key，需 maxmemory-policy 为 *-lfu
redis-cli -h 10.0.0.11 -p 6379 --hotkeys
```

注意 `SCAN` 会重复返回 Key，统计时要去重；`--hotkeys` 本身也会增加实例负载，不要在高峰对核心实例执行。延迟排查时把 `latency`、`slowlog`、客户端排队时间和 `INFO commandstats` 放在一起看，才能区分是"命令慢"还是"排队慢"。

## 大 Key 的治理：拆、压、懒删

大 Key 的风险来自四个方面：Cluster 下内存和流量倾斜；单次读写占用大量带宽与序列化时间；`HGETALL`、`DEL`、过期释放阻塞单线程；RDB 写入和主从同步被放大。

治理优先级通常是先"拆"：

1. 大 Hash 按字段分桶，例如按 `crc32(field) % 16` 拆成 16 个 Key，每次只操作一个桶。若为了集群均衡，不要让所有桶共享同一个 hash tag；反过来，若希望同一用户的操作落同一 slot，则保留相同 hash tag。
2. 大 String 如果存的是 JSON 或文档，考虑压缩（LZ4/gzip）后存储，或把正文放大对象存储，Redis 只保存元数据。
3. 读多写少的集合改成分页读取，用 `HSCAN`、`ZRANGE ... LIMIT` 替代全量读取，客户端把批量 `MGET` 切成小批。

删除和过期要走异步释放。Redis 4.0 起支持 `UNLINK`，把 Key 从键空间摘除后由后台线程释放内存；配合配置 `lazyfree-lazy-server-del yes`、`lazyfree-lazy-expire yes`、`lazyfree-lazy-user-del yes`（6.0+）覆盖覆盖写、过期和显式删除场景，从库全量同步清空可用 `replica-lazy-flush`。一个几十万元素的 Hash，直接 `DEL` 在本地测试就能看到事件循环停顿上百毫秒，改成 `UNLINK` 后主线程耗时接近常数。

## 热 Key 的治理：缓存、分散与保护

热 Key 的本质是把所有读压力集中到一个分片，单纯扩容集群并不能解决，因为一个 Key 只能落在一个 slot/分片上。按对一致性的要求取舍：

- **本地缓存**：在应用进程内用 Caffeine 缓存热点数据，TTL 设 1–5 秒，配合 single-flight 防止过期瞬间并发回源。代价是多实例之间短暂不一致，适合商品详情、配置、榜单这类可容忍秒级延迟的数据。
- **副本读**：打开从节点只读（`replica-read-only yes`），客户端对从节点发起 `READONLY` 并从副本读取。它能摊薄读 QPS，但复制延迟会让刚写入的数据读不到，写后立即读的场景要避开。
- **Key 复制打散**：把热点 Key 复制成 N 份（如 `hot:item:1001:0` 到 `:7`），读请求按随机后缀分散到不同 slot 甚至不同节点；写操作或定时刷新时要同步所有副本。这本质是用额外写和一致性换读并发，只适合读多写少。
- **限流与降级**：网关按 Key 或用户维度做令牌桶限流，Redis 客户端设置短超时与有限重试，下游异常时返回本地缓存或兜底值。超时和重试配置不当会让故障放大：客户端一超时就重试，本来只是排队慢的分片被重试流量彻底打垮。

```java
// 本地缓存 + single-flight（Caffeine），示例 TTL 2 秒
Cache<String, String> local = Caffeine.newBuilder()
        .maximumSize(10_000)
        .expireAfterWrite(2, TimeUnit.SECONDS)
        .build();

String getHotValue(String key) {
    // 同一进程内并发 get 会合并为一次 load，降低瞬间回源压力
    return local.get(key, k -> loadFromRedis("hot:item:" + k));
}

// 大 Hash 分桶：字段取模决定落到 16 个 Key 中的哪一个
static String bucketKey(long userId, String field) {
    int bucket = Math.floorMod(field.hashCode(), 16);
    return "user:profile:" + userId + ":" + bucket;
}
```

## 边界与常见坑

热 Key 加本地缓存后，最大的坑是**过期瞬间的击穿**：如果热点 Key 每秒都被大量请求读取，简单 `expireAfterWrite` 仍可能让大批请求同时回源。解决办法是逻辑过期加异步刷新，或者用单飞锁加较长 TTL，刷新失败时继续返回旧值。

第二个坑是把大 Key 拆分后破坏了原有原子性：原本一个 `HSET`/`HMSET` 或 Lua 脚本操作的字段分散到多个 Key，就需要重新设计批量更新和一致性，不能盲目拆。Cluster 模式下多 Key 操作还要求同 slot，拆法要在"分散压力"和"操作原子"之间明确选择。

第三个坑是热 Key 的发现滞后。业务突发（比如整点秒杀、活动推送）出现前并没有访问统计参考，临时靠 `--hotkeys` 往往来不及，需要在业务侧对已知热点维度做白名单预热和本地缓存兜底。最后，监控上除了看实例 CPU，还应关注每个分片的 QPS、网络出入流量、`INFO commandstats` 的单命令耗时和客户端超时率，才能把大 Key 与热 Key 从"整体慢"里分离出来。
