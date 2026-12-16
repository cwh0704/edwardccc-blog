---
title: "MySQL 8.0 执行计划深入：EXPLAIN ANALYZE"
date: 2023-03-10 22:07:00
description: "用 EXPLAIN ANALYZE 对照优化器估算与真实执行，读懂实际耗时、行数和 loops，结合统计信息与直方图定位索引选择问题并避开常见误读。"
categories:
  - 数据与存储
tags:
  - MySQL
  - 性能优化
cover: /img/covers/mysql-explain-analyze.svg
---

普通 `EXPLAIN` 给出的 rows 和 cost 都是优化器估算出来的，慢查询排查最难受的地方就在这里：估算说只扫 100 行，实际可能扫了 10 万行，或者优化器认为走索引更便宜，结果每个循环都回表一次。MySQL 8.0.18 引入的 `EXPLAIN ANALYZE` 会真正执行语句，并把每一层算子的估算值和实际值并排打印出来，算是把“盲猜”变成了“对账”。

我在一张本地示例订单表上对比过同一句 SQL，普通 `EXPLAIN` 显示走了联合索引、预估 200 行，`EXPLAIN ANALYZE` 却显示内层循环执行了 15 万次。问题不在索引本身，而在两列的相关性让优化器把过滤率算错了。

<!-- more -->

## 输出怎么读：估算值与真实值并排

`EXPLAIN ANALYZE` 只支持 TREE 格式，不能和 `FORMAT=JSON` 或 `FORMAT=TRADITIONAL` 同时使用。先在本地准备一张表和一点数据：

```sql
CREATE TABLE t_order (
  id BIGINT NOT NULL AUTO_INCREMENT,
  user_id BIGINT NOT NULL,
  status TINYINT NOT NULL,
  created_at DATETIME NOT NULL,
  amount DECIMAL(10,2) NOT NULL,
  PRIMARY KEY (id),
  KEY idx_status_created (status, created_at),
  KEY idx_user (user_id)
) ENGINE=InnoDB;

EXPLAIN ANALYZE
SELECT o.id, o.user_id, o.amount
FROM t_order o
JOIN t_user u ON u.id = o.user_id
WHERE o.status = 1
  AND o.created_at >= '2023-01-01'
  AND u.level = 2;
```

输出形如：

```text
-> Nested loop inner join  (cost=1890.5 rows=420) (actual time=0.412..186.331 rows=118 loops=1)
    -> Filter: (u.level = 2)  (cost=621.7 rows=622) (actual time=0.196..4.882 rows=156 loops=1)
        -> Table scan on u  (cost=621.7 rows=6220) (actual time=0.031..2.105 rows=6220 loops=1)
    -> Index lookup on o using idx_user (user_id=u.id)  (cost=1.42 rows=1.1) (actual time=0.008..1.162 rows=1 loops=156)
        -> Filter: ((o.status = 1) and (o.created_at >= '2023-01-01'))  (actual time=0.007..1.158 rows=0.76 loops=156)
```

读的时候抓四个点：

1. 每个节点前面的 `cost=... rows=...` 是优化器的估算，后面的 `(actual time=... rows=... loops=...)` 是真实执行结果。两组数字差一个数量级，就说明统计信息或代价模型失真。
2. `actual time` 是第一个匹配行到最后一个匹配行的时间，单位毫秒；对 `loops > 1` 的节点，报告的是单次循环的平均值，想看总耗时要把 `actual time` 和 `rows` 都乘以 `loops`。
3. 从最内层、`rows` 最大或 `loops` 最多的节点开始看，它们通常是扫描量的来源。像上面内层索引查找执行了 156 次，每次过滤后只剩不到 1 行，累计时间才是大头。
4. `rows=0` 且时间近似为 0 的节点多半是 `Never executed` 或者条件被短路，不要被节点数量迷惑。

## 统计信息失真与直方图

