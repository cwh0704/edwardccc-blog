---
title: "MySQL 慢查询优化：读懂 EXPLAIN 执行计划"
date: 2020-04-08 23:30:00
description: "按阅读顺序拆解 MySQL EXPLAIN 的 type、key、rows 与 Extra 字段，结合索引失效、回表、排序和深分页案例，整理从慢日志到执行计划的排查顺序和常见误判。"
categories:
  - 数据与存储
tags:
  - MySQL
  - 性能优化
cover: /img/covers/mysql-explain-slow-query.svg
---

一条列表查询在几百条数据时只要几毫秒，导入二十万条示例订单后突然变成三四秒。慢日志里只有这一条 SQL，过滤字段上明明建了索引，但 EXPLAIN 一打出来，`possible_keys` 里有索引，`key` 却是 NULL，`type` 是 ALL，`rows` 接近二十万。这时候直接讨论“再加个索引”没有意义，得先搞清楚优化器为什么放弃现有索引。

<!-- more -->

## EXPLAIN 列按什么顺序读

一条执行计划可以按这个顺序看：先用 `table` 找到涉及的表，用 `type` 判断访问方式，再用 `key` 和 `key_len` 看用了哪个索引、用了多长，`rows` 和 `filtered` 估算扫描量与过滤后比例，最后看 `Extra` 判断排序、临时表、回表这些附加动作。`id` 和 `select_type` 在子查询和关联查询里用于判断执行顺序，单表查询可以略过；`partitions` 在分区表上有用，普通表通常是 NULL。

`type` 的访问效率大致是 `system > const > eq_ref > ref > range > index > ALL`，中间还会有 `ref_or_null`、`index_merge`、`unique_subquery` 等。前几种是用主键或唯一键精确命中，`ref` 是非唯一索引等值匹配，`range` 是范围扫描，`index` 是走索引全扫，`ALL` 是全表扫描。`key_len` 能看出联合索引用到了第几列，比如 `varchar(64) NOT NULL` 的 utf8mb4 列在 MySQL 5.7 里占 258 字节（64×4 + 2 个长度字节），可空列还要再加 1 字节；如果联合索引的总长度只等于第一列，就说明后面的列没有参与定位。

`rows` 是优化器基于索引统计信息的**估算值**，不是实际扫描行数；`filtered` 是过滤后剩余比例的估算，两者相乘才是估算返回行数。它们受统计信息准确性影响很大，所以排查时不能只盯 `rows` 数字本身，要结合 `EXPLAIN FORMAT=JSON` 里的 `cost`、`rows_examined_per_scan` 一起看。`Extra` 常见的是这几类标记：`Using index` 表示覆盖索引，`Using index condition` 表示索引条件下推，`Using where` 表示回表后又做了一层过滤，`Using filesort` 和 `Using temporary` 分别是额外排序和临时表。

## 三个典型的索引失效场景

先建一张本地示例表，方便复现后面的案例：

```sql
CREATE TABLE t_order (
  id BIGINT NOT NULL AUTO_INCREMENT,
  user_id BIGINT NOT NULL,
  phone VARCHAR(20) NOT NULL,
  status TINYINT NOT NULL,
  created_at DATETIME NOT NULL,
  remark VARCHAR(255) DEFAULT NULL,
  PRIMARY KEY (id),
  KEY idx_user_phone (user_id, phone),
  KEY idx_status_created (status, created_at),
  KEY idx_created (created_at)
) ENGINE=InnoDB;

-- 案例一：对索引列做函数运算，索引失效
EXPLAIN SELECT * FROM t_order WHERE DATE(created_at) = '2020-04-01';
-- 改成范围条件，才能走 idx_created
EXPLAIN SELECT id, user_id, status, created_at FROM t_order
WHERE created_at >= '2020-04-01 00:00:00' AND created_at < '2020-04-02 00:00:00';
```

对索引列套函数、隐式类型转换、前导模糊 `LIKE '%abc'`，都会让 B+ 树无法按有序键定位，只能逐行计算条件。隐式转换经常发生在字段定义和参数类型不一致时，比如 `phone` 是 varchar，代码里传了 Long 类型，MySQL 会把列转成数字再比较，索引自然用不上。用字符串参数和字符串列比较，或者显式转换参数类型，才能保留索引。

联合索引还要遵循最左前缀。`idx_status_created (status, created_at)` 能支持 `status = 1` 加 `created_at` 范围过滤，但如果 SQL 是 `WHERE status = 1 AND created_at > '2020-04-01' ORDER BY user_id`，`user_id` 不在这个索引里，必须回表后再排序，`Extra` 会出现 `Using filesort`。另外，范围条件之后的索引列通常没法再用于等值定位，所以联合索引的顺序一般按“等值列在前、范围列在后、排序列尽量连续”来设计。5.6 之后开启了索引条件下推，范围列后面的列虽然不能直接缩小索引扫描区间，但能在索引层先过滤掉不满足条件的记录，`Extra` 会显示 `Using index condition`，这比全部回表后再过滤要省很多随机 I/O。

回表是另一类常见损耗。二级索引叶子节点只存主键值，查到主键后还要去聚簇索引取整行，这一步是随机 I/O，`SELECT *` 扫几千行就意味着几千次回表。把查询需要的列放进联合索引成为覆盖索引，`Extra` 会显示 `Using index`。这里有个 InnoDB 的细节：二级索引记录里默认会带上主键列，所以 `idx_status_created (status, created_at)` 在物理顺序上等同于 `(status, created_at, id)`，需要 `id` 的查询同样可能是覆盖索引。

