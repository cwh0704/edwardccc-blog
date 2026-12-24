---
title: "MySQL 8.0 执行计划深入：EXPLAIN ANALYZE"
date: 2023-03-10 22:07:00
description: "用 EXPLAIN ANALYZE 对照优化器估算与真实执行，读懂 actual time、rows 与 loops，结合统计信息、直方图和索引判断定位选错索引与估算失真。"
categories:
  - 数据与存储
tags:
  - MySQL
  - 性能优化
cover: /img/covers/mysql-explain-analyze.svg
---

普通 `EXPLAIN` 给出的 rows 和 cost 都是优化器估算值，慢查询排查最难受的地方就在这里：估算说只扫 100 行，实际可能扫了 10 万行；优化器认为走索引更便宜，结果每个循环都得回表。MySQL 8.0.18 引入的 `EXPLAIN ANALYZE` 会真正执行语句，把每一层算子的估算值和实际值并排打印出来。

在示例订单表上，普通 `EXPLAIN` 可能显示走了联合索引、预估几百行，`EXPLAIN ANALYZE` 却显示内层循环执行了十几万次。问题往往不在索引是否存在，而在两列相关性让优化器把过滤率算错了。

<!-- more -->

## 估算值与真实值并排

`EXPLAIN ANALYZE` 只支持 TREE 格式，不能和 `FORMAT=JSON` 或 `FORMAT=TRADITIONAL` 同时使用；MySQL 8.0.21 起可以显式写 `FORMAT=TREE`。先在本地准备两张表和一点数据：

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

