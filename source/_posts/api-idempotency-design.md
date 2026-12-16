---
title: "接口幂等设计：Token、唯一索引与状态机"
date: 2019-11-23 22:24:00
description: "总结前端 Token、数据库唯一索引、状态机和分布式锁四种幂等方案，结合下单与支付回调场景讨论重复请求和失败重试的边界。"
categories:
  - 架构与分布式
tags:
  - 幂等
  - API
cover: /img/covers/api-idempotency-design.svg
---

用户手快点了两次提交，或者网关超时后客户端自动重试，同一笔订单被创建了两条，库存扣了两次。排查时发现接口没有任何去重手段，只靠前端按钮置灰挡重复点击。幂等不是“让接口返回一样的结果”这么简单，它要回答三个问题：重复请求如何识别，重复执行如何拦住，第一次的结果怎么返回给重试方。

<!-- more -->

## 前端 Token 方案：防重复提交

最直观的办法是进入提交页时先向服务端申请一个一次性 Token，服务端把它放进 Redis 并设置过期时间，用户提交时把 Token 带回来。服务端用原子操作判断 Token 是否存在，存在就删除并放行，不存在说明是重复请求，直接返回“请勿重复提交”或者第一次的结果。

这一步必须原子，先 `GET` 再 `DEL` 在两个请求并发时都会读到 Token。Redis 可以用 Lua 脚本保证检查和删除在同一个原子操作里完成：

```lua
-- KEYS[1] = idem:token:{token}
-- 返回 1 表示第一次使用，0 表示已被使用或不存在
if redis.call('EXISTS', KEYS[1]) == 1 then
    redis.call('DEL', KEYS[1])
    return 1
else
    return 0
end
```

```java
private static final String TOKEN_LUA =
    "if redis.call('EXISTS', KEYS[1]) == 1 then redis.call('DEL', KEYS[1]) return 1 else return 0 end";

public boolean consumeToken(String token) {
    Long ok = redisTemplate.execute(TOKEN_SCRIPT,
        Collections.singletonList("idem:token:" + token), (Object) null);
    return ok != null && ok == 1L;
}
```

Token 方案的边界也很明显。如果业务执行时间超过 Token 的 TTL，第二个请求可能通过校验，所以 TTL 要明显长于接口超时时间，必要时在业务处理中续期；Token 通常要绑定用户和业务场景，防止拿到别人的 Token 乱用；用户提交失败后想重试，Token 已经被消费了，体验会变差，另一种做法是消费后把处理结果写入幂等记录，重复请求直接返回结果而不是报错。

## 数据库唯一索引：最后一道防线

前端 Token 能挡住大部分重复点击，但挡不住客户端超时重试、MQ 重复消费、服务重试。真正可靠的幂等约束要落在存储层：给业务唯一键加唯一索引，让数据库做仲裁。订单表的 `order_no`、支付流水表的 `out_trade_no` 都适合作为唯一键，无论请求从哪里来，同一条记录只能插入一次。

```sql
CREATE TABLE pay_order (
  id          BIGINT PRIMARY KEY AUTO_INCREMENT,
  order_no    VARCHAR(64) NOT NULL,
  user_id     BIGINT NOT NULL,
  amount      INT NOT NULL,
  status      TINYINT NOT NULL DEFAULT 0 COMMENT '0-待支付 1-已支付 2-已关闭',
  created_at  DATETIME NOT NULL,
  UNIQUE KEY uk_order_no (order_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

处理方式要看语义：如果是创建类接口，遇到唯一键冲突捕获 `DuplicateKeyException`，查询已有记录返回；如果是更新或回调，用 `INSERT ... ON DUPLICATE KEY UPDATE` 要注意不要误覆盖业务状态。更通用的做法是建一张幂等记录表，主键或唯一键是客户端传入的幂等键，记录状态、请求摘要和结果：

```sql
INSERT INTO idempotent_record (idem_key, status, created_at)
VALUES ('pay:20191123:order-88231', 'PROCESSING', NOW());
-- 插入成功说明首次请求，可以继续处理；唯一键冲突则查询状态
-- status = SUCCESS 时直接返回保存的结果，PROCESSING 时提示稍后重试
```

这里有一个容易忽略的点：唯一索引只能保证“同一业务键只有一条记录”，如果接口会修改其他表的多个步骤，比如同时扣减库存、发优惠券，那每一步都要考虑幂等，或者由流程状态统一驱动。还有，唯一键必须来自客户端或上游的业务单号；如果是服务自己生成的随机 UUID，每次重试都不一样，根本起不到去重作用。

## 状态机与条件更新

支付回调、订单状态流转这类场景，幂等靠状态机最自然。状态只能从合法状态迁移到下一个状态，重复通知到达时条件更新影响行数为 0，直接返回成功即可。

```sql
UPDATE pay_order
SET status = 1, paid_at = NOW()
WHERE order_no = 'ORD201911230001'
  AND status = 0;
```

如果两个支付渠道的回调同时到达，只有一条 SQL 能更新成功（影响行数 1），另一条影响行数为 0。InnoDB 的行锁和当前读保证了这一点，不需要额外的分布式锁。判断幂等成功不能只看有没有抛异常，要看 `affectedRows`；同时要区分“状态已经是我要的目标状态”和“状态处于不允许的终态”，前者返回成功，后者返回明确错误码并告警。状态机适合有明确生命周期的实体，复杂流程最好把每个状态的迁移条件写成表或枚举，避免在业务代码里散落一堆 `if`。

## 分布式锁与常见坑

分布式锁能拦住同一时刻的并发请求，例如用 Redis 的 `SET key value NX PX 30000` 加锁、释放时用 Lua 校验 value 再删除，或者用 ZooKeeper 临时顺序节点。它适合做“同一订单同时只能被一个线程处理”的互斥，但不要把锁当成唯一的幂等手段：锁可能因为超时、客户端 GC 停顿或者 Redis 主从切换而失效，两个线程都可能拿到锁。锁 + 数据库唯一索引或者状态机条件更新，两层配合才稳。

几个实际踩过的坑：锁的粒度要绑到业务对象，按用户 ID 加锁会让同一用户的正常并发操作互相阻塞；锁超时要大于临界区最长耗时，事务尽量短，不要拿着锁做远程调用；重试要有退避和次数上限，下游故障时疯狂重试只会把压力放大；同样的幂等要求也适用于 MQ 消费者，消息重投是常态，消费端也要有唯一键或状态判断；对于丢失响应的场景，客户端重试时应携带同一个幂等键，服务端返回第一次的处理结果，而不是让客户端重新生成一个单号。

幂等的本质是把“可能被执行多次”的请求收敛成“业务上只生效一次”。前端 Token 改善体验，唯一索引兜底，状态机管流转，分布式锁解决并发互斥，按场景组合使用，比指望某一种方案包打天下更现实。
