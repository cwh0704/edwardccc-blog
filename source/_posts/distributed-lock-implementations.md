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

库存扣减在单机时用 `synchronized` 就能防住，服务部署到两台机器后问题出现了：两个请求分别落到不同实例，同时读到库存为 1，各自判断“够扣”然后写回 0，最终卖出去两件。锁的作用域必须覆盖所有会并发修改数据的进程，于是就需要一个所有实例都能访问的锁服务。

<!-- more -->

## 锁的租约与基本要求

基本要求是互斥、不会把别人的锁解开、持有者崩溃后锁能自动释放、等待的一方不会无限忙等。再往上才看性能和可用性。实际选型时容易只看“能不能锁住”，忽略超时、异常和网络分区这些真正出问题的地方。

还要先接受一个前提：任何带自动过期的锁都有租约（lease）的概念。持锁方因为 Full GC、网络延迟或进程挂起，可能在锁已经过期之后才继续执行操作，此时第二个人已经拿到锁，两个人的临界区就重叠了。换一种“更绝对”的锁解决不了这类问题。可行的办法是给每次加锁分配单调递增的令牌（fencing token），或者让最终写入的存储层带条件校验，拒绝旧的持有者。

## 数据库唯一索引

最简单的是建一张锁表，锁名做唯一索引，插入成功即获得锁：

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

-- 释放：必须带上 owner，防止删掉别人的锁
DELETE FROM distributed_lock WHERE lock_name = ? AND owner = ?;
```

这套做法的问题很明显：插入失败直接报错，没有排队；持有者宕机后锁留在表里，需要额外的过期清理任务，清理时机又可能和业务执行冲突；更隐蔽的是事务边界，如果锁表和业务写入放在同一个事务里，提交前其他会话看不到锁记录，但再次插入同一个主键会被唯一索引检查阻塞，一等等到事务提交或回滚，等于把锁和业务成败绑在一起。比较正确的用法是把“插锁”单独放在一个自动提交或 `REQUIRES_NEW` 的短事务里，拿到锁后再开业务事务，业务结束再释放。

MySQL 还提供 `GET_LOCK(name, timeout)` / `RELEASE_LOCK(name)` 会话级咨询锁，获取成功返回 1、超时返回 0，连接断开自动释放；它绑定在单个连接上，用连接池时容易和事务错位，也不适合跨库场景。总体看，唯一索引更适合做业务幂等，而不是高并发互斥锁。

## Redis：SET NX PX 与 Lua 释放

Redis 的 `SET key value NX PX 30000` 一条命令同时完成“不存在才设置”和“设置过期时间”（Redis 2.6.12 起支持），比早年的 `SETNX` 再 `EXPIRE` 两步操作少了一个“设置成功但没来得及设过期就宕机”的窗口。

```java
// Jedis 示例：value 使用唯一 token 标识持有者
String token = UUID.randomUUID().toString();
String lockKey = "lock:stock:1001";
String result = jedis.set(lockKey, token, SetParams.setParams().nx().px(30000));
if ("OK".equals(result)) {
    try {
        // 执行业务
    } finally {
        // 用 Lua 保证“比较 token 与删除”原子执行
        String script = "if redis.call('get', KEYS[1]) == ARGV[1] then " +
                        "return redis.call('del', KEYS[1]) else return 0 end";
        jedis.eval(script, Collections.singletonList(lockKey),
                Collections.singletonList(token));
    }
}
```

value 放 token、删除用 Lua，解决的是误删：业务执行超过 30 秒锁自动过期，第二个请求拿到锁，第一个请求执行完直接 `DEL` 就会把第二个人的锁删掉。比较 token 再删除避免误删，Lua 保证比较和删除之间不会插入其他命令。另一个问题是业务执行时间可能确实超过有效期，需要在后台线程定期检查锁还是自己的并续期，续期同样用 Lua。Redisson 已经封装了可重入（Hash 结构记录重入次数）、看门狗续期（默认锁 30 秒，每 10 秒续一次，仅在未显式指定 `leaseTime` 时生效）和基于 pub/sub 的等待通知，生产里优先用它而不是手写。

Redis 主从是异步复制的：客户端在主节点加锁成功，主节点还没把命令同步给从节点就宕机，从节点升主后锁不存在，第二个客户端也能加锁成功。Redlock 方案要求向多数个独立的 Redis 主节点加锁，试图绕开单点主从切换的问题，但它依赖节点时钟与进程停顿足够可控的假设；2016 年围绕 Redlock 的公开争论指出，GC 停顿、网络延迟和时钟漂移都可能让两个客户端同时以为自己持锁，而且它不提供单调递增的 fencing token。较务实的结论是：Redis 锁可以当作降低并发冲突概率的手段，不能当作绝对互斥的最后防线；最后的正确性应由数据库唯一约束、乐观锁版本号或条件更新来兜底。

## ZooKeeper 临时顺序节点

ZooKeeper 实现分布式锁的标准做法是借助临时顺序节点：所有等待者在锁路径下创建临时顺序节点，序号最小的持有锁，其余人只监听前一个节点的删除事件。会话断开（进程崩溃、网络超时）后临时节点被清理，锁自动释放；写操作走多数派确认，不会出现 Redis 主从切换那种丢锁窗口；而且天然支持先来先得，不需要轮询。代价是每次加锁、解锁都要写 ZooKeeper，吞吐和延迟不如 Redis，集群维护成本也更高。Curator 的 `InterProcessMutex` 处理了重入和会话恢复，一般不用自己实现。

## 对比与选择

| 维度 | 数据库 | Redis | ZooKeeper |
| --- | --- | --- | --- |
| 互斥正确性 | 依赖唯一索引，较好 | 主从异步复制有丢锁窗口 | 多数派写入，较好 |
| 性能 | 低 | 高 | 中 |
| 自动释放 | 需额外清理 | TTL 自动过期 | 会话断开自动删除 |
| 等待机制 | 需轮询或阻塞 | 需轮询或订阅 | 监听前驱节点 |
| 运维成本 | 已有数据库即用 | 已有缓存即用 | 需维护 ZK 集群 |

无论哪种锁，都绕不开“业务执行时间超过锁有效期”的问题。解决思路一是续期，二是让锁只保护很短的一段临界区，正确性最终交给业务层的条件更新或唯一约束。高并发扣减的一个常见组合是 Redis 锁挡住大部分冲突，数据库再保留一条带条件的更新：

```sql
UPDATE stock SET count = count - 1
WHERE sku = 'SKU-1001' AND count >= 1;
-- 检查影响行数：为 0 说明库存不足，或并发下已经被别人扣完
```

这样即使锁在极端情况下失效，库存也不会扣成负数。分布式锁是性能优化和冲突管理手段，不是正确性的唯一保证；需要跨系统绝对互斥时，要么给操作配 fencing token 让存储层校验，要么回到单点串行化或数据库约束。

## 参考文档

- [Redis Docs — SET](https://redis.io/docs/latest/commands/set/)
- [Redis Docs — Distributed Locks with Redis](https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/)
- [MySQL 8.0 Reference Manual — Locking Functions](https://dev.mysql.com/doc/refman/8.0/en/locking-functions.html)
- [Apache ZooKeeper 3.4.13 Recipes — Locks](https://zookeeper.apache.org/doc/r3.4.13/recipes.html#sc_recipes_Locks)
- [How to do distributed locking](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)
- [Is Redlock safe?](https://antirez.com/news/101)