优化器选错索引，十有八九和数据分布有关。InnoDB 的统计信息只维护索引前缀的 cardinality，并且是抽样估算的；当多列强相关时，优化器默认各列独立，会把组合条件的过滤率相乘，估算值就会严重偏离现实。比如 `status` 只有 0 和 1 两种值，`created_at` 又集中在最近一个月，优化器可能认为 `status = 1 AND created_at >= ...` 只占万分之一，于是选择了走二级索引回表，实际却命中了大半个表。

MySQL 8.0 提供了列直方图，可以显式收集数据分布：

```sql
-- 为非索引列收集直方图，默认 100 个桶
ANALYZE TABLE t_order UPDATE HISTOGRAM ON status, amount WITH 100 BUCKETS;

-- 查看直方图信息（JSON 格式）
SELECT TABLE_NAME, COLUMN_NAME, HISTOGRAM
FROM information_schema.COLUMN_STATISTICS
WHERE TABLE_NAME = 't_order';

-- 排查结束后可以删除，避免维护成本
ANALYZE TABLE t_order DROP HISTOGRAM ON amount;
```

直方图对等值条件、范围条件的估算都有帮助，特别是 `WHERE col > ?` 这种在索引列上范围分布不均匀的情况。但要注意两点：直方图只对单列有效，解决不了列间相关性；每次更新直方图都要扫描全表并写入数据字典，写入频繁的大表不要频繁跑。另外，直方图不会自动更新，数据分布变化后估算可能重新失准。

对于列间相关性更强的问题，可以在确认 SQL 稳定后建立合适的联合索引，或者调整 SQL 让驱动表顺序符合实际过滤量。还有一种情况是统计信息本身太久没更新：`innodb_stats_persistent` 开启时统计信息会持久化，但表数据大量变更后仍可能滞后，可以通过 `ANALYZE TABLE` 手动刷新，同时检查 `innodb_stats_persistent_sample_pages` 是否太小导致抽样波动。

## 几个容易误用的地方

首先，`EXPLAIN ANALYZE` 会真的执行语句，代价和 SQL 本身一样高。对慢查询直接跑可能拖垮实例，尤其带排序、聚合或全表扫描的语句。排查时最好在从库或本地样本库上跑，或者把原 SQL 限定在主键范围、加上很小的 `LIMIT` 观察计划形状，但要知道加了 `LIMIT` 之后的执行计划可能和原 SQL 不同。

其次，结果受缓存和并发影响。第一次执行可能因为 buffer pool 冷而出现大量物理读，第二次执行时间明显变短；如果只跑一次就下结论，很容易把缓存效应误判成执行计划差异。我一般会连续跑两三次，重点看 `rows`、`loops` 和节点结构是否稳定，而不是盯绝对毫秒数。

还有一点，`EXPLAIN ANALYZE` 目前在 MySQL 8.0 里主要用于 `SELECT` 语句，不要习惯性地套在 `UPDATE`、`DELETE` 上；遇到 DML 时要先在事务里改成等价的 `SELECT` 分析，再决定改法。

## 从计划回到索引与 SQL

拿到实际执行数据后，优化方向通常比较明确：如果某个全表扫描节点的实际行数很大而过滤后很少，考虑建覆盖索引或把过滤条件前移；如果嵌套循环内层 loops 很高，优先让过滤后行数更少的表做驱动表，或者把子查询改成 JOIN 让优化器有更多重排空间；如果出现 `Sort` 节点且 cost 很高，检查排序字段能否被索引顺序覆盖。

```sql
-- 示例：把过滤后更有区分度的 created_at 放在联合索引前导列
ALTER TABLE t_order ADD INDEX idx_created_status (created_at, status), ALGORITHM=INPLACE, LOCK=NONE;

-- 再次对比真实执行情况
EXPLAIN ANALYZE
SELECT id, user_id, amount FROM t_order
WHERE created_at >= '2023-01-01' AND status = 1
ORDER BY created_at DESC
LIMIT 50;
```

最后要记住，执行计划不是一次定终身。表从几万行涨到几百万行、数据分布变化、实例参数调整，都可能让同一个计划走上不同的分支。把 `EXPLAIN ANALYZE` 纳入慢 SQL 复盘流程，比背“索引失效的十条规则”可靠得多。
