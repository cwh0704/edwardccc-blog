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

普通执行计划中的扫描行数来自估算，不能确认某个内层查找实际重复了多少次。MySQL 八点零的执行分析会运行读取语句，记录迭代器的产出和耗时。排查重点是找出估算偏差开始出现的位置，再判断它是否放大了回表、排序或连接成本，避免只盯最终耗时。

<!-- more -->

## 迭代器计数与时间口径

执行分析从八点零点十八开始提供，使用树形格式；八点零点二十一允许显式指定该格式。查询不向客户端返回业务结果，但会真实执行读取路径。带聚合、排序或昂贵函数的语句仍然会消耗资源，执行分析不能代替执行前的代价评估。

每个迭代器包含估算行数、实际产出行数和循环次数。循环多次时，实际行数是每次循环的平均产出，总产出近似等于平均行数乘循环数。过滤节点的产出小，不代表它读取的行数小，要继续检查它的子节点。未执行的分支与执行过但没有结果的分支也应区分。

### 节点耗时不能直接相加

实际时间的前一个值是首次返回行的时间，后一个值是完成该迭代器的时间，单位为毫秒。循环多次时按循环平均，节点耗时包含子迭代器，不包含父迭代器。把所有节点时间相加会重复计算，乘循环数也只能帮助观察重复工作，不能当成独立的墙钟总耗时。

平均行数出现小数是正常现象，表示不同循环产出不一致。显示值经过舍入后，再乘循环次数可能与精确结果略有差异，应结合独立计数核对。只比较输出行数会遗漏被过滤的候选，连接内层的查找节点和过滤节点需要成对阅读。

部分迭代器没有完整的代价估算，缺少某个成本值不能解释为没有成本。优化器的代价单位也不等于毫秒，不能将估算数字直接除以实测时间计算“准确率”。更有用的比较是数量级偏差是否改变访问路径，以及偏差从哪个输入阶段开始。

执行分析还会增加计时与计数开销，短查询的微小时间差不适合据此排名。不同参数可能触发完全不同的分布，应至少覆盖稀少值、常见值和边界日期，保留计划形态与计数，再用独立请求观察实际延迟。

父节点等待子节点输出，排序等阻塞节点还可能在首行之前处理大量输入。应同时观察首行时间、完成时间和输入行数。首次执行的缓存未命中会增加读取成本，连续执行的比较要保持参数和环境一致，不能把缓存变热误认为结构改进。

| 字段 | 可用来判断 | 常见误读 |
| --- | --- | --- |
| 估算行数 | 优化器选择的依据 | 当成真实扫描量 |
| 实际行数 | 单次循环产出 | 当成整个节点累计量 |
| 循环次数 | 内层重复工作 | 只看单次耗时忽略重复 |
| 完成时间 | 含子节点的执行成本 | 跨节点求和得到总耗时 |

## 用两次连接循环校验计数

实验使用空白本地 MySQL 八点零点三十二实例，新建专用库并在末尾清理。两名二级用户各关联不同数量的订单，最终有三笔符合状态条件。固定连接顺序和索引提示，仅用于展示循环计数，不把这条强制路径作为业务优化建议。

```sql
CREATE DATABASE lab_analyze_2023;
USE lab_analyze_2023;
CREATE TABLE t_user (
  id BIGINT PRIMARY KEY, level TINYINT NOT NULL
) ENGINE=InnoDB;
CREATE TABLE t_order (
  id BIGINT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  status TINYINT NOT NULL,
  created_at DATETIME NOT NULL,
  amount DECIMAL(10,2) NOT NULL,
  KEY idx_user (user_id),
  KEY idx_status_created (status, created_at)
) ENGINE=InnoDB;
INSERT INTO t_user VALUES (1,2),(2,1),(3,2);
INSERT INTO t_order VALUES
  (1,1,1,'2023-02-01',10),(2,1,1,'2023-02-02',20),
  (3,1,0,'2023-02-03',30),(4,2,1,'2023-02-01',40),
  (5,3,1,'2023-02-01',50),(6,3,0,'2023-02-02',60);
ANALYZE TABLE t_user, t_order;
EXPLAIN ANALYZE
SELECT o.id, o.amount
FROM t_user u STRAIGHT_JOIN t_order o FORCE INDEX (idx_user)
  ON o.user_id = u.id
WHERE u.level = 2 AND o.status = 1;
SELECT COUNT(*) AS lookup_total, SUM(o.status = 1) AS matched_total
FROM t_user u JOIN t_order o ON o.user_id = u.id WHERE u.level = 2;
SELECT o.id, o.amount
FROM t_user u JOIN t_order o ON o.user_id = u.id
WHERE u.level = 2 AND o.status = 1 ORDER BY o.id;
ANALYZE TABLE t_order UPDATE HISTOGRAM ON amount WITH 4 BUCKETS;
SELECT COLUMN_NAME,
       JSON_UNQUOTE(JSON_EXTRACT(HISTOGRAM, '$."histogram-type"')) AS histogram_type,
       JSON_LENGTH(JSON_EXTRACT(HISTOGRAM, '$.buckets')) AS buckets
FROM information_schema.COLUMN_STATISTICS
WHERE SCHEMA_NAME = 'lab_analyze_2023' AND TABLE_NAME = 't_order';
ANALYZE TABLE t_order DROP HISTOGRAM ON amount;
DROP DATABASE lab_analyze_2023;
```

