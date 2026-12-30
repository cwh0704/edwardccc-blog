---
title: "MySQL 锁机制：行锁、间隙锁与死锁排查"
date: 2019-05-17 12:27:00
description: "梳理 InnoDB 的记录锁、间隙锁、临键锁和意向锁，结合一个没走索引导致全表加锁的案例，说明如何阅读死锁日志、定位等待的索引与锁，并给出减少死锁的实践建议。"
categories:
  - 数据与存储
tags:
  - MySQL
  - 锁
cover: /img/covers/mysql-locks-gap-lock-deadlock.svg
---

并发压测时，两个更新逻辑差不多的事务互相等待，`SHOW ENGINE INNODB STATUS` 显示双方都在等对方的锁，最后 InnoDB 回滚了其中一个。排查后发现其中一条更新按没有索引的字段过滤，在可重复读隔离级别下，InnoDB 扫描并锁住了整张表的记录和间隙。MySQL 的锁不是抽象地“锁一行”，它锁的是索引。

<!-- more -->

## InnoDB 行锁的几种形态

InnoDB 的锁按粒度分表级和行级。表级有意向共享锁 IS、意向排他锁 IX，以及元数据锁 MDL；行级主要是共享锁 S 和排他锁 X。事务更新行前先给表加意向锁，表示“我在表里有行锁”，这样表级锁（DDL、`LOCK TABLES`）不用逐行检查就能判断兼容性。MDL 由表访问自动加，长事务持有 MDL 读锁会阻塞 DDL，DDL 等 MDL 写锁期间又会挡住后续查询，比行锁等待更容易造成雪崩。

行锁加在索引记录上，按范围分三种。**记录锁（Record Lock）**锁住某条索引记录，唯一索引等值查询命中时只加这一条记录的锁，这是最轻的情况；**间隙锁（Gap Lock）**锁住索引记录之间的开区间，阻止其他事务往里插入，不阻止更新已有记录，不同事务的间隙锁互相兼容；

**临键锁（Next-Key Lock）**是记录锁加它前面的间隙，也是 RR 下区间扫描的默认加锁单位，比如索引值有 10、20、30，锁住 20 的临键锁范围大致是 `(10, 20]`。

还有一个特殊的**插入意向锁**，属于间隙锁的一种：事务准备在某个间隙中插入记录时申请，多个插入意向锁彼此兼容，但如果目标间隙已被其他事务加了间隙锁或临键锁，插入就要等待。唯一键冲突检查时，也会对冲突记录加 S 锁。

间隙锁只在可重复读（RR）下用于普通扫描；切到读已提交（RC）后，搜索和索引扫描不再加间隙锁，但外键约束检查和唯一键冲突检查仍会使用间隙锁。RC 能减少大部分间隙锁和死锁，但涉及唯一键并发插入或外键时仍可能卡住。

RC 下扫描未锁定行时，Server 层判断不符合 `WHERE` 条件后会通过 `unlock_row` 提前释放该行锁；而半一致性读针对的是 `UPDATE` 遇到已被其他事务锁定的行：InnoDB 会返回该行最新已提交版本交给 Server 层判断，不匹配就直接跳过不加锁，匹配才重新尝试加锁并进入等待，进一步缩小锁等待范围。

要区分快照读和当前读：普通 `SELECT` 走 MVCC 快照，不加锁；`SELECT ... FOR UPDATE`、MySQL 8.0 的 `SELECT ... FOR SHARE`（5.7 及更早写 `LOCK IN SHARE MODE`）、`UPDATE`、`DELETE` 是当前读，会加锁。RR 下快照读不加锁是 MVCC 避免读写互斥的基础，但在同一个事务里混用当前读和快照读，读到的版本可能对不上。

## 案例：没走索引的更新锁住了整张表

```sql
-- 示例表：user_id 和 status 都没有索引
CREATE TABLE account (
  id BIGINT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  balance DECIMAL(12,2) NOT NULL,
  status TINYINT NOT NULL
) ENGINE=InnoDB;

-- 事务 A：先锁一条主键记录，再按无索引字段批量更新
BEGIN;
UPDATE account SET balance = balance - 10 WHERE id = 100;
UPDATE account SET status = 2 WHERE user_id = 1001;

-- 事务 B：顺序相反，先按无索引字段更新，再更新那条主键记录
BEGIN;
UPDATE account SET status = 2 WHERE user_id = 1002;
UPDATE account SET balance = balance - 10 WHERE id = 100;
```

`user_id` 没有索引，B 的第一条语句只能全表扫描聚簇索引（如果没有显式主键，InnoDB 会生成隐藏的聚簇索引）。在 RR 下，UPDATE 对扫描到的每条记录及其前面的间隙都加临键锁，效果接近锁住整张表；它扫到 `id = 100` 时发现 A 持有该记录的 X 锁，于是等待，但此时已经把前面扫过的行都锁住了。A 的第二条语句同样从表头开始全表扫描，遇到 B 持有的记录也开始等待，形成环路，InnoDB 只能回滚其中一个事务。

