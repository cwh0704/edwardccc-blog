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

商品库存放在整段 JSON 中，每次修改都要读回、解析和覆盖，两个并发请求容易丢失更新。改成 Hash 可以原子增加字段，但过期仍作用于整个键。选数据结构时，应把修改粒度、读取范围与过期边界一起考虑，不能只比较单条命令是否方便。

<!-- more -->

## 数据结构与内部编码

字符串适合完整对象、计数和令牌，整数形式可以使用紧凑编码，较短字符串与对象一起分配，更长字符串使用独立存储。哈希适合局部字段修改，小对象使用紧凑列表，字段或值超过阈值后转为哈希表。紧凑编码减少内存，却可能增加查找和移动元素的成本。

列表由快速列表组织多个紧凑节点，适合两端操作；集合对少量整数使用整数集合，其他情况使用哈希表；有序集合的小对象使用紧凑列表，较大对象结合跳表与字典，分别支持有序范围和成员定位。业务结构不变时，内部编码仍可能因数据增长发生转换。

| 结构 | Redis 4.0 常见编码 | 访问粒度 | 失败边界 |
| --- | --- | --- | --- |
| String | int / embstr / raw | 整个值 | 覆盖写丢失并发修改 |
| Hash | ziplist / hashtable | 单字段 | 字段不能独立过期 |
| List | quicklist | 两端与范围 | 取出不等于消费确认 |
| Set | intset / hashtable | 成员与集合运算 | 大集合计算占用主线程 |
| ZSet | ziplist / skiplist | 分数与排名范围 | 同分成员需明确排序 |

### 编码阈值只解释内存变化

默认哈希的紧凑编码上限是五百一十二个字段，每个值最多六十四字节；有序集合的对应元素上限是一百二十八。集合全是整数且数量不超过五百一十二时可用整数集合。超过阈值发生转换后，删除元素通常不会自动缩回原编码，不能据此假定内存立刻减少。

内部编码应通过实际对象检查，不能拿对象个数估算全部内存。字段名、值长度和分配器碎片都会影响占用。结构选择也不能只围绕省空间：一个包含很多字段的哈希，整对象读取会放大网络传输；分页读取可以减小单次工作量，却不提供一致快照。

## 隔离实例验证结构和过期

实验使用 Redis 四点零点八，仅启动本地 Unix 套接字，不监听网络端口。字符串、哈希、队列、集合和排名都使用合成值。临时目录与实例由脚本创建，退出时关闭实例并删除该目录，不扫描或清空已有服务。需要已安装匹配版本的服务端与客户端。

```bash
set -eu
work=$(mktemp -d /tmp/redis-types-lab.XXXXXX)
cleanup() {
  redis-cli -s "$work/redis.sock" shutdown nosave >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
redis-server --port 0 --unixsocket "$work/redis.sock" --unixsocketperm 700 \
  --save "" --appendonly no --dir "$work" --daemonize yes \
  --pidfile "$work/redis.pid" --logfile "$work/redis.log"
r() { redis-cli --raw -s "$work/redis.sock" "$@"; }
for attempt in $(seq 1 50); do
  if r PING >/dev/null 2>&1; then break; fi
  sleep 0.05
done
r PING >/dev/null
r SET lab:counter 50 >/dev/null
r INCRBY lab:counter 1 >/dev/null
printf 'counter=%s encoding=%s\n' "$(r GET lab:counter)" "$(r OBJECT ENCODING lab:counter)"
r HSET lab:profile stock 50 views 128 >/dev/null
r HINCRBY lab:profile stock -1 >/dev/null
printf 'stock=%s encoding=%s\n' "$(r HGET lab:profile stock)" "$(r OBJECT ENCODING lab:profile)"
r RPUSH lab:queue job1 job2 >/dev/null
printf 'pop=%s remaining=%s\n' "$(r LPOP lab:queue)" "$(r LLEN lab:queue)"
r SADD lab:java 1 2 >/dev/null
r SADD lab:redis 2 3 >/dev/null
printf 'intersection=%s\n' "$(r SINTER lab:java lab:redis)"
r ZADD lab:rank 10 alice 20 bob >/dev/null
printf 'top=%s\n' "$(r ZREVRANGE lab:rank 0 0)"
r SET lab:cache v1 EX 60 >/dev/null
if [ "$(r PTTL lab:cache)" -gt 0 ]; then printf 'initial_ttl=positive\n'; fi
r SET lab:cache v2 >/dev/null
printf 'overwrite_ttl=%s\n' "$(r PTTL lab:cache)"
r EXPIRE lab:profile 60 >/dev/null
r HINCRBY lab:profile views 1 >/dev/null
if [ "$(r PTTL lab:profile)" -gt 0 ]; then printf 'hash_ttl=preserved\n'; fi
r SET lab:lock token-b NX PX 60000 >/dev/null
printf 'wrong_owner_unlock=%s\n' "$(r EVAL \
  "if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end" \
  1 lab:lock token-a)"
printf 'lock_owner=%s\n' "$(r GET lab:lock)"
```

