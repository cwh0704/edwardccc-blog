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

库存只剩一件，两个实例同时读取并写回，单机同步无法阻止跨进程竞争。分布式锁可以减少临界区重叠，但自动过期、会话丢失和网络分区会改变所有权。设计时需要同时回答谁持有锁、持有多久，以及旧持有者恢复后还能不能写数据。

<!-- more -->

## 所有者标识与租约是两种约束

锁服务至少需要互斥、按所有者释放、崩溃后可回收和有界等待。随机 token 用来区分每次加锁尝试，进程名或线程名不能代替它。同一进程重试得到新租约时，也应使用新的标识，否则旧请求的释放可能删除新请求的锁。

租约让持有者崩溃后锁能自动释放，也留下停顿窗口。进程暂停超过有效期，新持有者开始执行，旧持有者恢复后仍可能继续写入。比较 token 再释放只能防止误删，不能撤销旧请求已经发给数据库或远程系统的操作。

续期可以降低正常长任务失去租约的概率，但续期线程也会受 GC、调度与网络影响。拿锁、续期超时意味着结果不确定，不能直接视为失败后无条件重试。等待也要有截止时间，锁服务本身故障时应快速返回明确状态，避免请求堆积。

隔离旧写入需要 fencing token：每次授予锁得到单调递增序号，受保护的存储拒绝比已接受序号更旧的请求。随机所有者标识没有顺序，不能用作 fencing；客户端本地时间也不能可靠地产生全局顺序。校验必须位于真正发生副作用的系统。

## 数据库锁表与事务边界

唯一索引可以把同名锁的竞争变成一次原子插入。锁表保留所有者和到期时间，释放时带上所有者。例子使用 MySQL，展示语句和约束，没有在数据库服务上运行。

```sql
CREATE TABLE distributed_lock (
  lock_name VARCHAR(64) NOT NULL,
  owner VARCHAR(64) NOT NULL,
  expire_at DATETIME NOT NULL,
  PRIMARY KEY (lock_name)
) ENGINE=InnoDB;

INSERT INTO distributed_lock(lock_name, owner, expire_at)
VALUES ('stock:1001', 'instance-a:attempt-01', DATE_ADD(NOW(), INTERVAL 30 SECOND));

DELETE FROM distributed_lock
WHERE lock_name = 'stock:1001' AND owner = 'instance-a:attempt-01';
```

未提交的锁记录不对普通读取可见，但另一个事务插入相同主键仍会受到唯一索引锁阻塞。把锁表写入与业务放在同一事务，实际形成的等待可能持续到提交或回滚。若采用显式租约表，应使用短事务处理租约，并对等待与清理另行管理。

到期行不会自动消失。先读取再删除会与续期竞争，清理或接管必须带上到期条件和当前所有者，在单条更新或受控事务内完成。时间比较尽量使用数据库的同一时间源，仍不能保证已经过期的业务进程停止执行。

业务数据就在同一个数据库时，行锁或带版本的条件更新通常更直接。`GET_LOCK` 是单个服务器上的会话级锁，事务提交不会自动释放，连接池归还连接前必须在同一会话释放。主从切换也不能假定原会话锁被新服务器继承。

## Redis 原子加锁与旧持有者释放

### SET 的原子性覆盖到哪里

`SET key value NX PX` 同时完成不存在检查和有效期设置，避免 `SETNX` 成功后进程退出、过期时间尚未设置的窗口。成功返回 OK，竞争失败为空结果。网络超时则可能已经执行，需要按本次 token 查验，不能把超时当成“肯定没有锁”。

释放需要 Lua 原子比较 token 并删除。先 GET 再 DEL 存在竞态：读取后锁过期，新持有者加锁，再执行 DEL 就误删新锁。续期也需要同样的比较边界，并在确认仍持有锁时才延长租约。

### 用真实过期验证误删防护

在本地 Redis 容器执行。使用一秒租约，只等待确认键确实过期，不模拟 GC，也不测延迟。容器内命令避免依赖宿主机 redis-cli，退出时自动清理独立实验容器。

```bash
set -eu
docker run -d --name redis-lock-lab "${REDIS_IMAGE:-redis:5.0.3}" > /dev/null
trap 'docker rm -fv redis-lock-lab > /dev/null 2>&1' EXIT
r() { docker exec redis-lock-lab redis-cli --raw "$@"; }
key=lock:stock:1001
for i in $(seq 1 50); do
  if r GET "$key" > /dev/null 2>&1; then break; fi
  test "$(docker inspect -f '{{.State.Running}}' redis-lock-lab)" = true
  sleep 0.1
done
r GET "$key" > /dev/null
r SET "$key" owner-a NX PX 1000
busy=$(r SET "$key" owner-b NX PX 30000)
printf 'contender=%s\n' "${busy:-nil}"
test -z "$busy"
expired=false
for i in $(seq 1 100); do
  if test -z "$(r GET "$key")"; then expired=true; break; fi
  sleep 0.05
done
test "$expired" = true
printf 'expired=%s\n' "$expired"
r SET "$key" owner-b NX PX 30000
release='if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end'
old=$(r EVAL "$release" 1 "$key" owner-a)
printf 'old-release=%s\n' "$old"
test "$old" = 0
owner=$(r GET "$key")
printf 'owner=%s\n' "$owner"
test "$owner" = owner-b
released=$(r EVAL "$release" 1 "$key" owner-b)
printf 'new-release=%s\n' "$released"
test "$released" = 1
```

