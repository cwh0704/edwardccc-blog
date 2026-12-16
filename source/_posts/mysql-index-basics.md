---
title: "MySQL 索引入门：为什么查询突然变慢了"
date: 2017-10-17 22:13:00
description: "从 InnoDB 的 B+ 树聚簇索引讲起，用 EXPLAIN 分析查询变慢的原因，覆盖回表、最左前缀、隐式类型转换和覆盖索引等常见问题，给出一套可落地的索引检查与优化思路。"
categories:
  - 数据与存储
tags:
  - MySQL
  - 索引
cover: /img/covers/mysql-index-basics.svg
---

测试库里只有几百行数据时，几乎所有查询都是毫秒返回；数据涨到几万行以后，一个按状态筛选再按创建时间排序的列表查询就可能开始扫全表，慢查询日志里只有这一条 SQL，字段也明明加了索引。问题往往出在索引结构和查询写法没有对上。下面从 InnoDB 的索引组织方式讲起，结合 EXPLAIN 看执行计划，再整理那些“看起来有索引却用不上”的写法。

<!-- more -->

## InnoDB 索引为什么是 B+ 树

InnoDB 以页为单位在磁盘和内存之间读写，默认页大小 16KB。B+ 树的非叶子节点只存键值和子节点指针，一个页能容纳很多键，千万行数据的树高通常也只有三四层；叶子节点按键有序排列并用双向链表串联，范围扫描和排序不需要回到根节点。相比二叉查找树，同样数据量下 B+ 树更矮，一次查询需要的随机 I/O 更少，这也是它适合磁盘存储的原因。

InnoDB 的表本身就是按主键组织的一棵 B+ 树，称为聚簇索引，叶子节点直接存放完整行数据。二级索引同样是 B+ 树，但叶子节点存的是索引列和主键值。通过二级索引查到主键后再回聚簇索引取整行，这一步叫回表；如果 SELECT 的列全部包含在二级索引中，就不需要回表，EXPLAIN 的 Extra 会显示 `Using index`，也就是覆盖索引。主键选择也不能随意：用很长的字符串或随机 UUID 当主键，所有二级索引都会跟着变大，随机插入还容易造成页分裂和碎片；一般用自增整型主键，业务编号另建唯一索引。没有显式主键时，InnoDB 会生成 6 字节的隐藏行 ID 作为聚簇索引键。

## 用 EXPLAIN 看懂执行计划

建一张简化订单表，分析一个典型的分页列表查询：

```sql
CREATE TABLE t_order (
  id BIGINT NOT NULL AUTO_INCREMENT,
  user_id BIGINT NOT NULL,
  status TINYINT NOT NULL,
  created_at DATETIME NOT NULL,
  remark VARCHAR(255) DEFAULT NULL,
  PRIMARY KEY (id),
  KEY idx_status_created (status, created_at)
) ENGINE=InnoDB;

EXPLAIN SELECT id, user_id, status, created_at
FROM t_order
WHERE status = 1
ORDER BY created_at DESC
LIMIT 20;
```

看执行计划时重点关注这几列。`type` 是访问方式，从好到差大致是 `system`、`const`、`eq_ref`、`ref`、`range`、`index`、`ALL`，出现 `ALL` 基本就是全表扫描。`possible_keys` 是优化器考虑过的索引，`key` 是真正选用的索引，`key_len` 可以推断复合索引用到了前几个列（可空列会多占一个字节）。`rows` 是预估扫描行数，不是精确值。`Extra` 信息量最大：`Using index` 说明走覆盖索引；`Using where` 表示存储引擎取回数据后还要由 Server 层过滤；`Using filesort` 表示没有利用索引顺序而做了额外排序；`Using temporary` 常见于 GROUP BY 或 DISTINCT 需要临时表；`Using index condition` 是索引条件下推，5.6 之后支持，能把 WHERE 中只涉及索引列的条件下推到存储引擎，减少回表次数。

上面这个查询的索引是 `(status, created_at)`，状态等值过滤后刚好按创建时间有序，排序时可以直接倒序扫描索引，不需要 filesort；但查询选了 `user_id`，索引里没有这一列，仍然需要回表取整行。如果只需要 `id`、`status`、`created_at`，就能在 Extra 里看到 `Using index`，因为 InnoDB 二级索引的叶子节点本身就带主键值。

## 索引用不上的常见原因

最左前缀是常被忽略的规则。复合索引 `(status, created_at)` 也能支持只用 `status` 的查询，但只按 `created_at` 查询就用不上。中间列使用范围条件时也会截断后续列：例如索引是 `(user_id, status, created_at)`，查询 `WHERE user_id = 1 AND status > 1 AND created_at = '...'`，`status` 的范围查找之后无法再对 `created_at` 做精确定位，只能借助索引条件下推过滤（5.6 之前则要回表后再过滤），同时 `ORDER BY created_at` 也无法直接利用索引顺序。MySQL 5.7 的优化器不会自动跳过前导列，组合索引列顺序要按等值条件、范围或排序条件来安排。