CREATE TABLE t_user (
  id BIGINT NOT NULL AUTO_INCREMENT,
  level TINYINT NOT NULL,
  PRIMARY KEY (id)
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
    -> Filter: ((o.status = 1) and (o.created_at >= '2023-01-01'))  (cost=4.87 rows=0.76) (actual time=0.010..1.169 rows=0.76 loops=156)
        -> Index lookup on o using idx_user (user_id=u.id)  (cost=1.42 rows=1.1) (actual time=0.008..1.162 rows=1 loops=156)
```

读的时候抓四个点：

1. 每个节点前面的 `cost=... rows=...` 是优化器的估算，后面的 `(actual time=... rows=... loops=...)` 是真实执行结果。两组数字差一个数量级，就说明统计信息或代价模型失真。
2. `actual time` 是第一个匹配行到最后一个匹配行的时间，单位毫秒；对 `loops > 1` 的节点，`actual time` 和 `actual rows` 报的都是单次循环的平均值，想看总耗时要把 `actual time` 乘以 `loops`（总行数同理）。
3. 从最内层、`rows` 最大或 `loops` 最多的节点开始看，它们通常是扫描量的来源。像上面内层索引查找执行了 156 次，每次约 1.16ms，累计约 180ms，和整个 join 的 186ms 基本对上，耗时大头就在这。
4. 节点根本没执行时会直接显示 `(never executed)`，而不是 `rows=0`；`rows=0` 且 `loops > 0` 表示执行过但没有产出。不要被节点数量迷惑，先找真正跑了大量循环的分支。

`EXPLAIN ANALYZE` 只返回计划，不把查询结果返回给客户端，但读取路径和行数统计是真实发生的。MySQL 8.0.20 起支持用 `KILL QUERY` 或 Ctrl-C 中止执行，跑之前要心里有数。

## 统计信息失真与直方图

优化器选错索引，十有八九和数据分布有关。InnoDB 的统计信息默认持久化（`innodb_stats_persistent=ON`），只维护索引前缀的 cardinality（如 `n_diff_pfx01`、`n_diff_pfx02`），并且由 `innodb_stats_persistent_sample_pages` 控制抽样页数，默认只有 20 页，大表上抽样波动可能不小。当多列强相关时，优化器默认各列独立，会把组合条件的过滤率相乘，估算值就会严重偏离现实。比如 `status` 只有 0 和 1 两种值，`created_at` 又集中在最近一个月，优化器可能认为 `status = 1 AND created_at >= ...` 只占万分之一，于是选择了走二级索引回表，实际却命中了大半个表。

MySQL 8.0 提供了列直方图，可以显式收集数据分布：

```sql
-- 为非索引列收集直方图，默认 100 个桶，N 取值范围 1 到 1024
ANALYZE TABLE t_order UPDATE HISTOGRAM ON status, amount WITH 100 BUCKETS;

-- 查看直方图信息（JSON 格式，注意 histogram-type 是 singleton 还是 equi-height）
SELECT TABLE_NAME, COLUMN_NAME, HISTOGRAM
FROM information_schema.COLUMN_STATISTICS
WHERE TABLE_NAME = 't_order';

-- 排查结束后可以删除，避免维护成本
ANALYZE TABLE t_order DROP HISTOGRAM ON amount;
```

直方图对等值条件、范围条件的估算都有帮助，特别是 `WHERE col > ?` 这种分布不均匀又没索引的情况。需要注意几点：直方图只在列上维护，默认 100 个桶，唯一值数量不超过桶数时生成 singleton 直方图，否则生成 equi-height 直方图；它只对单列有效，解决不了列间相关性；每次更新直方图都要扫描表并写入数据字典，写入频繁的大表不要频繁跑；直方图不会自动更新，数据分布变化后估算可能重新失准。MySQL 8.0 里几何类型和 JSON 列不支持直方图。

对于列间相关性更强的问题，可以在确认 SQL 稳定后建立合适的联合索引，或者调整 SQL 让驱动表顺序符合实际过滤量，必要时先用索引提示验证思路再改结构。还有一种情况是统计信息本身太久没更新：表数据大量变更后，可以用 `ANALYZE TABLE t_order;` 手动刷新 InnoDB 统计信息，并检查 `innodb_stats_persistent_sample_pages` 是否太小导致抽样波动。`EXPLAIN ANALYZE` 本身不会更新统计信息。

## 执行前先确认代价

`EXPLAIN ANALYZE` 会真的执行读取路径，代价和 SQL 本身一样高。对慢查询直接跑可能拖垮实例，尤其带排序、聚合或全表扫描的语句；排查时最好在从库或本地样本库上跑，或者把原 SQL 限定在主键范围、加很小的 `LIMIT` 观察计划形状，但要知道加了 `LIMIT` 之后的计划可能和原 SQL 不同。SELECT 里调用的有副作用的存储函数同样会执行，这一点容易被忽略。

关于 DML 也要说清楚：MySQL 8.0 的 `EXPLAIN ANALYZE` 支持 SELECT、TABLE（8.0.19 起）以及多表 UPDATE/DELETE，单表 UPDATE/DELETE 会提示无法由迭代器执行器执行。不同版本里写操作是否真正落盘的表现并不完全一致，没必要去赌，排查 DML 仍应在测试库、从库或可回滚环境里进行。

结果还会受缓存和并发影响。第一次执行可能因为 buffer pool 冷而出现大量物理读，第二次执行时间明显变短；如果只跑一次就下结论，很容易把缓存效应误判成执行计划差异。一般连续跑两三次，重点看 `rows`、`loops` 和节点结构是否稳定，不必盯绝对毫秒数；实例上有其他负载时，单次耗时波动更大。

## 从计划回到索引与 SQL

拿到实际执行数据后，优化方向通常比较明确：如果某个全表扫描节点的实际行数很大而过滤后很少，考虑建覆盖索引或把过滤条件下推；如果嵌套循环内层 loops 很高，优先让过滤后行数更少的表做驱动表，或者把子查询改成 JOIN 让优化器有更多重排空间；如果出现 `Sort` 节点且耗时很高，检查排序字段能否被索引顺序覆盖。

```sql
-- 示例：按用户和状态查最近订单时，现有 idx_user 仍需回表过滤 status 并排序
-- 按等值列在前、排序列在后的原则建联合索引，利用索引反向扫描消除 Sort
ALTER TABLE t_order ADD INDEX idx_user_status_created (user_id, status, created_at), ALGORITHM=INPLACE, LOCK=NONE;

-- 再次对比真实执行情况，确认访问路径切换且 Sort 节点消失
EXPLAIN ANALYZE
SELECT id, user_id, amount FROM t_order
WHERE user_id = 10086 AND status = 1
ORDER BY created_at DESC
LIMIT 50;
```

`ALGORITHM=INPLACE, LOCK=NONE` 明确要求在线 DDL，条件不满足时会直接报错，不会悄悄退化成锁表，这比默默阻塞业务安全；大表变更仍建议安排在低峰窗口，并提前评估磁盘和复制延迟。

执行计划不会一成不变。表从几万行涨到几百万行、数据分布变化、实例参数调整，都可能让同一个 SQL 走上不同分支。把 `EXPLAIN ANALYZE` 纳入慢 SQL 复盘流程，记录当时的实际 rows、loops、访问路径和统计信息状态，比背“索引失效的十条规则”可靠得多。

## 参考文档

- [MySQL 8.0 Reference Manual — EXPLAIN Statement](https://docs.oracle.com/cd/E17952_01/mysql-8.0-en/explain.html)
- [MySQL 8.0 Reference Manual — EXPLAIN Output Format](https://docs.oracle.com/cd/E17952_01/mysql-8.0-en/explain-output.html)
- [MySQL 8.0 Reference Manual — ANALYZE TABLE Statement](https://docs.oracle.com/cd/E17952_01/mysql-8.0-en/analyze-table.html)
- [MySQL 8.0 Reference Manual — Configuring Persistent Optimizer Statistics Parameters](https://docs.oracle.com/cd/E17952_01/mysql-8.0-en/innodb-persistent-stats.html)
- [Percona Blog — Using Explain Analyze in MySQL 8](https://www.percona.com/blog/using-explain-analyze-in-mysql-8/)
