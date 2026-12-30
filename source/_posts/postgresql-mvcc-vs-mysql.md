---
title: "PostgreSQL 初探：MVCC 与 MySQL 的差异"
date: 2023-03-21 20:17:00
description: "从多版本存放位置、清理机制和隔离级别出发，对比 PostgreSQL 与 MySQL InnoDB 在 MVCC、锁行为、索引组织、JSONB 与迁移运维上的差异。"
categories:
  - 数据与存储
tags:
  - PostgreSQL
  - MySQL
cover: /img/covers/postgresql-mvcc-vs-mysql.svg
---

在 PostgreSQL 里对同一行反复执行 `UPDATE`，再看表大小，常见现象是行数没变、磁盘占用却涨了几倍，直到 `VACUUM` 才降下来；同样的操作放在 InnoDB 里，表空间通常很稳定。两者都实现 MVCC，但“多版本放在哪里、由谁清理”的思路几乎相反，这直接影响读写性能、运维方式和迁移后的行为。迁移需分别核对版本可见性、写冲突和清理条件，不能将两者都支持 MVCC 视为事务行为一致。

<!-- more -->

## 多版本放在哪里：undo 日志与堆内元组

InnoDB 的聚簇索引始终只保存行的最新版本。更新一行时，它在原记录上写入新值，同时把旧值写进 undo log，通过隐藏列 `DB_ROLL_PTR` 串成版本链；每条记录还有 `DB_TRX_ID` 记录最后修改它的事务。一致性读时，InnoDB 根据 ReadView 判断当前版本是否可见，不可见就顺着 undo 链回滚出旧版本。清理由后台 purge 线程完成，前提是没有活跃 ReadView 还需要那段 undo。

长事务长期不提交会让 undo 无法回收，表现为 history list 变长、undo 表空间膨胀。

PostgreSQL 则把旧版本直接留在堆表里。每个元组有 `xmin` 和 `xmax` 两个隐藏字段：`xmin` 是插入该版本的事务号，`xmax` 是删除或更新该版本的事务号。`UPDATE` 的本质是标记旧元组死亡、在堆里插入一个新元组，索引仍指向各自元组的位置。快照只需要根据事务号判断元组是否可见，不需要 undo 链，也没有长 ReadView 导致的 undo 膨胀问题。

```sql
CREATE TABLE t_account (id bigint PRIMARY KEY, balance numeric(12,2) NOT NULL);
INSERT INTO t_account VALUES (1, 100.00);

-- 本事务更新后，SELECT 只看到新版本，旧元组对自己不可见
BEGIN;
UPDATE t_account SET balance = 200.00 WHERE id = 1;
SELECT ctid, xmin, xmax, balance FROM t_account;

-- 提交后旧元组变成 dead tuple，等待 VACUUM 回收
COMMIT;
```

另一个会话在提交前仍然看到旧版本，提交后看到新版本；想同时观察页内的新旧两条元组，可以启用 `pageinspect` 扩展，查看 `heap_page_items(get_raw_page('t_account', 0))` 里的 `t_xmin`、`t_xmax` 和 `t_ctid`。这里有两个常被追问的细节。`ctid` 是物理位置，会随更新变化，不能当稳定主键使用。

另外，如果更新没有修改任何带索引的列，并且当前页还有空闲空间，PostgreSQL 可以做 HOT（Heap-Only Tuple）更新：新元组和旧元组在同一个页内，索引继续指向旧元组，通过 `t_ctid` 链找到新版本，不需要插入新的索引项。这也是为什么调小 `fillfactor`（堆表默认 100，例如调到 70 到 85）留出页面空间有时能减少索引膨胀。

旧元组不会自己消失，需要 `VACUUM` 在确认对所有活跃快照都不可见之后回收空间。由此带来的直接问题是表膨胀：如果有一个长事务一直不提交、复制槽没有消费，或者有两阶段事务悬挂，vacuum 无法回收它们之后产生的死元组，表和索引会持续变大，查询也会变慢。长快照在 PostgreSQL 里不会撑大 undo，但代价会以另一种方式显现出来。

## 默认隔离级别与写冲突处理