本地测试环境实际输出摘录，计划只保留节点行数与循环，完整计划另存实验记录：

```text
lookup_total  matched_total
5             3
id  amount
1   10.00
2   20.00
5   50.00
COLUMN_NAME  histogram_type  buckets
amount       equi-height    4
外层用户过滤：rows=2，loops=1
内层 idx_user 查找：rows=2，loops=2
内层状态过滤：rows=2，loops=2
连接结果：rows=3，loops=1
```

独立计数确认查找累计取得五笔订单，状态过滤后剩三笔。理论平均分别为二点五和一点五，本次版本的树形输出按整数显示，两者均为二。直接用显示值乘两次循环会得到四，不能还原精确总量；平均值的语义与显示精度需要分别理解。

计划中的代价和毫秒数不作为性能结论。实验数据目录位于临时内存文件系统，六行数据不能证明大表会选择同样路径，也不能检验磁盘冷读。保留完整输出与独立计数，可以验证循环关系，同时避免把舍入误差误判成查询漏行。

## 统计信息与直方图的分工

InnoDB 持久化统计按索引前缀记录基数，采样页数会影响稳定性。大量修改、数据倾斜和列间相关性都可能造成估算偏差，但不能仅看到偏差就断定采样不足。需要先核对实际参数分布，区分某个罕见值、局部时间段和多列联合条件的影响。

列直方图适合描述单列分布，创建时可指定一至一千零二十四个桶，未指定时使用一百个。不同值数量较少时生成单值桶，更多时使用等高桶。它既不建立访问索引，也不减少读取行数，只是给优化器提供更细的选择性信息。

### 单列信息无法表达联合相关性

状态与时间高度相关时，分别统计两列也不能完整描述组合分布。联合索引可能改善访问路径与前缀基数估计，但是否值得增加要结合查询频率和写入成本。直方图创建后不会随每次写入自动刷新，分布持续变化时需要安排重新收集并验收计划。

收集统计信息本身需要扫描和资源预算。实验在六行表上执行，不应复制成线上高频任务；检查统计视图时同时限定库名与表名，防止误读其他环境的同名表。删除直方图可以撤销这次信息变更，但不保证优化器立即回到某份历史计划。

## 从放大节点选择改动

连接内层循环很多时，应先问外层过滤是否足够早、连接键是否有合适索引。一次查找很便宜，累计执行几十万次仍然昂贵。将过滤条件移入正确关系或预先聚合，必须保持重复行与空值语义，尤其不能把外连接悄悄改成内连接。

排序输入远大于返回结果时，可以检查等值列之后的索引顺序是否匹配排序，并限制投影宽度。覆盖索引减少回表，索引条件下推减少无效回表，两者作用不同。为了消除某个排序节点而加入宽索引，可能把读取收益转化为长期写入放大。

改动应拆成查询改写、统计刷新、索引变更三个阶段。每阶段使用相同参数集比较结果、路径、实际行数与循环，另行观察写入代价。索引提示可以验证候选路径，不宜永久掩盖统计问题；回归时保留旧查询，并先去除提示或恢复原索引可见性。

## 执行预算与回滚边界

执行分析的预算应与原查询同等对待。优先在隔离样本或测试实例执行，只读事务也不能消除读取负载和函数副作用。增加限制条件或小行数上限会改变计划，所得结论只覆盖改写后的语句，不能直接推断完整查询的成本。

本篇只分析只读查询，不依赖写语句的执行分析行为。中断操作需要可用的会话与权限，取消失败或客户端断开不应被当成服务器已经停止工作。排查前记录连接标识和时间预算，避免在故障实例上启动第二份同样昂贵的读取。

恢复统计、删除新增索引与回退 SQL 的成本不同，撤销顺序应提前确定。执行时间受并发和缓存影响，验收应更重视结果一致、行数放大是否收敛与访问结构是否合理。最终保留完整计划和造数规则，让后续复核能追到具体节点，而非只有一组毫秒数字。

## 参考文档

- [MySQL 8.0 Reference Manual — EXPLAIN Statement](https://docs.oracle.com/cd/E17952_01/mysql-8.0-en/explain.html)
- [MySQL 8.0 Reference Manual — EXPLAIN Output Format](https://docs.oracle.com/cd/E17952_01/mysql-8.0-en/explain-output.html)
- [MySQL 8.0 Reference Manual — ANALYZE TABLE Statement](https://docs.oracle.com/cd/E17952_01/mysql-8.0-en/analyze-table.html)
- [MySQL 8.0 Reference Manual — Configuring Persistent Optimizer Statistics Parameters](https://docs.oracle.com/cd/E17952_01/mysql-8.0-en/innodb-persistent-stats.html)
- [Percona Blog — Using Explain Analyze in MySQL 8](https://www.percona.com/blog/using-explain-analyze-in-mysql-8/)
