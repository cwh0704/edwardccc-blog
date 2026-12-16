---
title: "PostgreSQL 初探：MVCC 与 MySQL 的差异"
date: 2023-03-21 20:17:00
description: "从元组版本、回滚日志与快照读出发，对比 PostgreSQL 与 MySQL 在并发控制、清理机制、索引组织、JSON 支持和事务行为上的差异，并总结迁移时的注意点。"
categories:
  - 数据与存储
tags:
  - PostgreSQL
  - MySQL
cover: /img/covers/postgresql-mvcc-vs-mysql.svg
---

第一次在 PostgreSQL 里对一张表反复执行 `UPDATE`，再看表大小时是有点懵的：行数没变，磁盘占用却翻了几倍，`VACUUM` 之后才降下来。同样的操作放在 InnoDB 里，表空间基本稳定。两者都号称实现了 MVCC，但“多版本放在哪里、由谁清理”的思路完全相反，这直接影响读写性能、运维方式和迁移时的行为。

我后来花时间把两边的可见性实现和事务语义梳理了一遍，发现很多所谓“MySQL 的坑搬到 PG 就没了”的说法并不成立，只是坑换了个位置。

<!-- more -->

## 多版本放在哪里：undo 日志与堆内元组

InnoDB 的聚簇索引里始终只保存行的最新版本。更新一行时，它在原记录上写入新值，同时把旧值写进 undo log，并通过隐藏列 `DB_ROLL_PTR` 串成版本链；每条记录还有 `DB_TRX_ID` 记录最后修改它的事务。一致性读时，InnoDB 根据 ReadView 判断当前版本是否可见，不可见就顺着 undo 链回滚出旧版本。清理工作由后台 purge 线程完成，但前提是没有活跃 ReadView 还需要那段 undo。

PostgreSQL 则把旧版本直接留在堆表里。每个元组有 `xmin` 和 `xmax` 两个隐藏字段：`xmin` 是插入该版本的事务号，`xmax` 是删除或更新该版本的事务号。`UPDATE` 的本质是标记旧元组死亡、在堆里插入一个新元组，索引仍然指向各自元组的位置。任何快照只需要根据事务号判断元组对自己是否可见，不需要 undo 链，也没有长时间持有 ReadView 导致的 undo 膨胀问题。

```sql
CREATE TABLE t_account (id bigint PRIMARY KEY, balance numeric(12,2) NOT NULL);
INSERT INTO t_account VALUES (1, 100.00);
UPDATE t_account SET balance = 200.00 WHERE id = 1;

-- 同一个事务里能看到新旧两个版本：旧元组的 xmax 已被标记为本事务
SELECT ctid, xmin, xmax, balance FROM t_account;

-- 提交之后普通查询只看得到新版本，旧版本变成 dead tuple
SELECT ctid, xmin, xmax, balance FROM t_account;
```

这里有两个常被追问的细节。第一，`ctid` 是物理位置，会随更新变化，不能当稳定主键使用。第二，如果更新没有修改任何带索引的列，并且当前页还有空闲空间，PostgreSQL 可以做 HOT（Heap-Only Tuple）更新：新元组和旧元组在同一个页内，所有索引继续指向旧元组的根，不需要插入新的索引项。这也是为什么调大 `fillfactor`（默认 100）有时能减少索引膨胀。

旧元组不会自己消失，需要 `VACUUM` 在确认对所有活跃快照都不可见之后回收空间。由此带来的直接问题是表膨胀：如果有一个长事务一直不提交，或者一个复制槽没有消费，vacuum 无法回收它之后产生的死元组，表和索引会持续变大，查询也会变慢。

## 隔离级别和锁行为不是一一对应的

两边的默认隔离级别不同，语义也有细微差别：

| 行为 | MySQL InnoDB（默认 RR） | PostgreSQL（默认 RC） |
| --- | --- | --- |
| 一致性读快照 | 事务内第一次一致性读时建立 | 每条语句开始时建立 |
| 当前读 | `SELECT ... FOR UPDATE` 读最新已提交版本并加锁 | 同样读最新版本并加锁 |
| 防止幻读 | RR 下靠 next-key lock 锁住间隙 | 普通读靠元组可见性；写冲突靠锁与序列化检测 |
| 写写冲突 | 后到事务等待，超时报锁等待超时 | 后到事务等待；RR/SERIALIZABLE 下可能抛序列化失败 |
| DDL 事务性 | DDL 前后隐式提交 | 大多数 DDL 可回滚 |