两边的默认隔离级别不同，语义也有细微差别：

| 行为 | MySQL InnoDB（默认 RR） | PostgreSQL（默认 RC） |
| --- | --- | --- |
| 一致性读快照 | 事务内第一次一致性读时建立 | 每条语句开始时建立 |
| 当前读 | `SELECT ... FOR UPDATE` 读最新已提交版本并加锁 | 同样读最新版本并加锁 |
| 幻读与并发写 | 快照读固定；当前读靠 next-key lock 锁间隙；写冲突等待锁，超时（默认 50s）或死锁时回滚当前语句或事务 | RC 可能幻读，写冲突等锁后按新版本重评 WHERE；RR 遇并发修改报序列化失败，SERIALIZABLE 用 SSI 检测异常 |
| DDL 事务性 | DDL 前后隐式提交 | 大多数 DDL 可回滚（`CREATE INDEX CONCURRENTLY` 除外） |

在 PostgreSQL 的 READ COMMITTED 下，每条语句拿到新快照，同一事务里两次相同查询可能看到不同结果。如果一条 `UPDATE` 在等待行锁期间目标行被其他事务修改，PostgreSQL 会在获得锁后基于最新版本重新评估 `WHERE` 条件（EvalPlanQual），不满足条件就跳过该行。

在 REPEATABLE READ 下则不会重新评估，而是直接报 `could not serialize access due to concurrent update`（SQLSTATE 40001），应用必须重试整个事务；死锁（SQLSTATE 40P01）同样要按可重试错误处理。从 MySQL 迁移时，应检查事务失败处理，并为并发更新导致的序列化失败保留整事务重试路径。

PG 默认 READ COMMITTED，不需要像 MySQL 那样为了减少 gap lock 冲突而刻意改成 RC；反过来，MySQL 里依赖 RR 间隙锁防止并发插入的写法，在 PG 里要么改用显式锁、唯一约束或 `SELECT ... FOR UPDATE`，要么使用 SERIALIZABLE 并处理序列化失败。PG 的 REPEATABLE READ 是快照隔离，读请求看不到事务开始后的新提交，但写写冲突仍可能触发 40001，不能替代真正的可串行化。

MySQL RR 下的一致性读也看固定快照，但当前读和 DML 看到最新版本并带 next-key lock，这点迁移时要逐条核对。

## 索引组织与 JSONB 的取舍

InnoDB 的表是索引组织表，主键就是聚簇索引，二级索引叶子节点存主键值，查二级索引通常要按主键回表。结果是主键越短越好，否则所有二级索引都会被撑大；覆盖索引收益很高，把查询列放进联合索引可以避免回表。随机 UUID 主键还会造成插入页分裂，必须用 UUID 时选有序或时间相关格式会好一些。

PostgreSQL 的表是堆组织，主键约束只是一个唯一 B-tree 索引，所有索引项都存 `ctid` 指向堆中元组，不存在“聚簇索引”这个结构；`CLUSTER` 只是按某个索引做一次性物理重排，后续更新又会让顺序乱掉。好处是二级索引不携带主键值，长主键不会污染所有索引；代价是普通索引扫描几乎总要回表，除非使用 `INCLUDE` 覆盖列并且可见性映射显示页面全可见，才能走 index-only scan。

索引类型方面，PG 除了 B-tree，还内置了 GIN（倒排，适合数组、JSONB、全文检索）、GiST 和 BRIN（适合按时间顺序追加的大表，索引极小，按块范围记录摘要并带 lossy 特性）。MySQL 8.0 也有函数索引和多值索引，但 JSON 查询的可选项还是少一些。比如对 JSONB 按包含条件查询，PG 写起来很直接：

```sql
CREATE TABLE t_event (
  id bigserial PRIMARY KEY,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- jsonb_path_ops 索引更小、查询更快，支持 @>、@?、@@，但不支持 ?、?|、?& 键存在操作符
CREATE INDEX idx_event_payload ON t_event USING gin (payload jsonb_path_ops);

SELECT id, payload->>'type' AS event_type
FROM t_event
WHERE payload @> '{"type":"order_paid"}';
```

