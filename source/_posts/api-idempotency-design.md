---
title: "接口幂等设计：Token、唯一索引与状态机"
date: 2019-11-23 22:24:00
description: "总结前端 Token、数据库唯一索引、状态机和分布式锁四种幂等方案，结合下单与支付回调场景说明重复请求、并发冲突和失败重试的边界。"
categories:
  - 架构与分布式
tags:
  - 幂等
  - API
cover: /img/covers/api-idempotency-design.svg
---

用户手快点了两次提交，或者网关超时后客户端自动重试，同一笔订单被创建两条，库存扣了两次。很多接口只靠前端按钮置灰挡重复点击，接口本身没有去重手段。幂等要回答三个问题：重复请求怎么识别，重复执行怎么拦住，第一次的结果怎么返回给重试方。

<!-- more -->

## 前端 Token 方案：防重复提交

最直观的办法是进入提交页时先向服务端申请一次性 Token，服务端把它放进 Redis 并设置过期时间，用户提交时把 Token 带回来。服务端用原子操作判断 Token 是否存在，存在就删除并放行，不存在说明是重复请求，直接返回“请勿重复提交”或第一次的结果。

这一步必须原子，先 `GET` 再 `DEL` 会在两个并发请求下都读到 Token。Redis 用 Lua 脚本可以把检查和删除放在同一个原子操作里完成：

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
private static final DefaultRedisScript<Long> CONSUME_TOKEN = new DefaultRedisScript<>(
    "if redis.call('exists', KEYS[1]) == 1 then " +
    "redis.call('del', KEYS[1]) return 1 " +
    "else return 0 end", Long.class);

