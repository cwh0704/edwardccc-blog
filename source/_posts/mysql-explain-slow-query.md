---
title: "MySQL 慢查询优化：读懂 EXPLAIN 执行计划"
date: 2020-04-08 23:30:00
description: "按阅读顺序拆解 MySQL EXPLAIN 的 type、key、rows 与 Extra 字段，结合索引失效、回表、排序和深分页案例，总结一套从慢日志到执行计划的排查方法与常见误判。"
categories:
  - 数据与存储
tags:
  - MySQL
  - 性能优化
cover: /img/covers/mysql-explain-slow-query.svg
---

一条列表查询在本地几百条数据时只要几毫秒，导入二十万条示例订单后突然变成三四秒。慢日志里就这一条 SQL，过滤字段上也明明建了索引。把 EXPLAIN 打出来一看，`possible_keys` 里有索引，`key` 却是 NULL，`type` 是 ALL，`rows` 差不多二十万。这时候讨论“加什么索引”没意义，得先搞清楚优化器为什么不用现有的索引。

<!-- more -->

## EXPLAIN 列按什么顺序读

一条执行计划我会按这个顺序看：`table` 找到涉及的表，`type` 判断访问方式，`key` 和 `key_len` 看用了哪个索引、用了多长，`rows` 和 `filtered` 估算扫描量与过滤后比例，最后看 `Extra` 判断排序、临时表、回表这些附加动作。`id` 和 `select_type` 在子查询和关联查询里用于判断执行顺序，单表查询可以略过。

`type` 的好坏大致是 `system > const > eq_ref > ref > range > index > ALL`。前几种是用主键或唯一键精确命中，`ref` 是非唯一索引等值匹配，`range` 是范围扫描，`index` 是走索引全扫，`ALL` 是全表扫描。`key_len` 能看出联合索引用到了第几列，比如 `varchar(64) NOT NULL` 的 utf8mb4 列在 MySQL 5.7 里占 258 字节（64×4 + 2 长度字节），联合索引只用了 258 而不是更大值，就说明后面的列没有走到。

`rows` 是优化器基于索引统计信息的**估算值**，不是实际扫描行数；`filtered` 是过滤后剩余比例的估算，两者相乘才是估算返回行数。它们受统计信息准确性影响很大，所以排查时不能只盯 `rows` 数字本身，要结合 `EXPLAIN FORMAT=JSON` 里的 cost 一起看。

## 三个典型的索引失效现场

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

案例一是最容易犯的写法。对列套函数、隐式类型转换（字符串列和数字比较）、前导模糊 `LIKE '%abc'`，都会让 B+ 树无法按有序键定位，只能逐行计算条件。隐式转换还经常发生在字段定义和参数类型不一致时，比如 `phone` 是 varchar，代码里传了 Long 类型。

案例二是联合索引最左前缀。`idx_status_created (status, created_at)` 能支持 `status = 1` 加 `created_at` 范围过滤，但如果 SQL 是 `WHERE status = 1 AND created_at > '2020-04-01' ORDER BY user_id`，`user_id` 根本不在这个索引里，必须回表后再排序，`Extra` 会出现 `Using filesort`。另外注意，范围条件之后的索引列通常没法再用于等值定位，联合索引的顺序要按“等值列在前、范围列在后、排序列尽量连续”来设计。

案例三是回表。二级索引叶子节点只存主键值，查到主键后还要去聚簇索引取整行，这一步是随机 I/O。`SELECT *` 在扫描几千行时意味着几千次回表。把需要的列放进联合索引成为覆盖索引，`Extra` 会显示 `Using index`；如果只有部分条件下推到索引层过滤，则是 `Using index condition`（索引条件下推，5.6 起默认开启）。

## 排序、深分页与优化器误判

排序字段不在索引顺序里会触发 filesort，MySQL 5.7 有两种实现：全字段排序和只取排序字段加行指针再回表。当 `LIMIT` 较小且结果行数不多时，优化器会用优先队列做堆排序，内存里维护前 N 条，这比全排序快，但前提是行数真的少。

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

游标分页要求排序键稳定且唯一，所以把 `id` 作为第二排序字段补齐；它不能跳页，适合信息流和导出场景。延迟关联把无用的回表推迟到最终 20 行，但子查询本身仍然要扫描并丢弃前 10 万条索引项，只是每条更轻量，数据量继续涨时还是得考虑按时间分区或预聚合。

优化器也会选错索引。曾经遇到 `status` 只有两种取值、分布极不均匀，`idx_status_created` 的选择性估算偏离实际，优化器放着复合索引不用反而扫了另一个单列索引。`ANALYZE TABLE` 更新统计信息能缓解一部分问题，用 `FORCE INDEX` 或 `USE INDEX` 能临时纠正，但它是硬编码，数据分布变化后可能变成新负担。更好的做法是先用 `optimizer_trace` 看清楚优化器算了哪些候选路径、每条 cost 是多少，再决定是调索引、拆 SQL 还是改写分页方式。

## 一套可执行的排查顺序

1. 打开慢日志：`slow_query_log = ON`、`long_query_time = 1`，并开启 `log_queries_not_using_indexes`，但要注意后者会把很多小表查询也记下来，日志量会很大。
2. 用 `EXPLAIN` 看类型、索引、额外操作，再看 `EXPLAIN FORMAT=JSON` 的 `cost` 与 `rows_examined_per_scan`。
3. 需要实际行数时，在会话里开启 `optimizer_trace`，执行一次 SQL 后查 `information_schema.OPTIMIZER_TRACE`，或者用 `FLUSH STATUS` 前后对比 `Handler_read_*` 状态变量。
4. 修复后不要只看单条 SQL 变快了，还要确认新索引对写入和已有查询没有负面影响，联合索引不是越多越好。

最后提醒两个坑：`EXPLAIN` 不会真正执行 SQL（5.7 没有 `EXPLAIN ANALYZE`），所以它给出的行数是估算，遇到统计信息严重失真时要以实际执行情况为准；`ORDER BY ... LIMIT` 在分页参数很大时，哪怕索引和排序都正确，代价也会线性上升，这时问题已经从索引设计变成了数据模型设计。
