---
title: "缓存一致性：Cache-Aside、延迟双删与订阅 Binlog"
date: 2020-05-24 16:20:00
description: "分析先删缓存与先更新数据库的并发时序问题，对比延迟双删、订阅 Binlog 失效和版本号三种方案各自的边界，并给出 Cache-Aside 读写代码与 Lua 版本校验实现。"
categories:
  - 数据与存储
tags:
  - Redis
  - 缓存一致性
cover: /img/covers/cache-consistency-patterns.svg
---

数据库已经更新成新价格，缓存里还是旧价格，直到 TTL 过期才恢复，这是 Cache-Aside 最隐蔽的一类问题。代码顺序看起来没问题：更新数据库后删缓存。但把并发请求的时间线摊开就会发现，一个在删缓存之前就已经从数据库读到旧值的读请求，完全可能等到删缓存之后才把旧值写回 Redis，这种“读请求回填旧值”的窗口才是缓存一致性里最难处理的部分。

<!-- more -->

## 先删缓存还是先更新数据库

Cache-Aside 是最常见的用法：读时先查缓存，未命中查库再写缓存；写时更新数据库，然后删除缓存。更新数据库后选择删缓存、不直接更新缓存，是因为更新缓存要处理并发写覆盖顺序，而且缓存里可能放的是多表拼装的数据，计算成本高又不一定有人访问；删除缓存让下次读取时按需回填，逻辑更简单。

讨论一致性，绕不开这些步骤之间插入并发请求会发生什么：

| 写策略 | 典型风险 | 结果 |
| --- | --- | --- |
| 先删缓存，再更新数据库 | 删完缓存后、数据库更新前，读请求加载旧值并回填 | 旧值长期留在缓存，直到 TTL 过期 |
| 先更新数据库，再删缓存 | 读未命中拿到旧值，更新完成后删缓存，读请求再回填旧值 | 窗口更小但仍存在，尤其缓存刚好失效时 |
| 更新数据库，同时更新缓存 | 两个写请求并发，缓存写入顺序可能和数据库提交顺序相反 | 缓存中留下旧值，且涉及多表时难以计算 |

先更新数据库再删缓存通常比先删缓存好，因为“读未命中且恰好并发写”的概率远低于“删缓存后必然存在的一段空窗期”，暴露窗口也短得多。但它并不绝对安全，读请求的“查库 + 写缓存”不是原子操作，只要读请求在写事务提交前读到旧值、又在删除动作之后才写缓存，旧值就会重新覆盖回来。三种补救方案各自覆盖哪一段窗口，可以分开看。

## 延迟双删适合哪些场景

延迟双删的思路是写数据库后删一次缓存，过一段时间再删一次，把慢读回填的旧值清掉。更常见的顺序是“更新数据库并提交、删一次缓存、延迟后再删一次”；也有“更新前先删、更新后再删”的变体，但后者多了一段数据库更新前的空窗，通常不推荐。

```java
@Transactional
public void updatePrice(Long skuId, BigDecimal price) {
    priceMapper.updatePrice(skuId, price);
    final String key = cacheKey(skuId);
    // 必须在事务提交后删缓存；提交前删，其他会话仍可能读到旧值并回填
    TransactionSynchronizationManager.registerSynchronization(
        new TransactionSynchronizationAdapter() {
            @Override
            public void afterCommit() {
                stringRedisTemplate.delete(key);          // 第一次删除
                scheduler.schedule(() -> {                // 第二次延迟删除
                    try {
                        stringRedisTemplate.delete(key);
                    } catch (Exception e) {
                        log.warn("delayed delete failed, key={}", key, e);
                    }
                }, 800, TimeUnit.MILLISECONDS);
            }
        });
}

public PriceVO getPrice(Long skuId) {
    String key = cacheKey(skuId);
    String cached = stringRedisTemplate.opsForValue().get(key);
    if (cached != null) {
        return JSON.parseObject(cached, PriceVO.class);
    }
    PriceVO db = priceMapper.selectById(skuId);
    if (db != null) {
        stringRedisTemplate.opsForValue()
            .set(key, JSON.toJSONString(db), 5, TimeUnit.MINUTES);
    }
    return db;
}
```

这段代码里有两个容易被忽略的细节。删除必须放在事务提交之后：如果 `updatePrice` 在事务里先调用了 `delete`，事务还没提交时另一个读请求查到的仍是旧值，删除动作对它毫无作用，它随后照样把旧值写进缓存。延迟时长只能靠估算，要覆盖“读请求从查库到写缓存完成”的最长耗时，工程上一般给几百毫秒到一秒；遇到慢查询或 GC 停顿，读请求仍可能晚于第二次删除才回填，旧值还是会留下。第二次删除也不能只靠内存里的定时任务，实例重启任务就丢了，最好放进延迟队列或 MQ；同时第二次删除还可能把刚填好的新值删掉，增加一次回源。

所以延迟双删适合改造范围小、能接受偶尔短暂不一致的业务，不能当成强一致方案。它缩小了不一致窗口，但没有消灭这个窗口，TTL 仍然是兜底。

