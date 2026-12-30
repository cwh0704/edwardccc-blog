---
title: "MySQL 事务与隔离级别：脏读、幻读到底怎么发生"
date: 2018-05-14 22:18:00
description: "用两个会话的并发时序复现脏读、不可重复读和幻读，讲清 InnoDB 的 MVCC 读视图与行锁、间隙锁机制，解释 MySQL 默认隔离级别下幻读的真实表现及长事务、死锁等排查要点。"
categories:
  - 数据与存储
tags:
  - MySQL
  - 事务
cover: /img/covers/mysql-transaction-isolation.svg
---

可重复读下，需要区分普通 SELECT 和 UPDATE 的读取方式。两个会话交错执行时，普通 SELECT 可能看不到其他事务刚插入并提交的行，UPDATE 按同一条件却会更新到新行，紧接着的 SELECT 又能看到本事务的修改。快照读复用读视图，当前读检查最新已提交数据；更新结果对当前事务可见，因此不能用一句“解决了幻读”概括全部行为。会话时序应同时标明隔离级别、ReadView 创建时机和间隙锁的范围。

<!-- more -->

## 脏读、不可重复读与幻读

脏读是事务 A 读到了事务 B 还没提交的数据，B 一旦回滚，A 读到的就是无效值。不可重复读是事务 A 内两次读同一行，中间事务 B 修改并提交，两次结果不同，针对的是已有行的更新。幻读则是事务 A 按同一条件查询两次，中间事务 B 插入或删除了符合条件的行，第二次结果集多出或少了记录。SQL 标准定义的隔离级别依次是读未提交、读已提交、可重复读、串行化，允许的并发异常逐级减少。

InnoDB 默认是 REPEATABLE READ；很多互联网应用会主动改成 READ COMMITTED 来减少间隙锁和死锁，但切换前要确认 `binlog_format` 为 ROW（或 MIXED）：在开启 binlog 时，MySQL 5.7 禁止在 RC 隔离级别下使用 `STATEMENT` 格式执行更新，会直接报错拒绝，因为基于语句的复制无法保证主从数据一致。

先用两个会话看快照读的差异，本地示例表只放一条数据方便观察：

```sql
SELECT @@tx_isolation;          -- 5.7 写法，默认 REPEATABLE-READ
CREATE TABLE account (
  id BIGINT PRIMARY KEY,
  owner VARCHAR(32),
  balance INT NOT NULL
) ENGINE=InnoDB;
INSERT INTO account VALUES (1, 'alice', 100);

-- 会话 A：开启事务并做第一次一致性读，此时生成 ReadView
START TRANSACTION;
SELECT balance FROM account WHERE id = 1;  -- 返回 100

-- 会话 B 执行：
-- UPDATE account SET balance = 200 WHERE id = 1;
-- COMMIT;

SELECT balance FROM account WHERE id = 1;  -- RR 下仍是 100；RC 下是 200
```

会话 A 改为按条件更新后，新插入的记录可被当前读访问，更新结果对本事务可见。

```sql
-- 会话 A 仍在同一个 RR 事务中
SELECT COUNT(*) FROM account WHERE balance >= 100;   -- 快照读，结果 1

-- 会话 B 插入并提交一条满足条件的新记录：
-- INSERT INTO account VALUES (2, 'bob', 150);
-- COMMIT;

SELECT COUNT(*) FROM account WHERE balance >= 100;   -- 快照读仍是 1
UPDATE account SET owner = 'x' WHERE balance >= 100; -- 当前读，影响 2 行
SELECT * FROM account WHERE balance >= 100;          -- 自己的修改可见，看到 2 行
```

InnoDB 在 RR 下用一致性读保证普通 SELECT 的可重复性，又用间隙锁和临键锁在加锁读和写操作时阻止其他事务往查询区间插入新行，两者配合才避免大部分幻读。但纯靠 MVCC 挡不住当前读：UPDATE、DELETE 和 `SELECT ... FOR UPDATE` 会读取最新已提交的数据，并可能修改到快照里还不存在的新行，随后这些修改对当前事务自己的快照可见，于是先前的普通查询结果也跟着变了。

## MVCC：读视图与 undo log

InnoDB 的每行记录除了业务字段，还有隐藏列：6 字节的最近修改事务 ID（`DB_TRX_ID`）、7 字节的回滚指针（`DB_ROLL_PTR`），表没有主键或非空唯一键时还会生成 6 字节的隐藏行 ID。每次更新会把旧版本写入 undo log，并用回滚指针把版本串成链表，旧版本数据就是这样保留的。redo log 负责崩溃恢复和持久化，undo log 负责回滚和 MVCC，两者作用不同。

事务执行一致性读时生成一个 ReadView，里面记录当前活跃事务 ID 列表 `m_ids`、最小活跃事务 ID `min_trx_id`、下一个将分配的事务 ID `max_trx_id` 以及创建者自己的事务 ID `creator_trx_id`。

