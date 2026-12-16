---
title: "分布式锁的几种实现：Redis、ZooKeeper 与数据库"
date: 2019-03-15 23:18:00
description: "对比数据库唯一索引、Redis SETNX 加过期与 Lua 释放、ZooKeeper 临时顺序节点三种分布式锁实现，讨论误删、续期、主从丢锁和脑裂问题，并给出选型与幂等兜底建议。"
categories:
  - 架构与分布式
tags:
  - 分布式锁
  - Redis
cover: /img/covers/distributed-lock-implementations.svg
---

库存扣减在单机时用 `synchronized` 包一下就能跑，服务部署到两台机器后问题出现了：两个请求分别落到不同实例，同时读到库存为 1，各自判断“够扣”然后写回 0，最终卖出去两件。锁的作用域必须覆盖所有会并发修改数据的进程，于是就需要一个所有实例都能访问的锁服务。

<!-- more -->

## 一个好的分布式锁需要什么

至少要满足互斥、不会把别人的锁解开、持有者崩溃后锁能自动释放、等待锁的调用方不会无限忙等，再往上才是性能和可用性。实际选型时容易只看“能不能锁住”，忽略了异常、超时和网络分区这些真正出问题的地方。

## 方案一：数据库唯一索引

最简单的做法是建一张锁表，锁名做唯一索引，插入成功即获得锁：

```sql
CREATE TABLE distributed_lock (
  lock_name  VARCHAR(64) NOT NULL,
  owner      VARCHAR(64) NOT NULL,
  expire_at  DATETIME    NOT NULL,
  PRIMARY KEY (lock_name)
) ENGINE=InnoDB;

-- 拿锁：影响行数为 1 表示成功
INSERT INTO distributed_lock(lock_name, owner, expire_at)
VALUES ('stock:lock:1001', 'instance-a', DATE_ADD(NOW(), INTERVAL 30 SECOND));
```

释放时按 owner 匹配删除：`DELETE FROM distributed_lock WHERE lock_name = ? AND owner = ?`。问题很明显：插入失败就报错，没有排队等待；持有者宕机后锁一直留在表里，需要额外的过期清理任务，而清理任务和业务持有者的超时又可能冲突；如果锁的插入和业务操作放在同一个事务里，在事务提交前其他会话看不到这条锁记录，或者被唯一索引阻塞到提交，锁和业务成败绑在一起，不是好设计。它适合并发很低、不想引入新中间件的场景。相比之下，唯一索引更常见的用途是做业务幂等，而不是做锁。

## 方案二：Redis

Redis 的 `SET key value NX PX 30000` 一条命令同时完成“不存在才设置”和“设置过期时间”（Redis 2.6.12 以后支持），比老早的 `SETNX` 再 `EXPIRE` 两步操作少了一个“设置成功但没来得及设过期就宕机”的窗口。

```java
// Jedis 示例，value 必须是能唯一标识持有者的随机串
String token = UUID.randomUUID().toString();
String result = jedis.set(lockKey, token, SetParams.setParams().nx().px(30000));
if ("OK".equals(result)) {
    try {
        // 执行业务
    } finally {
        // 释放锁：用 Lua 保证“比较 token 与删除”原子执行
        String script = "if redis.call('get', KEYS[1]) == ARGV[1] " +
                        "then return redis.call('del', KEYS[1]) else return 0 end";
        jedis.eval(script, Collections.singletonList(lockKey),
                   Collections.singletonList(token));
    }
}
```

为什么 value 要放 token、删除要用 Lua？如果业务执行超过 30 秒锁自动过期，第二个请求拿到锁，此时第一个请求执行完直接 `DEL` 就会把第二个人的锁删掉。比较 token 再删能避免误删，Lua 保证比较和删除之间不会插入其他命令。另一个办法是续期：后台线程定期检查锁还在并且是自己的，然后把过期时间延长，每次续期也走 Lua。Redisson 这类客户端已经封装了可重入、看门狗续期和公平锁，生产里优先用它而不是手写。

但 Redis 主从是异步复制的：客户端在主节点加锁成功，主节点还没把命令同步给从节点就宕机了，从节点升主后锁不存在，第二个客户端也能加锁成功。要更强的一致性可以上 Redlock 多主方案，但它依赖各节点时钟和网络假设，在 GC 停顿、时钟漂移和网络延迟下是否足够安全一直有争议（Martin Kleppmann 在 2016 年专门写过质疑文章）。我的看法是：把 Redis 锁当作降低并发冲突概率的手段可以，当作绝对互斥的最后防线不行；最后一道防线应当是数据库唯一约束、乐观锁版本号或幂等键。

## 方案三：ZooKeeper 临时顺序节点

ZooKeeper 的做法在前一篇文章里详细写过：所有等待者创建临时顺序节点，序号最小的持有锁，其余监听前一个节点的删除。会话断开（进程崩溃、网络超时）后临时节点被清理，锁自动释放；由于写走多数派确认，不会出现 Redis 主从切换那种丢锁窗口；而且天然支持排队等待，先来的先拿。代价是每次加解锁都要写 ZooKeeper，吞吐和延迟不如 Redis，集群的维护成本也更高。Curator 的 `InterProcessMutex` 已经处理了重入和会话恢复，一般不用自己实现。

## 对比与选择

| 维度 | 数据库 | Redis | ZooKeeper |
| --- | --- | --- | --- |
| 互斥正确性 | 依赖唯一索引，较好 | 主从异步复制有丢锁窗口 | 多数派写入，较好 |
| 性能 | 低 | 高 | 中 |
| 自动释放 | 需额外清理 | TTL 自动过期 | 会话断开自动删除 |
| 等待机制 | 需轮询或阻塞 | 需轮询或订阅 | 监听前驱节点 |
| 运维成本 | 已有数据库即用 | 已有缓存即用 | 需维护 ZK 集群 |

无论哪种锁，都绕不开“业务执行时间超过锁有效期”的问题。解决思路一是续期，二是让锁只保护很短的一段临界区，真正的正确性由业务层的 CAS、版本号或唯一索引兜底。之前项目实践里，高并发的扣减用 Redis 分布式锁削掉大部分冲突，数据库层再留一条 `UPDATE stock SET count = count - 1 WHERE sku = ? AND count >= 1`，这样即使锁在极端情况下失效，库存也不会扣成负数。分布式锁是性能优化和冲突管理手段，不是正确性的唯一保证。