## 订阅 Binlog 异步失效

更解耦的做法是把“删缓存”从业务代码里拿出去。数据库的 binlog 按事务提交顺序记录了每一次数据变更，用 Canal 这类工具订阅 binlog，把变更事件按主键或业务键投递到消息队列，消费端只负责删除对应缓存。

这个方案的好处是业务代码只写数据库，缓存失效由统一链路负责；binlog 对应的事务已经提交，不会出现“删了缓存但事务回滚了”的情况；运营直接改库、跑批脚本刷数据这些绕过业务代码的修改也能覆盖到。为了保持同一个 key 的变更顺序，消息队列要按 key 做分区，消费端删除是幂等的，重复消费最多多删一次。

但它并没有消除缓存一致性问题的根本窗口。binlog 消费是异步的，主库提交到消费端删缓存之间有几十毫秒到几秒的延迟，这段时间读请求仍可能命中旧缓存；更隐蔽的是，读请求在提交前读到旧值、在消费端删除之后才回填的时序依然存在，只是窗口从“业务代码执行期间”换成了“binlog 链路延迟期间”。要缓解，可以在删除后再做一次延迟确认或短 TTL，关键数据则配合版本号；如果是热点 key，删除后瞬间大量请求同时回源，还要用互斥重建或逻辑过期防止缓存击穿把数据库打垮。这套方案只能做到最终一致，给不了实时一致。

## 版本号：把一致性判断放进缓存

想拦住“旧值回写覆盖新值”，可以让数据库每行带一个单调递增的 `version`，缓存里同时存数据和版本号，读路径回填时用 Lua 比较版本，只有待写入版本不小于缓存里的版本才允许覆盖：

```lua
-- KEYS[1] 缓存 hash；ARGV[1] 版本号，ARGV[2] 数据 JSON，ARGV[3] 过期秒数
local oldVersion = redis.call('HGET', KEYS[1], 'version')
if (not oldVersion) or tonumber(ARGV[1]) >= tonumber(oldVersion) then
  redis.call('HSET', KEYS[1], 'version', ARGV[1], 'data', ARGV[2])
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3]))
  return 1
end
return 0
```

关键是写路径不能只删缓存。如果写路径把 key 删空，晚到的旧读请求发现缓存为空，同样会把旧版本写进去，版本比较根本没有对手。写路径提交后应该用同一段 Lua 写入新版本数据，或者写入只带版本号的墓碑标记（数据为空、TTL 短一些），这样旧读请求带着小版本到达时会被挡掉。墓碑的 TTL 要长于最坏情况下旧读回填的延迟，过期之后旧值仍可能占领缓存。

这样即使读请求带着旧值晚到，版本号比较也会把它挡掉。代价是缓存结构从简单字符串变成 hash 或带版本前缀的 JSON，读逻辑要多一次解析和比较，内存开销也更高；而且版本号只能在单表中可靠递增，多表拼装的视图很难定义统一版本，需要退回到删除或短 TTL 策略。如果版本号直接取数据库自增 ID 或秒级更新时间戳，还要注意同一秒多次更新、或者自增 ID 只对单表有效的精度问题。

## 按一致性要求选方案

库存、余额这类强一致场景不要指望 Cache-Aside：扣减要么直接走数据库原子更新，要么用 Redis Lua 做单点原子操作并异步落库，同时接受对账补偿。普通商品、配置、用户资料类读多写少的场景，先用“更新数据库提交后删缓存 + 合理 TTL 兜底”，对一致性更敏感再上 binlog 订阅或版本号。

实践里还有几个容易忽略的地方：删缓存失败不能吞掉异常，数据库已经更新但缓存没删，TTL 就是最后防线，所以 TTL 既不能无限大，也别短到失去缓存意义；如果数据库读写分离，读请求打到有延迟的从库，即使缓存删了也可能从从库读到旧值再写回缓存，这时要么强制关键读走主库，要么结合 GTID 等待从库追上；本地缓存加 Redis 的两级缓存，失效要同时清理两层，通常用消息广播或较短的本地过期时间；延迟任务、消息队列的重试和死信监控要一起设计，别让“最终一致”变成“永远没删”。

选方案时先看业务能容忍多长的旧值窗口：能接受秒级不一致，用删除缓存加 TTL 就够；不能接受读旧值回填，就在版本号或强一致路径上做取舍，同时准备回源保护和对账手段。

## 参考文档

- [Microsoft Learn: Cache-Aside Pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/cache-aside)
- [MySQL 8.0 Reference Manual: The Binary Log](https://dev.mysql.com/doc/refman/8.0/en/binary-log.html)
- [Debezium Blog: Automating Cache Invalidation With Change Data Capture](https://debezium.io/blog/2018/12/05/automating-cache-invalidation-with-change-data-capture/)
- [Yunpeng's Blog: Consistency between Redis Cache and SQL Database](https://yunpengn.github.io/blog/2019/05/04/consistent-redis-sql/)