判断某个版本是否可见的规则是：版本事务 ID 等于本事务，说明是自己改的，可见；小于 `min_trx_id`，说明生成视图前已提交，可见；大于等于 `max_trx_id`，说明是视图之后开启的事务，不可见；落在两者之间，则看它是否在 `m_ids` 中，在列表里不可见，不在说明快照时已经提交，可见。不可见就沿着 undo 链找更早的版本，直到找到可见版本或没有历史。一致性读不加锁，所以读写可以并发执行。

读已提交和可重复读在 ReadView 生成时机上的差异最直接：RC 每条 SELECT 都重新生成 ReadView，能看到别的事务在两次查询之间提交的结果；RR 只在事务内第一次一致性读时生成，之后复用同一个视图。这也解释了上面的 balance 在 RR 下一直返回 100。

`START TRANSACTION` 不会立即创建 RR 的 ReadView；希望事务开始就固定快照时，可使用 `START TRANSACTION WITH CONSISTENT SNAPSHOT`。

旧版本不会永久保留，purge 线程会在没有读视图需要它们后清理，所以一个开了很久没提交的事务会让 undo 持续堆积，这是长事务最典型的危害之一；`SHOW ENGINE INNODB STATUS` 里的 History list length 持续增长，往往说明有长事务或大事务卡住了 purge。

## 记录锁、间隙锁与死锁

当前读和写操作需要加锁：`SELECT ... FOR UPDATE` 加排他锁，`LOCK IN SHARE MODE` 加共享锁，UPDATE、DELETE 也会对扫描到的索引记录加锁。InnoDB 的锁加在索引上，如果条件没有走索引，就会扫描并锁住大量记录，甚至接近锁表。锁的形态有三种：记录锁锁住一条索引记录；间隙锁锁住两条记录之间的开区间，阻止其他事务插入；临键锁是记录锁加上前面的间隙，是 RR 下范围扫描的默认加锁单位。

唯一索引等值查询命中记录时通常只加记录锁；查询条件不存在时可能退化成间隙锁；非唯一索引的等值查询要锁住符合条件的记录和周边间隙。RC 级别下普通查询和索引扫描不加间隙锁，只有外键检查和唯一性检查等少数场景例外，所以并发插入更友好，但可能出现幻读。

两个事务按相反顺序更新两行，就可能形成循环等待：

```sql
-- 会话 A
BEGIN;
SELECT * FROM account WHERE id = 1 FOR UPDATE;
-- 会话 B
BEGIN;
SELECT * FROM account WHERE id = 2 FOR UPDATE;
-- 会话 A 执行下面这句会等待 B 释放 id=2
UPDATE account SET balance = balance - 10 WHERE id = 2;
-- 会话 B 执行下面这句形成死锁，InnoDB 检测后回滚其中一个事务
UPDATE account SET balance = balance - 10 WHERE id = 1;
-- 查看最近一次死锁详情
SHOW ENGINE INNODB STATUS\G
```

输出里的 LATEST DETECTED DEADLOCK 会列出两个事务持有的锁、等待的锁和最终被回滚的事务，排查时对照锁类型和索引条件，基本能还原现场。InnoDB 检测到死锁会立即回滚代价较小的事务，通常按修改行数衡量。

避免死锁的思路是固定加锁顺序、把事务拆短、不在事务内做远程调用、确保查询条件走索引，并给 `innodb_lock_wait_timeout` 设置合理值（默认 50 秒）；锁等待超时默认只回滚当前语句，不会回滚整个事务，除非开启 `innodb_rollback_on_timeout`，应用层要按失败重试处理。

应用层不要依赖“先 count 再 insert”来保证唯一。普通 SELECT 是一致性读，不加锁，两个事务可能同时查到不存在，然后各自插入；换成加锁读后，RR 的间隙锁会影响并发插入的等待关系，仍不能替代唯一约束。唯一索引约束业务键的唯一性，不保证避免死锁；死锁仍需由数据库检测与回滚，应用按幂等语义重试。排查线上事务问题可以查 `information_schema.innodb_trx` 找运行时间很长的会话，确认是不是忘了提交，或者把远程调用、耗时查询包进了不必要的事务里。

## 参考文档

- [MySQL 5.7 Reference Manual — Transaction Isolation Levels](https://dev.mysql.com/doc/refman/5.7/en/innodb-transaction-isolation-levels.html)
- [MySQL 5.7 Reference Manual — Consistent Nonlocking Reads](https://dev.mysql.com/doc/refman/5.7/en/innodb-consistent-read.html)
- [MySQL 5.7 Reference Manual — InnoDB Locking](https://dev.mysql.com/doc/refman/5.7/en/innodb-locking.html)
- [MySQL 5.7 Reference Manual — Deadlocks in InnoDB](https://dev.mysql.com/doc/refman/5.7/en/innodb-deadlocks.html)
- [Percona Blog — MySQL Performance Implications: InnoDB Isolation Modes](https://www.percona.com/blog/mysql-performance-implications-of-innodb-isolation-modes/)