隐式类型转换会直接让索引失效。手机号字段是 `VARCHAR(11)` 时，写成 `WHERE phone = 13800138000`，MySQL 会把每一行的字符串列转成数字再比较，无法使用索引；反过来，整型列用字符串比较通常没问题，因为比较规则是把字符串常量转成数字。表之间字符集或排序规则不一致时，关联列也可能发生转换，例如一张表用 utf8、另一张用 utf8mb4，JOIN 条件就未必能走索引。

在索引列上套函数同样如此。`WHERE DATE(created_at) = '2017-10-01'` 无法使用 `created_at` 上的普通索引，应改写成半开区间。前导模糊查询 `LIKE '%abc'`、对不同列用 `OR` 连接、用 `NOT IN` 或 `<>` 过滤大范围数据，也容易让优化器放弃索引；`SELECT *` 会把本来能走覆盖索引的查询变成大量回表，查询列多时影响很明显。

```sql
-- 等值列放前面，范围/排序列放后面
ALTER TABLE t_order ADD INDEX idx_user_status_created (user_id, status, created_at);

-- 查看索引定义与基数，评估区分度
SHOW INDEX FROM t_order;

-- 函数写法改成范围条件，才能利用 created_at 索引
SELECT COUNT(*) FROM t_order
WHERE created_at >= '2017-10-01 00:00:00'
  AND created_at <  '2017-10-02 00:00:00';
```

## 排查顺序与边界

线上排查先看慢查询日志，把 `long_query_time` 设到合理阈值，再用 `pt-query-digest` 按总耗时聚合同类 SQL，优先处理调用量大、单次又慢的语句。对可疑 SQL 执行 EXPLAIN，如果优化器选错了索引，可以先 `ANALYZE TABLE` 更新统计信息再比较，或者用 `FORCE INDEX` 验证假设，但不要长期用强制索引掩盖数据分布问题。`EXPLAIN EXTENDED` 后接 `SHOW WARNINGS` 能看到优化器改写后的 SQL，有时能直接看出隐式转换发生在哪一侧；`EXPLAIN FORMAT=JSON` 也能看到更细的代价信息。MySQL 5.6 起还有 `optimizer_trace`，打开后可以追踪优化器为什么放弃某个索引，但它输出很长，只适合排查单条 SQL。

索引并不是越多越好。每个二级索引都要占空间，写入和更新时同步维护，写多读少的表加一堆索引会拖慢插入；区分度很低的字段单独建索引意义不大，例如只有几个取值的状态列，和范围查询列或排序列组成复合索引才更有价值。数据量很小的表全表扫描本来就可能比回表更快，优化器选择 ALL 不一定是错。深分页 `LIMIT 100000, 20` 的瓶颈在于要丢弃前面大量记录并逐行回表，常见做法是记录上一页最大主键做游标查询，或者先用覆盖索引拿到这一页的主键再延迟关联取详情：

```sql
-- 延迟关联：子查询只访问覆盖索引，只对最终 20 行回表
SELECT o.id, o.user_id, o.status, o.created_at
FROM t_order o
JOIN (
  SELECT id FROM t_order
  WHERE status = 1
  ORDER BY created_at DESC, id DESC
  LIMIT 100000, 20
) page ON o.id = page.id
ORDER BY o.created_at DESC, o.id DESC;
```

排序字段如果可能重复，需要补一个唯一列（通常是主键）作为第二排序键，否则翻页边界和游标都可能不稳定。任何索引方案最终都要基于真实的数据分布和查询模式判断，本地几万行样本模拟出来的执行计划，放到线上数据倾斜的场景里未必相同。

## 参考文档

- [MySQL 8.0 Reference Manual — How MySQL Uses Indexes](https://dev.mysql.com/doc/refman/8.0/en/mysql-indexes.html)
- [MySQL 8.0 Reference Manual — EXPLAIN Output Format](https://dev.mysql.com/doc/refman/8.0/en/explain-output.html)
- [MySQL 8.0 Reference Manual — Index Condition Pushdown Optimization](https://dev.mysql.com/doc/refman/8.0/en/index-condition-pushdown-optimization.html)
- [Use The Index, Luke — The right column order in multi-column indexes](https://use-the-index-luke.com/sql/where-clause/the-equals-operator/concatenated-keys)
- [Use The Index, Luke — Anatomy of an SQL Index](https://use-the-index-luke.com/sql/anatomy)
