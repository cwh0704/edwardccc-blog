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

测试库里只有几百行数据时，几乎所有查询都是毫秒返回；我在本地造了几万行示例订单后，一个按状态筛选再按创建时间排序的列表查询突然开始扫全表，耗时从几毫秒涨到了几百毫秒。慢查询日志里就这一条 SQL，字段也都有索引，问题到底出在哪？借着这次排查把 InnoDB 索引重新梳理一遍，重点记录怎么用 EXPLAIN 看懂执行计划，以及那些“看起来有索引却用不上”的写法。

<!-- more -->

## InnoDB 索引为什么是 B+ 树

InnoDB 以页（默认 16KB）为单位在磁盘和内存之间读写，B+ 树的设计目标就是减少随机 I/O。它的非叶子节点只存键值和子节点指针，一个页能放很多键，树的高度通常只有三四层；叶子节点按键有序排列并用双向链表串起来，扫描范围或者排序时不需要回到根节点。这和二叉树相比，同样数据量下的树高更矮，一次查询需要的磁盘寻道次数少得多。

InnoDB 的表本身就是按主键组织的一棵 B+ 树，叫聚簇索引，叶子节点里直接存放完整行数据。二级索引也是 B+ 树，但叶子节点存的是索引列加主键值。通过二级索引查到主键后再回聚簇索引取整行，这一步叫回表。如果 SELECT 的列全在索引里，就不需要回表，EXPLAIN 的 Extra 会显示 `Using index`，也就是常说的覆盖索引。主键也不能随便选：用很长的字符串或者随机 UUID 当主键，会让所有二级索引都变大，插入时还容易造成页分裂；一般用自增整型主键，业务编号另加唯一索引。

## 用 EXPLAIN 看懂执行计划

本地建一张简化订单表，解释一个典型的分页列表查询：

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

看执行计划时重点看几列。`type` 表示访问方式，从好到差大致是 `const`、`eq_ref`、`ref`、`range`、`index`、`ALL`，出现 `ALL` 就是全表扫描。`possible_keys` 是优化器考虑过的索引，`key` 是最终选用的索引，`key_len` 能推断复合索引用到了前几列。`rows` 是预估扫描行数，不是精确值。`Extra` 信息量最大：`Using index` 说明走覆盖索引；`Using where` 表示在存储引擎取回数据后还要由 Server 层过滤；`Using filesort` 是没有利用索引顺序而额外排序；`Using temporary` 常见于 GROUP BY 或 DISTINCT 需要临时表；`Using index condition` 是索引条件下推，5.6 之后才有，能在存储引擎层先用索引过滤掉不满足条件的记录。

## 索引用不上的常见原因

最左前缀是最常被忽略的规则。复合索引 `(status, created_at)` 相当于同时建了 `(status)`，但单独按 `created_at` 查询用不上。更隐蔽的是中间列使用范围条件：`WHERE status = 1 AND created_at > '...' ORDER BY created_at` 可以正常利用索引，但如果是 `(user_id, status, created_at)` 且 `status > 1`，后面的 `created_at` 就难以继续用于精确匹配，只能过滤。5.7 还没有 Skip Scan，无法自动跳过前导列。

隐式类型转换会直接把索引废掉。手机号字段是 `VARCHAR(11)`，SQL 写成 `WHERE phone = 13800138000`，MySQL 会把字段值转成数字再比较，每一行都要计算，索引失效；反过来整型字段用字符串比较倒一般没问题，因为比较规则会把字符串转成数字。字符集或排序规则不一致时列连接也可能发生转换，比如一个表用 utf8、另一个用 utf8mb4，关联条件就未必能走索引。

在索引列上套函数同样如此。`WHERE DATE(created_at) = '2017-10-01'` 无法使用 `created_at` 索引，应改写成半开区间 `>= '2017-10-01 00:00:00' AND < '2017-10-02 00:00:00'`。此外前导模糊查询 `LIKE '%abc'`、对索引列取反、跨不同列的 `OR`，都容易让优化器退回全表扫描；`SELECT *` 则会把本来可以覆盖索引的查询变成大量回表。

```sql
-- 按等值、范围、排序的先后安排复合索引列
ALTER TABLE t_order ADD INDEX idx_user_status_created (user_id, status, created_at);

-- 查看索引基数，评估区分度（示例库数据）
SHOW INDEX FROM t_order;

-- 函数写法改成范围条件，才能用上 created_at 索引
SELECT COUNT(*) FROM t_order
WHERE created_at >= '2017-10-01 00:00:00'
  AND created_at <  '2017-10-02 00:00:00';
```

## 排查顺序与边界

线上排查先看慢查询日志，把 `long_query_time` 调到合理阈值，用 `pt-query-digest` 按总耗时聚合同类 SQL，优先解决调用量大、单次又慢的语句。对可疑 SQL 执行 EXPLAIN，如果优化器选错索引，可以先用 `ANALYZE TABLE` 更新统计信息再比较，或者用 `FORCE INDEX` 验证假设，但不要长期依赖强制索引掩盖数据分布问题。`EXPLAIN EXTENDED` 后接 `SHOW WARNINGS` 能看到优化器改写后的 SQL，有时能直接看出条件被转换成了什么。

也要接受索引不是越多越好。每个二级索引都要占空间，写入时同步维护，写多读少的表加一堆索引反而拖慢插入和更新；区分度很低的字段单独建索引意义不大，例如只有几个取值的状态列，配合其他列组成复合索引才更有价值。数据量很小的表全表扫描本来就可能比回表快，优化器选择 ALL 并不一定是错。深分页 `LIMIT 100000, 20` 的瓶颈在于要丢弃大量前序记录，常见做法是记录上一页最大 id 做游标查询，或者先用覆盖索引查到主键再关联取详情。最后，索引优化永远基于真实的数据分布和查询模式，本地几万行模拟出来的执行计划，放到线上数据倾斜的场景里未必相同。