本地测试环境实际输出，不固定会随调度变化的剩余毫秒数：

```text
counter=51 encoding=int
stock=49 encoding=ziplist
pop=job1 remaining=1
intersection=2
top=bob
initial_ttl=positive
overwrite_ttl=-1
hash_ttl=preserved
wrong_owner_unlock=0
lock_owner=token-b
```

覆盖字符串后过期消失，修改哈希字段却保留键的过期，这是缓存实现容易忽略的区别。错误持有者无法释放锁，验证了比较与删除必须原子完成。实验没有并发线程，也没有模拟故障切换，不能由这些结果推导分布式锁在主从切换时仍保证互斥。

## 旁路缓存与更新竞态

旁路读取先检查缓存，未命中再查数据库并回填。写入通常先提交数据库，再删除缓存，避免两个写请求按相反顺序覆盖缓存。删除失败必须记录并重试，不能只捕获异常返回成功。缓存键还需要有过期兜底，否则一次失败可能让旧值长期存活。

这种顺序仍有竞态：读请求在数据库提交前取得旧值，随后在删除缓存之后回填，可能再次留下旧数据。延迟补删或提交事件驱动的失效可以缩短窗口，但需要定义事件重试与顺序。要求严格一致的库存和扣款，不应仅依赖缓存中的对象状态作决定。

### 缓存重建需要独立预算

互斥重建应使用原子的带租期设置命令，释放时比较随机令牌。先加锁再设置过期，中间崩溃会留下永久锁；释放时直接删除，可能删掉租期结束后其他请求获得的新锁。持有者执行超时后继续回填，也可能写入旧数据，锁只是降低重复工作，不自动解决版本顺序。

未取得锁的请求应有限等待、返回允许的旧值或受限降级，不能全部直接回源。刷新任务失败时保留旧值需要业务明确允许，空值缓存则要用较短期限。重建锁的租期、查询超时和请求预算应一起设计，避免锁还有效时大量请求已经超时重试。

## 穿透、击穿与淘汰策略

查询不存在的数据会反复未命中，可用参数校验和短期空值缓存拦截。空值不能与合法空对象混淆，新数据创建后也要失效相关空值。布隆过滤适合稳定编号集合，误判会多一次查库，构建不完整或更新失败却可能错误拒绝合法请求，不能只讨论理论误判率。

单个热点到期会引发集中重建，大量键同一时刻到期则放大回源。期限加入抖动、热点提前刷新和数据库入口限流分别解决不同问题。缓存不可用时也要遵守回源预算，客户端无限重试会让请求数增加，数据库和缓存同时承受压力，恢复过程反而更慢。

过期回收结合访问时删除与后台抽样；内存不足时按淘汰策略处理。默认不淘汰会拒绝需要额外内存的写入，仅针对有期限键的策略又可能找不到候选。缓存用途通常需要所有键可被淘汰，但计数器或会话若无法重建，应与可丢弃缓存分开设计。

近似最近使用与最近频繁使用都依赖有限采样，并非完整精确排序。淘汰影响命中率，持久化和复制也不能代替数据库的源数据。内存上限之外还有碎片与写时复制空间，不能把进程占用刚好压到配置上限，容量不足时应优先减少对象范围和并发重建。

## 队列、扫描与结构回退

列表弹出后元素立即离开队列，消费者崩溃没有自动确认和重投。转移到处理中列表后再确认，可以缩小丢失窗口，却还需要超时回收与重复处理控制。重要消息应使用具备确认机制的队列，不能因为单条弹出是原子的就认为消费可靠。

大集合的交并差、全对象读取和批量命令会占用命令执行线程，影响其他客户端。游标扫描允许分批，但遍历期间可能重复返回元素，且不能形成稳定快照。流水线减少往返，不减少服务器工作量，批次仍应限制命令数和响应体积，防止客户端也积压内存。

结构迁移应使用新键前缀，比较完整对象与字段读取的结果后切换。双写时期需要定义版本和旧键失效方式，出现回归时恢复旧读取路径；直接把原字符串改成哈希会让旧客户端得到类型错误。保留短期兼容窗口与明确清理时间，比一次性替换所有键更容易回退。

## 参考文档

- [Redis Docs — SET](https://redis.io/docs/latest/commands/set/)
- [Redis Docs — OBJECT ENCODING](https://redis.io/docs/latest/commands/object-encoding/)
- [Redis Docs — Redis sorted sets](https://redis.io/docs/latest/develop/data-types/sorted-sets/)
- [Redis Docs — Key eviction](https://redis.io/docs/latest/develop/reference/eviction/)
- [Random notes on improving the Redis LRU algorithm — antirez](https://antirez.com/news/109)