在 PostgreSQL 的 READ COMMITTED 下，每条语句拿到新快照，所以同一事务里两次相同查询可能看到不同结果。如果一条 `UPDATE` 在等待行锁期间目标行被其他事务修改，PostgreSQL 会在获得锁后基于最新版本重新评估 `WHERE` 条件（EvalPlanQual），不满足条件就跳过该行。在 REPEATABLE READ 下则不会跳过，而是直接报 `could not serialize access due to concurrent update`，应用必须准备好重试。很多从 MySQL 迁过来的代码默认事务不会因为并发更新报错，这点如果没有重试逻辑，上线后会很难受。

PostgreSQL 默认的 READ COMMITTED 也意味着不需要像 MySQL 那样为了减少 gap lock 冲突而刻意改成 RC；反过来，MySQL 里依赖 RR 的间隙锁来防止并发插入的写法，在 PG 里要么改用显式锁或唯一约束，要么在 SERIALIZABLE 下处理序列化失败。

## 索引组织与 JSONB 的取舍

InnoDB 的表是索引组织表，主键就是聚簇索引，二级索引叶子节点存的是主键值，查二级索引通常要按主键再回表。这带来两个结果：主键越短越好，否则所有二级索引都会被撑大；覆盖索引收益很高，把查询列放进联合索引可以避免回表。

PostgreSQL 的表是堆组织，主键约束只是一个唯一 B-tree 索引，所有索引项都存 `ctid` 指向堆中的元组，不存在“聚簇索引”这个结构。`CLUSTER` 命令只是按某个索引做一次性的物理重排，后续更新又会让顺序乱掉。这种设计的好处是二级索引不携带主键值，长主键不会污染所有索引；代价是普通索引扫描几乎总要回表，除非使用 `INCLUDE` 覆盖列并且可见性映射显示页面全可见，才能走 index-only scan。

索引类型方面，PG 除了 B-tree，还内置了 GIN（倒排，适合数组、JSONB、全文检索）、GiST 和 BRIN（适合按时间顺序追加的大表，索引极小）。MySQL 8.0 也有函数索引和多值索引，但 JSON 查询的可选项还是少一些。比如对 JSONB 按包含条件查询，PG 写起来很直接：

```sql
CREATE TABLE t_event (
  id bigserial PRIMARY KEY,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- jsonb_path_ops 索引更小、查询更快，但只支持 @> 包含操作符
CREATE INDEX idx_event_payload ON t_event USING gin (payload jsonb_path_ops);

SELECT id, payload->>'type' AS event_type
FROM t_event
WHERE payload @> '{"type":"order_paid"}';
```

需要提醒的是，`jsonb` 是二进制存储、键会去重并排序，写入时会解析校验，适合查询但不适合原样保留格式；如果只是存日志原文，`json` 类型或直接存文本更省事。GIN 索引的写入开销明显高于 B-tree，更新频繁的 JSON 列要评估写放大。

## 迁移和运维里容易踩的坑

第一是 vacuum 配置。默认 autovacuum 对超大表触发偏晚（按行数比例 20% 才触发），写入量大的表建议按表单独设置：

```sql
ALTER TABLE t_event SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_vacuum_insert_scale_factor = 0.02,
  autovacuum_vacuum_cost_limit = 2000
);
```

同时要监控 `pg_stat_user_tables` 中的 `n_dead_tup` 和 `last_autovacuum`，以及最关键的 `pg_stat_activity` 里长时间处于 `idle in transaction` 的连接。`VACUUM FULL` 会持有排他锁，业务表不要随便执行，需要在线整理空间时一般用 `pg_repack` 之类的工具。

第二是事务号回卷。PG 的元组事务号是 32 位循环使用的，需要 autovacuum 定期冻结老元组，否则实例会为了防止回卷强制进入只读状态。正常运维下 autovacuum 会处理，但禁用 autovacuum 或长期长事务是事故高发区。

第三是 SQL 和连接层面的差异：标识符不带引号时 PG 会折叠成小写，不能用反引号；`INSERT ... ON DUPLICATE KEY UPDATE` 要改成 `INSERT ... ON CONFLICT ... DO UPDATE`；序列 `nextval` 和 MySQL 的 `AUTO_INCREMENT` 一样不随事务回滚，看到号段跳空是正常现象；`boolean` 是独立类型，不再用 `tinyint(1)` 糊弄。连接池方面，PG 每个连接是一个后端进程，创建成本比 MySQL 线程高，更依赖 PgBouncer 这类连接池；使用事务级连接池时要注意会话级状态和预处理语句的兼容性。

最后是应用层的配合：把序列化失败、死锁（PG 会主动检测并中断其中一个事务）和锁超时都当作可重试错误，并在业务层设计幂等。MVCC 只是并发控制的基础，真正上生产之前，把这些失败的路径想清楚比对比参数表重要得多。
