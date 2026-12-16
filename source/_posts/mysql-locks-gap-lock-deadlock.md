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

一次并发压测时，两个更新逻辑差不多的事务互相等待，`SHOW ENGINE INNODB STATUS` 里显示双方都在等对方的锁，最后 InnoDB 回滚了其中一个。排查后发现其中一条更新按没有索引的字段过滤，InnoDB 在可重复读隔离级别下扫描并锁住了整张表的记录和间隙。MySQL 的锁不是“锁一行”那么简单，它锁的是索引。

<!-- more -->

## InnoDB 行锁的几种形态

InnoDB 的锁按粒度分表级和行级。表级有意向共享锁 IS、意向排他锁 IX，以及元数据锁 MDL；行级主要是共享锁 S 和排他锁 X。意向锁是为了让表级加锁（比如 DDL、`LOCK TABLES`）快速判断表里有没有行锁，避免逐行检查。

行锁加在索引记录上，按范围有三种：

- **记录锁 Record Lock**：锁住某条索引记录。唯一索引等值查询命中时，只加这一条记录的锁。
- **间隙锁 Gap Lock**：锁住两个索引记录之间的开区间，阻止其他事务往这个范围插入，但间隙锁之间互相兼容，不会冲突。间隙锁只在可重复读（RR）隔离级别下存在；RC 下没有间隙锁，并发插入冲突少，但可能出现幻读。
- **临键锁 Next-Key Lock**：记录锁加它前面的间隙，是 RR 下的默认加锁单位。比如索引值为 10、20、30 的表，锁住 20 的临键锁范围大致是 (10, 20]。

另外还有一个特殊的**插入意向锁**，严格说它是间隙锁的一种：事务准备在某个间隙中插入记录时申请，多个插入意向锁之间兼容，但如果间隙已被其他事务加了间隙锁或临键锁，插入就要等待。唯一键冲突检查时，也会对相应记录加 S 锁。

需要区分快照读和当前读：普通的 `SELECT` 走 MVCC 快照，不加锁；`SELECT ... FOR UPDATE`、MySQL 8.0 的 `SELECT ... FOR SHARE`（5.7 及更早是 `LOCK IN SHARE MODE`）、`UPDATE`、`DELETE` 是当前读，会加锁。RR 下“快照读不加锁”正是 MVCC 避免读写互斥的由来，但当前读和快照读混用在同一个事务里，看到的可能不是同一个版本。

## 案例：没走索引的更新锁住了整张表

```sql
-- 表结构（示例）：status 和 user_id 都没有索引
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

`user_id` 没有索引，B 的第一条语句只能全表扫描聚簇索引，在 RR 下对扫描到的每一条记录和间隙加临键锁，实际效果接近锁住整张表。它扫到 `id = 100` 时发现 A 持有该记录的 X 锁，于是等待，但此时它已经锁住了前面扫过的行；A 的第二条语句同样从表头开始全表扫描，遇到 B 锁住的行也开始等待，形成环路，InnoDB 只能回滚其中一个。给 `user_id` 加上合适的索引，或者拆开这两条更新、缩短事务，都能让锁范围缩到匹配的那几条记录。这个例子说明“没走索引的 WHERE 条件”会把行锁放大成表级效果。

另一个常见的误解是“删除主键不存在的记录不会加锁”。实际上，唯一索引等值查询且记录不存在时，InnoDB 会对它所在的间隙加间隙锁；如果是非唯一索引等值查询，会锁住匹配记录及前后的间隙和临键锁。排查锁等待时，要用 `performance_schema.data_locks`（8.0）或 5.7 的 `information_schema.INNODB_LOCKS` 看具体在等哪条索引、哪种锁，而不是猜。

## 读懂死锁日志

`SHOW ENGINE INNODB STATUS\G` 的 `LATEST DETECTED DEADLOCK` 段会给出最近一次死锁的两个事务、持有的锁和正在等待的锁、SQL 以及事务等待的锁结构。更完整的历史可以打开 `innodb_print_all_deadlocks = ON`，只要发生死锁就写入错误日志（注意日志量）。

```sql
SHOW ENGINE INNODB STATUS\G

-- 关键信息一般长这样（简化）：
-- TRANSACTION 4210, ACTIVE 3 sec
-- *** (1) HOLDS THE LOCK(S):
-- RECORD LOCKS space id 56 page no 5 n bits 72 index PRIMARY
--   lock_mode X locks rec but not gap
-- *** (1) WAITING FOR THIS LOCK TO BE GRANTED:
-- RECORD LOCKS ... index idx_user ... lock_mode X locks gap before rec
-- *** (2) HOLDS THE LOCK(S): ...
```

读日志时关注三件事：两个事务各自持有和等待的索引与锁类型（`gap`、`rec but not gap`、`next-key`），以及执行的 SQL。常见死锁模式有三种：两个事务以相反顺序更新同一组行；唯一索引上没有的记录被并发插入，两个事务先各自加间隙锁再申请插入意向锁互相等待；一个事务锁了二级索引范围，另一个走主键更新同一批数据，形成交叉等待。一旦定位到 SQL 和索引，修复方向就明确了。

## 减少死锁和锁等待

- 让 WHERE 条件命中索引，避免全表扫描扩大锁范围；能用主键或唯一索引等值查询时锁最轻。
- 同一业务尽量固定更新顺序，避免交叉；批量更新按主键排序后分组提交，缩短持锁时间。
- 事务尽量短，不要把远程调用、消息发送放在事务里；能拆成小事务就拆。
- 对重复插入场景先查后插不可靠，用 `INSERT ... ON DUPLICATE KEY UPDATE` 或唯一约束加捕获异常。
- 上线前对隔离级别有明确选择：必须防范幻读就用 RR；如果大部分业务是等值操作，可以评估 RC 减少间隙锁，但要接受幻读风险，并确认行格式（RC 下 binlog 需要 ROW 格式）。

InnoDB 的死锁检测默认是开启的（`innodb_deadlock_detect = ON`），检测到环路会选择代价较小的事务回滚。应用层不要假设事务一定成功，捕获死锁异常并按业务幂等重试，通常比试图消灭所有死锁更现实。