本地测试环境预期输出，Redis 服务实验未完成：

```text
OK
contender=nil
expired=true
OK
old-release=0
owner=owner-b
new-release=1
```

若得到这组结果，旧请求释放返回零且新 token 仍在，可以验证比较与删除保护了新的锁记录。本次没有取得完整实测输出，也没有测试业务写入、续期、主从切换或网络分区。改成无条件 DEL 会删除新锁，这种反向验证应仅在独立实验键上执行。

Redis 主从异步复制可能在主节点故障后丢失尚未复制的锁，新主又授予相同锁。多数独立节点加锁的方案仍涉及时钟、网络和进程停顿假设。高安全要求不能仅靠客户端认为“加锁成功”，应让数据约束承担最后的校验。

封装库可以提供可重入和看门狗续期，但需要确认显式租约是否关闭自动续期、续期失败如何通知业务。线程退出并不等于远程操作已撤销。锁服务资源告警或连接池耗尽时，无限等待续期会进一步扩大故障。

## ZooKeeper 的排队与会话边界

所有等待者在同一路径下创建临时顺序节点，最小序号持锁，其余只监听前驱删除。前驱在读取列表与注册监听之间消失时，存在性检查返回空，应立即重新排序，不能继续等待一个已经发生的事件。

写入通过多数派确认，临时节点绑定会话，短暂断连不会立即删除。会话失效后节点被清理，但客户端进程未必同时停止。旧持有者即使本地仍保留节点路径，也不能继续宣称持锁；重新连接需要重新读取状态，过期会话需要重新参与竞争。

单纯依靠选出的新持有者，仍无法阻止旧进程访问外部存储。顺序号可以作为令牌来源，但父路径被删除重建、序号生命周期变化时，要避免重新使用旧序号。需要跨生命周期的序号设计，并由被保护资源检查，而非只在客户端比较。

回调线程不适合直接执行长业务。它要及时处理会话与节点事件，再把状态变化交给工作线程。业务取消信号可以缩短重叠时间，不能保证已经发出的外部请求立刻停止，重试和补偿仍需业务键约束。

## 用最终数据约束确定选型

| 实现 | 所有权依据 | 自动释放 | 最后仍需处理的故障 |
| --- | --- | --- | --- |
| 数据库唯一锁表 | 唯一键与 owner | 需到期清理 | 清理竞争、旧持有者写入 |
| Redis 租约 | NX 与随机 token | TTL | 异步复制丢锁、超期执行 |
| ZooKeeper 顺序节点 | 多数派写入与候选顺序 | 会话过期 | 旧进程未停、令牌复用 |

单次库存扣减可以由数据库一条条件更新完成，不一定需要额外锁。若还涉及多步外部动作，则先定义业务状态与幂等键，再用锁减少冲突。增加一个锁服务，不能让多个存储系统自动成为一个事务。

MySQL 条件更新例子同时限制库存与接受的令牌。更大的令牌写入后，旧令牌不再有更新资格；存储只记住已经接受的最大值，令牌授予和传递路径也必须可靠。该 SQL 为未执行的示例，不作为 Redis 实验的数据库证据。

```sql
CREATE TABLE stock (
  sku VARCHAR(32) PRIMARY KEY,
  quantity INT NOT NULL,
  last_fence BIGINT NOT NULL
) ENGINE=InnoDB;
INSERT INTO stock VALUES ('SKU-1001', 2, 0);

UPDATE stock SET quantity = quantity - 1, last_fence = 8
WHERE sku = 'SKU-1001' AND quantity >= 1 AND last_fence < 8;
SELECT ROW_COUNT();

UPDATE stock SET quantity = quantity - 1, last_fence = 7
WHERE sku = 'SKU-1001' AND quantity >= 1 AND last_fence < 7;
SELECT ROW_COUNT();
```

锁状态不确定时，应停止发起新的副作用并查询业务结果。恢复或回滚锁实现前，排空旧持有者，保留兼容的业务约束，再逐步切换新请求。只删除全部锁键会立刻制造重叠临界区，不能当成常规故障恢复手段。

## 参考文档

- [Redis Docs — SET](https://redis.io/docs/latest/commands/set/)
- [Redis Docs — Distributed Locks with Redis](https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/)
- [MySQL 8.0 Reference Manual — Locking Functions](https://docs.oracle.com/cd/E17952_01/mysql-8.0-en/locking-functions.html)
- [Apache ZooKeeper 3.4.13 Recipes — Locks](https://zookeeper.apache.org/doc/r3.4.13/recipes.html#sc_recipes_Locks)
- [How to do distributed locking](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)
- [Is Redlock safe?](https://antirez.com/news/101)