## 排序、深分页与优化器误判

排序字段不在索引顺序里会触发 filesort。MySQL 5.7 的 filesort 有两种主要实现：把所有查询列都放进排序缓冲区（single-pass），或者只放排序字段和行指针、排完再回表取数据（two-pass）。选择哪一种受 `max_length_for_sort_data` 和行长度影响，`sort_buffer_size` 决定排序缓冲区大小，超出内存会用到临时文件。当 `LIMIT` 较小且优化器判断行数不多时，会用优先队列维护前 N 条，不必对全量数据排序，比完整排序快，前提是估算的行数确实少。

深分页是另一种高频问题：

```sql
-- 扫描并丢弃前 10 万行，耗时随偏移量线性增长
SELECT id, user_id, status, created_at
FROM t_order WHERE status = 1
ORDER BY created_at DESC LIMIT 100000, 20;

-- 游标方式：记住上一页最后的 (created_at, id)
SELECT id, user_id, status, created_at
FROM t_order
WHERE status = 1 AND (created_at, id) < ('2020-03-01 12:00:00', 123456)
ORDER BY created_at DESC, id DESC LIMIT 20;

-- 延迟关联：先在覆盖索引里分页拿主键，再回表取详情
SELECT o.* FROM t_order o
JOIN (SELECT id FROM t_order WHERE status = 1
      ORDER BY created_at DESC LIMIT 100000, 20) t ON o.id = t.id;
```

游标分页要求排序键稳定且唯一，所以把 `id` 作为第二排序字段补齐。上面的行值比较能利用 `(status, created_at, id)` 这个隐含顺序做范围定位，MySQL 5.7 也支持行构造器的范围优化；它不能跳页，适合信息流和导出场景。延迟关联把无用的回表推迟到最终 20 行，子查询本身仍然要扫描并丢弃前 10 万条索引项，只是每条更轻量，因为它只读 `(status, created_at, id)` 覆盖索引。数据量继续涨时，延迟关联也会到瓶颈，还是得考虑按时间分区或预聚合。

优化器也会选错索引。常见的情况是 `status` 只有两种取值且分布极不均匀，或者索引统计信息过期，优化器对 `idx_status_created` 的选择性估算偏离实际，放着复合索引不用，反而扫了另一个单列索引。`ANALYZE TABLE` 更新统计信息能缓解一部分问题；`FORCE INDEX` 或 `USE INDEX` 能临时纠正，但它把索引选择硬编码进了 SQL，数据分布变化后可能变成新负担。更稳妥的做法是先用 `optimizer_trace` 看清楚优化器考虑了哪些候选路径、每条路径的 cost 是多少，再决定是调索引、拆 SQL 还是改写分页方式。

## 从慢日志到执行计划的排查顺序

1. 打开慢日志：`slow_query_log = ON`、`long_query_time = 1`，并开启 `log_queries_not_using_indexes`，但要注意后者会把很多小表查询也记下来，日志量会很大。慢日志先用 `mysqldumpslow` 或 `pt-query-digest` 聚合，按总耗时排序，别只看单次最慢的一条。
2. 用 `EXPLAIN` 看类型、索引、扫描行数和额外操作，再看 `EXPLAIN FORMAT=JSON` 的 `cost` 与 `rows_examined_per_scan`。
3. 需要实际行数和过滤情况时，在会话里开启 `optimizer_trace`，执行一次 SQL 后查 `information_schema.OPTIMIZER_TRACE`，或者用 `FLUSH STATUS` 前后对比 `Handler_read_*` 状态变量。
4. 修复后不要只看单条 SQL 变快了，还要确认新索引对写入和已有查询没有负面影响，联合索引不是越多越好。

还有两个容易被忽略的限制：MySQL 5.7 的 `EXPLAIN` 不会真正执行 SQL，也不支持 `EXPLAIN ANALYZE`（8.0.18 才加入），所以它给出的行数是估算，遇到统计信息严重失真时要以实际执行情况为准；`ORDER BY ... LIMIT` 在分页参数很大时，哪怕索引和排序都正确，代价也会线性上升，这时问题已经从索引设计变成了数据模型设计，靠加索引救不回来。

排查慢查询时，先拿执行计划和实际扫描行数对照，再判断是索引失效、排序回表还是优化器估算偏了；单条 SQL 优化完，还要用同类查询和写入压测确认代价没有转移到别处。

## 参考文档

- [MySQL 8.0 Reference Manual: EXPLAIN Output Format](https://dev.mysql.com/doc/refman/8.0/en/explain-output.html)
- [MySQL 8.0 Reference Manual: Optimizing Queries with EXPLAIN](https://dev.mysql.com/doc/refman/8.0/en/using-explain.html)
- [MySQL 8.0 Reference Manual: The Slow Query Log](https://dev.mysql.com/doc/refman/8.0/en/slow-query-log.html)
- [MySQL Server Blog: MySQL EXPLAIN Explained](https://dev.mysql.com/blog-archive/mysql-explain-explained/)
- [Severalnines: Using Explain to Improve SQL Query Performance](https://severalnines.com/blog/using-explain-improve-sql-query-performance)