public boolean consumeToken(String token) {
    Long result = stringRedisTemplate.execute(
        CONSUME_TOKEN, Collections.singletonList("idem:token:" + token));
    return result != null && result == 1L;
}
```

Token 方案的边界也要想清楚。如果业务执行时间超过 Token 的 TTL，第二个请求可能通过校验，TTL 要明显长于接口超时时间；Token 要绑定用户和业务场景，防止拿到别人的 Token 乱用；更大的体验问题是第一次请求执行失败后 Token 已经被消费，用户重试会一直提示重复提交。常见改法是消费 Token 时除了删除，还把状态写入幂等记录，例如把 `idem:token:{token}` 设为 `PROCESSING` 并延长 TTL，处理完写入结果；重复请求看到 `PROCESSING` 返回“处理中，请稍候”，看到结果就直接返回第一次的结果。

## 数据库唯一索引：最后一道防线

前端 Token 能挡住大部分重复点击，却挡不住客户端超时重试、MQ 重复消费、服务间重试。真正可靠的幂等约束要落在存储层：给业务唯一键加唯一索引，让数据库做仲裁。订单表的 `order_no`、支付流水表的 `out_trade_no` 都适合作为唯一键，无论请求从哪里来，同一条记录只能插入一次。

```sql
CREATE TABLE pay_order (
  id          BIGINT PRIMARY KEY AUTO_INCREMENT,
  order_no    VARCHAR(64) NOT NULL,
  user_id     BIGINT NOT NULL,
  amount      INT NOT NULL COMMENT '金额，单位分',
  status      TINYINT NOT NULL DEFAULT 0 COMMENT '0-待支付 1-已支付 2-已关闭',
  created_at  DATETIME NOT NULL,
  UNIQUE KEY uk_order_no (order_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

创建类接口遇到唯一键冲突时，捕获 `DuplicateKeyException` 后查询已有记录返回即可。并发下两个请求同时插入同一个键，后到的那个会在唯一索引的锁上等待先到的事务结束，然后再报冲突；所以业务事务要尽量短，别让唯一键插入等待一个长事务。还有一个细节：如果当前事务前面已经做过普通 `SELECT`，InnoDB 可重复读下的快照已经建立，后续普通查询可能看不到并发事务刚提交的那一行，失败后要查已有记录，用 `SELECT ... FOR UPDATE` 走当前读，或者把查询放到独立事务里。

如果是更新或回调，用 `INSERT ... ON DUPLICATE KEY UPDATE` 要小心不要误覆盖业务状态：它的影响行数在插入时为 1、更新时为 2、值未变化时为 0，不能只看是否报错。更通用的做法是建一张幂等记录表，主键是客户端传入的幂等键，同时保存请求摘要、状态和结果：

```sql
CREATE TABLE idempotent_record (
  idem_key     VARCHAR(128) NOT NULL,
  request_hash CHAR(64)     NOT NULL COMMENT '请求参数摘要，防止同键不同内容',
  status       TINYINT      NOT NULL DEFAULT 0 COMMENT '0-处理中 1-成功 2-失败',
  result_json  TEXT         NULL,
  expire_at    DATETIME     NOT NULL,
  created_at   DATETIME     NOT NULL,
  PRIMARY KEY (idem_key),
  KEY idx_expire (expire_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO idempotent_record (idem_key, request_hash, status, expire_at, created_at)
VALUES ('pay:order-88231', 'b7c4e1f0a2d34c56', 0, NOW() + INTERVAL 1 DAY, NOW());
-- 插入成功说明首次请求，继续处理；唯一键冲突则查询已有记录
```

冲突查询时先比较 `request_hash`，同一个幂等键带了不同参数应直接拒绝，而不是返回上一次的结果；状态为处理中时返回“稍后重试”，状态为成功时直接返回保存的结果。处理中的记录要设置租约时间，实例宕机后允许超时接管，避免记录永远卡在处理中。`expire_at` 配合定时任务清理过期记录，表才不会无限膨胀。

这里还有一个容易忽略的点：唯一索引只保证“同一业务键只有一条记录”，如果接口会修改多张表，比如同时扣库存、发优惠券，每一步都要有幂等保护，或者由流程状态统一驱动。唯一键必须来自客户端或上游的业务单号；服务自己生成的随机 UUID 每次重试都不一样，起不到去重作用。对外接口通常约定客户端在请求头里带一个 `Idempotency-Key`，支付类接口还要把它和商户订单号一起落库。

## 状态机与条件更新

支付回调、订单状态流转这类场景，幂等靠状态机最自然。状态只能从合法状态迁移到下一个状态，重复通知到达时条件更新影响行数为 0，直接返回成功：

```sql
UPDATE pay_order
SET status = 1, paid_at = NOW()
WHERE order_no = 'ORD201911230001'
  AND status = 0;
```

两个支付渠道的回调同时到达时，只有一条 SQL 能更新成功（影响行数 1），另一条影响行数为 0，InnoDB 的行锁和当前读保证了这一点，不需要额外的分布式锁。判断是否幂等成功不能只看有没有抛异常，要看 `affectedRows`；同时要区分“状态已经是目标状态”和“状态处于不允许的终态”，前者按幂等成功返回，后者要返回明确错误码并告警。另一个容易误判的点是 JDBC 驱动默认返回的是匹配行数而不一定是实际改动行数（MySQL Connector/J 默认开启 `CLIENT_FOUND_ROWS` 的语义），所以把“当前状态”写进 `WHERE` 条件里，用是否匹配到合法前态来判断，比比较新旧值可靠。

状态机适合有明确生命周期的实体，复杂流程最好把每个状态的迁移条件和目标状态写成表或枚举，集中校验，避免在业务代码里散落一堆 `if`。如果一次状态迁移还要联动其他表，比如把订单改为已支付并扣减库存，需要把这些写操作放进同一个本地事务，跨服务的部分交给本地消息表或可靠消息。

## 分布式锁与常见坑

分布式锁能拦住同一时刻的并发请求，例如用 Redis 的 `SET key value NX PX 30000` 加锁、释放时用 Lua 校验 value 再删除，或者用 ZooKeeper 临时顺序节点。它适合做“同一订单同时只能被一个线程处理”的互斥，但不要把锁当成唯一的幂等手段：锁可能因为超时、客户端 GC 停顿或者 Redis 主从切换而失效，两个线程都可能进入临界区。锁的 value 应是唯一标识，释放时比对 value，避免删掉别人的锁；临界区耗时不确定时，要么用看门狗续期，要么把锁的过期时间设得远大于最长耗时。锁加数据库唯一索引或状态机条件更新，两层配合才稳。

几个实际中容易踩的坑：锁的粒度要绑到业务对象，按用户 ID 加锁会让同一用户的正常并发操作互相阻塞；锁超时要大于临界区最长耗时，事务尽量短，不要拿着锁做远程调用；重试要有退避和次数上限，下游故障时疯狂重试只会把压力放大；同样的幂等要求也适用于 MQ 消费者，消息重投是常态，消费端也要有唯一键或状态判断，而且最好在业务事务提交后再确认消费位点；对于请求丢失响应的场景，客户端重试时应携带同一个幂等键，服务端返回第一次的处理结果，而不是让客户端重新生成单号。

幂等的本质是把“可能被执行多次”的请求收敛成“业务上只生效一次”。前端 Token 改善体验，唯一索引兜底，状态机管流转，分布式锁解决并发互斥，按场景组合使用，比指望某一种方案包打天下更现实。

## 参考文档

- [Stripe API Reference — Idempotent requests](https://docs.stripe.com/api/idempotent_requests)
- [Redis Docs — SET](https://redis.io/docs/latest/commands/set/)
- [RFC 7231 — HTTP/1.1 Semantics and Content, Section 4.2.2 Idempotent Methods](https://www.rfc-editor.org/rfc/rfc7231.html#section-4.2.2)
- [Stripe Blog — Designing robust and predictable APIs with idempotency](https://stripe.com/blog/idempotency)
- [Amazon Builders' Library — Making retries safe with idempotent APIs](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/)