`jsonb` 以二进制存储，写入时解析校验，并对键去重和排序，适合查询但不保留原始格式；保存日志原文时，可选择 `json` 类型或文本。GIN 索引写入开销明显高于 B-tree，更新频繁的 JSON 列要评估写放大；`jsonb_path_ops` 对 `{"a": {}}` 这类没有叶子值的结构不建索引项，经常按空结构查询要改用默认的 `jsonb_ops`。PostgreSQL 还支持部分索引和表达式索引，按需再建。

## 迁移前要改的 vacuum 与 SQL

vacuum 配置是最先要调整的。默认 autovacuum 的触发条件是 20% 行数变化加 50 行阈值（写入触发是 20% 加 1000 行阈值，PostgreSQL 13 及以上支持），对超大表触发偏晚，写入量大的表建议按表单独设置：

```sql
ALTER TABLE t_event SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_vacuum_insert_scale_factor = 0.02,
  autovacuum_vacuum_cost_limit = 2000
);
```

同时要监控 `pg_stat_user_tables` 中的 `n_dead_tup`、`last_autovacuum`，以及最关键的 `pg_stat_activity` 里长时间处于 `idle in transaction` 的连接；复制槽用 `pg_replication_slots` 检查是否有长期不消费的槽，两阶段事务看 `pg_prepared_xacts`。

`VACUUM FULL` 会持有排他锁，业务表不要随便执行，需要在线整理空间时一般用 `pg_repack` 之类的工具，它也会在切换时短暂拿锁，要避开高峰。

事务号回卷是另一处容易忽略的问题。PG 的元组事务号是 32 位循环使用的，需要 autovacuum 定期冻结老元组；如果 autovacuum 被禁用、长期存在长事务或复制槽卡住，旧的 `datfrozenxid` 年龄超过 `autovacuum_freeze_max_age`（默认 2 亿）后会强制启动防回卷 vacuum，极端情况实例会拒绝命令进入只读保护。持续监控每个库的 `age(datfrozenxid)`，在回卷保护触发前处理阻碍冻结的长事务或复制槽。

SQL 和连接层面的差异也要提前改：标识符不带引号时 PG 会折叠成小写，不能用反引号；`INSERT ... ON DUPLICATE KEY UPDATE` 要改成 `INSERT ... ON CONFLICT ... DO UPDATE`；`LIMIT offset, count` 改成 `LIMIT count OFFSET offset`；`IFNULL` 换成 `COALESCE`，字符串拼接用 `||`（MySQL 里 `||` 默认是逻辑或）。

序列 `nextval` 和 MySQL 的 `AUTO_INCREMENT` 一样不随事务回滚，号段空缺属于正常现象；`boolean` 是独立类型，迁移时需明确它与 `tinyint(1)` 的类型映射。PG 每个连接是一个后端进程，创建成本比 MySQL 线程高，更依赖 PgBouncer 这类连接池；使用事务级连接池时要注意会话级状态、临时表、会话级 advisory lock 和预处理语句的兼容性。

应用层要把序列化失败（40001）、死锁（40P01）和锁超时（55P03）都当作可重试错误，配合指数退避和业务幂等。MVCC 提供并发控制基础，上线验收还需覆盖序列化失败、死锁和锁超时的重试路径，以及 vacuum、长事务和事务号回卷监控。

## 参考文档

- [PostgreSQL 15 Documentation — Transaction Isolation](https://www.postgresql.org/docs/15/transaction-iso.html)
- [PostgreSQL 15 Documentation — Routine Vacuuming](https://www.postgresql.org/docs/15/routine-vacuuming.html)
- [PostgreSQL 15 Documentation — Heap-Only Tuples (HOT)](https://www.postgresql.org/docs/15/storage-hot.html)
- [MySQL 8.0 Reference Manual — InnoDB Multi-Versioning](https://docs.oracle.com/cd/E17952_01/mysql-8.0-en/innodb-multi-versioning.html)
- [EDB Blog — MySQL vs. PostgreSQL, Part 2: VACUUM vs. Purge](https://www.enterprisedb.com/blog/mysql-vs-postgresql-part-2-vacuum-vs-purge)
