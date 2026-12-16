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

关于隔离级别，背得最熟的一句是“可重复读解决了幻读”。有次我在本地开了两个 MySQL 客户端照着教程验证，第二个事务里普通 SELECT 确实看不到别的事务刚插入并提交的行；可把它换成 `UPDATE` 再查，新行又被更新到了。那一刻才发现“读快照”和“读当前数据”是两回事，幻读也没有一句话说得那么简单。

<!-- more -->

## 并发问题与四种隔离级别

脏读是事务 A 读到了事务 B 还没提交的数据，B 一旦回滚，A 读到的就是无效值。不可重复读是事务 A 内两次读同一行，中间事务 B 修改并提交，两次结果不同，针对的是已有行的更新。幻读则是事务 A 按同一条件查询两次，中间事务 B 插入或删除了符合条件的行，第二次结果集多出或少了记录。SQL 标准定义的隔离级别依次是读未提交、读已提交、可重复读、串行化，问题逐级减少。MySQL 的 InnoDB 默认是 REPEATABLE READ，而很多互联网应用会主动改成 READ COMMITTED 来减少间隙锁和死锁，但切换前要确认 binlog 格式为 ROW，否则基于语句复制在主从环境下可能不一致。

先用两个会话复现快照读的差异。本地示例表只放两条数据，便于观察：

```sql
-- 会话 A：查看隔离级别（5.7 写法），准备示例表
SELECT @@tx_isolation;          -- 默认 REPEATABLE-READ
CREATE TABLE account (
  id BIGINT PRIMARY KEY,
  owner VARCHAR(32),
  balance INT NOT NULL
) ENGINE=InnoDB;
INSERT INTO account VALUES (1, 'alice', 100);

START TRANSACTION;
SELECT balance FROM account WHERE id = 1;  -- 返回 100，此时生成读视图
-- 会话 B 执行：UPDATE account SET balance = 200 WHERE id = 1; COMMIT;
SELECT balance FROM account WHERE id = 1;  -- RR 下仍是 100；RC 下是 200
```

如果在会话 A 里继续执行 `UPDATE account SET owner = 'x' WHERE balance > 100`，InnoDB 不会按快照更新，而是走当前读，能看到并锁住最新已提交的行。在 RR 下第二次普通 SELECT 看起来没出现新行，但当前读已经感知到了变化，那么“幻读”到底有没有被解决？更准确的说法是：InnoDB 在 RR 下用一致性读保证普通 SELECT 的可重复性，又用间隙锁和临键锁在加锁读和写操作时阻止其他事务往查询区间插入新行，两者配合才避免大部分幻读。纯靠 MVCC 并不能阻止当前读看到新记录。

## MVCC：读视图与 undo log

InnoDB 的每行记录除了业务字段，还有隐藏列：最近修改它的事务 ID、指向 undo log 历史版本的指针，表没有主键或非空唯一键时还会生成隐藏行 ID。每次更新会把旧版本写入 undo log，并用回滚指针把版本串成链表，旧版本的数据就是这样保留下来的。redo log 负责崩溃恢复和持久化，undo log 负责回滚和 MVCC，两者作用不同。

事务执行一致性读时生成一个 ReadView，里面记录当前活跃事务 ID 列表 `m_ids`、最小活跃事务 ID `min_trx_id`、下一个将分配的事务 ID `max_trx_id` 以及创建者自己的事务 ID。判断一行的某个版本是否可见有固定规则：版本的事务 ID 等于自己，说明是本事务改的，可见；小于最小活跃事务 ID，说明生成视图前已提交，可见；大于等于下一个事务 ID，说明是视图之后开启的事务，不可见；落在两者之间，则看事务 ID 是否在活跃列表中，在列表里不可见，不在说明快照时已经提交，可见。不可见就沿着 undo 链找更早的版本，直到找到可见版本或没有历史。

读已提交和可重复读的核心差异就在这里：读已提交每条 SELECT 都重新生成 ReadView，所以能看到别的事务在两次查询之间提交的结果；可重复读只在事务内第一次一致性读时生成，之后复用同一个视图。因此上面的 balance 在 RR 下一直返回 100。旧版本不是永久保留的，后台 purge 线程会在没有读视图需要它们后清理，所以一个开了很久没提交的事务会让 undo 持续堆积，这也是长事务最典型的危害之一。

## 行锁、间隙锁与死锁

当前读和写操作要加锁：`SELECT ... FOR UPDATE` 加排他锁，`LOCK IN SHARE MODE` 加共享锁，UPDATE、DELETE 也会对扫描到的索引记录加锁。InnoDB 的锁加在索引上，如果条件没有走索引，就会扫描并锁住大量记录，甚至等于锁表。锁的形态有三种：记录锁锁住一条索引记录；间隙锁锁住两条记录之间的开区间，阻止其他事务插入；临键锁是记录锁加前面的间隙，是 RR 下范围扫描的默认加锁单位。唯一索引等值查询命中记录时通常只加记录锁，查询条件不存在时可能退化成间隙锁；非唯一索引的等值查询要锁住符合条件的记录和周边间隙。读已提交级别下普通查询不加间隙锁，只有外键检查和唯一性检查等少数场景例外，所以并发插入更友好。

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

输出里的 LATEST DETECTED DEADLOCK 会列出两个事务持有的锁、等待的锁和最终被回滚的事务，排查时对照锁类型和索引条件，基本能还原现场。避免死锁的思路是固定加锁顺序、把事务拆短、不在事务内做远程调用、给 `innodb_lock_wait_timeout` 设合理值。应用层不要依赖“先 count 再 insert”来保证唯一，RR 的一致性读加上间隙锁并不能替代唯一约束，并发插入仍可能造成冲突或死锁，唯一索引才是最终防线。排查线上事务问题可以查 `information_schema.innodb_trx` 找运行时间很长的会话，确认是不是忘了提交或者把查询包进了不必要的事务里。