给 `user_id` 加上索引后，B 的扫描只锁匹配的 `user_id = 1002` 记录及相邻间隙，不会碰到 `id = 100`；拆开更新顺序、缩短事务也能降低概率。没走索引的 WHERE 条件会把行锁放大成表级效果，加了索引之后仍要小心非唯一索引等值更新锁住匹配记录前后的间隙。

另一个常见误解是“按唯一索引更新不存在的记录不加锁”。实际上唯一索引等值查询且记录不存在时，InnoDB 会对记录应该所在的间隙加间隙锁；非唯一索引等值查询则锁住匹配记录以及前后的间隙。

排查锁等待时，8.0 查询 `performance_schema.data_locks` 和 `data_lock_waits`（或 `sys.innodb_lock_waits`），5.7 查询 `information_schema.INNODB_LOCKS` 和 `INNODB_LOCK_WAITS`，用索引、锁类型和等待关系定位阻塞事务，并与执行 SQL 对照。

## 读懂死锁日志

`SHOW ENGINE INNODB STATUS\G` 的 `LATEST DETECTED DEADLOCK` 段会给出最近一次死锁的两个事务、各自持有和正在等待的锁、执行的 SQL。要看完整历史，可以打开 `innodb_print_all_deadlocks = ON`，每次死锁都会写入错误日志，开启后注意日志轮转和磁盘占用。

```sql
SHOW ENGINE INNODB STATUS\G

-- 关键信息一般是这个形状（简化）：
-- TRANSACTION 4210, ACTIVE 3 sec
-- *** (1) HOLDS THE LOCK(S):
-- RECORD LOCKS space id 56 page no 5 n bits 72 index PRIMARY of table `app`.`account`
--   lock_mode X locks rec but not gap
-- *** (1) WAITING FOR THIS LOCK TO BE GRANTED:
-- RECORD LOCKS ... index idx_user ... lock_mode X locks gap before rec
-- *** (2) HOLDS THE LOCK(S): ...
```

读日志时关注三件事：两个事务各自持有和等待的是哪个索引、哪种锁（`rec but not gap` 是记录锁，`gap before rec` 是间隙锁，没有后缀的 `X` 是临键锁），以及对应的 SQL。

常见死锁模式有三类：两个事务以相反顺序更新同一组行；唯一索引上不存在的记录被并发插入，双方先拿到间隙锁再申请插入意向锁互相等待；一个事务锁住二级索引范围，另一个走主键更新同一批数据，形成交叉等待。定位到 SQL 和索引之后，可检查更新顺序、扫描范围与唯一键冲突对应的修复路径。

## 减少死锁的几条做法

- 让 WHERE 条件命中索引，避免全表扫描扩大锁范围；能用主键或唯一索引等值查询时锁最轻。
- 同一业务固定更新顺序，批量更新按主键排序后分批提交，缩短持锁时间。
- 事务尽量短，不要在事务里做远程调用、发消息或等待用户输入；能拆成小事务就拆。
- 重复插入先用唯一约束兜底，冲突时用 `INSERT ... ON DUPLICATE KEY UPDATE`，它对冲突记录加排他锁，普通 `INSERT` 加的是共享锁，能减少一类互相等待；应用层仍要捕获唯一键异常。
- 隔离级别要有明确选择：必须防范幻读、沿用默认行为就用 RR；如果大部分业务是等值操作，可以在评估后切到 RC 减少间隙锁和死锁，但要接受幻读风险并确保 `binlog_format=ROW`（8.0 默认就是 ROW），同时留意唯一键冲突和外键仍会加间隙锁。

InnoDB 的死锁检测默认开启（`innodb_deadlock_detect = ON`），检测到环路会选择代价较小的事务回滚；锁等待超时默认 50 秒（`innodb_lock_wait_timeout`）。应用层需捕获死锁异常（错误码 1213）并按业务幂等语义重试；固定更新顺序、缩短事务和改善索引后，仍要处理未被消除的死锁失败。

## 参考文档

- [MySQL 8.0 Reference Manual — InnoDB Locking](https://dev.mysql.com/doc/refman/8.0/en/innodb-locking.html)
- [MySQL 8.0 Reference Manual — Locks Set by Different SQL Statements in InnoDB](https://dev.mysql.com/doc/refman/8.0/en/innodb-locks-set.html)
- [MySQL 8.0 Reference Manual — Deadlocks in InnoDB](https://dev.mysql.com/doc/refman/8.0/en/innodb-deadlocks.html)
- [InnoDB locks and deadlocks with or without index](https://www.percona.com/blog/innodb-locks-deadlocks-without-index-different-isolation-level/)
- [Minimize MySQL Deadlocks with 3 Steps](https://percona.community/blog/2018/09/24/minimize-mysql-deadlocks-3-steps/)
