---
title: "MySQL 索引入门：为什么查询突然变慢了"
date: 2017-10-17 22:13:00
description: "从 InnoDB 的 B+ 树聚簇索引讲起，用 EXPLAIN 分析查询变慢的原因，覆盖回表、最左前缀、隐式类型转换和覆盖索引等常见问题，给出一套可执行的索引检查与优化思路。"
categories:
  - 数据与存储
tags:
  - MySQL
  - 索引
cover: /img/covers/mysql-index-basics.svg
---

状态过滤和时间排序都写在一条列表查询里，字段也建了索引，数据增加后仍可能变慢。索引是否存在只能回答结构问题，访问范围、回表次数和排序方式才决定读取成本。用 MySQL 五点七的小样本把这些路径拆开，可以避免把所有慢查询都归为“索引失效”。

<!-- more -->

## 页、主键与回表成本

InnoDB 默认以十六千字节的页组织数据。非叶子页保存键和子页指针，叶子页有序排列，范围查询定位起点后沿叶子页读取。树高受键宽、页填充和数据量影响，不能仅按行数给出固定层数。缓存命中时访问页不一定产生磁盘读取，逻辑访问量与物理读应分开看。

聚簇索引的叶子页保存整行，二级索引保存索引列与主键。二级索引找到主键后，再访问聚簇索引取得缺失列，称为回表。覆盖查询直接从二级索引返回结果，可以减少这条路径，但较宽的覆盖索引会占用更多页，也增加每次写入维护的成本。

### 主键会进入每个二级索引

主键越长，二级索引叶子记录越宽，缓存里能放下的记录越少。自增整型主键有利于连续插入，业务编号可以单独设唯一索引。随机编号并非必然不可用，需要评估插入位置和页分裂。没有显式主键时，会优先选择合适的非空唯一索引；两者都没有才使用隐藏行编号。

读多写少的列表可以考虑覆盖，频繁修改的大文本不宜塞入索引。一次查询只取几个字段，比为所有字段补索引更直接。增加索引前还应检查现有前缀是否已经满足查询，避免重复结构长期消耗写入和备份空间。

## 联合索引的定位与排序

联合索引按列顺序比较。对状态做等值过滤后，状态与时间索引中的剩余记录按时间有序，可以反向扫描满足降序查询。仅按时间过滤时，缺少前导状态条件，五点七不能通过跳过状态直接形成同样的连续查找区间；仍可能全索引扫描，不能笼统说完全不读索引。

范围条件通常限制后续列继续缩小查找区间，后续索引列仍可能用于索引条件下推或覆盖读取。定位、过滤、排序是不同能力，看到索引名并不代表三者都已满足。排序方向与多个列组合不匹配时，还要执行额外排序，小结果也可能适合直接排序。

| EXPLAIN 信息 | 能确认的路径 | 不能据此确认的结论 |
| --- | --- | --- |
| `ref` / `range` | 等值或范围访问 | 实际只扫描估算行数 |
| `Using index` | 所需列由索引覆盖 | 查询必然很快 |
| `Using index condition` | 引擎检查索引条件 | 已经完全避免回表 |
| `Using filesort` | 额外排序 | 一定发生磁盘排序 |
| `ALL` / `index` | 全表或全索引扫描 | 优化器必然选错 |

索引长度可以帮助推断参与定位的前缀，却不能证明所有过滤条件都被用于查找。可空列、字符编码和变长字段会改变长度，判断前缀时应对照完整定义。额外条件即使没有缩小查找范围，仍可能在索引或回表之后执行，不能遗漏结果正确性的检查。

编号字符串中的前导零和非数字字符，使数字比较还可能改变业务语义。多个不同字符串转成同一数字时，错误写法可能返回多行，而非仅仅变慢。修正参数类型后应同时比较命中编号集合，避免把计划改善当成唯一验收条件。

在索引列外套日期函数，通常无法利用普通时间索引定位，半开区间更清楚。字符串列与数字常量比较会发生转换，多个不同字符串可能转成同一数字。比较常量应与字段类型一致，联合查询还要检查字符集与排序规则，不能靠碰巧返回相同结果判断安全。

## 千行样本验证访问路径

实验仅在空白的本地 MySQL 五点七实例执行。新建专用库，若同名库已存在应停止，不覆盖已有数据。三位数字交叉生成一千行，其中五十行状态为一。所有时间固定在文章日期之前，手机号是合成字符串；末尾删除的只有这次创建的测试库。

```sql
CREATE DATABASE lab_index_2017;
USE lab_index_2017;
CREATE TABLE digits (n INT PRIMARY KEY);
INSERT INTO digits VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9);
CREATE TABLE t_order (
  id BIGINT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  status TINYINT NOT NULL,
  created_at DATETIME NOT NULL,
  phone VARCHAR(11) NOT NULL,
  remark VARCHAR(255) NOT NULL,
  KEY idx_status_created (status, created_at),
  KEY idx_created (created_at),
  KEY idx_phone (phone)
) ENGINE=InnoDB;
INSERT INTO t_order
SELECT n + 1, MOD(n, 10), IF(MOD(n, 20) = 0, 1, 0),
       DATE_ADD('2017-10-01 00:00:00', INTERVAL n MINUTE),
       CONCAT('130', LPAD(n, 8, '0')), REPEAT('x', 40)
FROM (
  SELECT a.n + 10*b.n + 100*c.n AS n
  FROM digits a CROSS JOIN digits b CROSS JOIN digits c
) s;
ANALYZE TABLE t_order;
SELECT COUNT(*) AS total, SUM(status = 1) AS selected FROM t_order;
EXPLAIN SELECT id, status, created_at FROM t_order
WHERE status = 1 ORDER BY created_at DESC LIMIT 3;
SELECT id, status, created_at FROM t_order
WHERE status = 1 ORDER BY created_at DESC LIMIT 3;
EXPLAIN SELECT remark FROM t_order WHERE phone = 13000000001;
EXPLAIN SELECT remark FROM t_order WHERE phone = '13000000001';
SELECT id FROM t_order WHERE phone = '13000000001';
DROP DATABASE lab_index_2017;
```

本地测试环境预期输出中的确定性查询结果为：

```text
total  selected
1000   50
id   status  created_at
981  1       2017-10-01 16:20:00
961  1       2017-10-01 16:00:00
941  1       2017-10-01 15:40:00
id
2
```

本次五点七服务执行未完成，预期计数与前三条排序结果按合成数据独立核对，访问计划保持未验证。实际复现时应检查状态查询是否使用联合索引且没有额外排序，以及数字比较是否退化为扫描。估算行数与访问方式受统计信息影响，完整计划及线上耗时仍未验证。

## 从慢查询回到数据分布

排查要保留原始参数、返回行数与慢日志中的扫描行数。相同 SQL 模板的不同状态值可能具有完全不同的选择性，不能只挑最稀少的值验证。传统执行计划中的行数是估算值，更新统计信息后仍需观察实际请求，五点七没有本篇可用的执行分析计时输出。

索引条件下推减少无效回表，覆盖索引避免取整行，两者不能混用概念。一个状态命中大半张表时，回表读取可能比顺序扫描更贵；为了让计划出现索引名而强制索引，可能把合理的全表扫描改成大量随机访问。索引提示只用于验证假设，保留去除提示的退路。

### 统计与结构变更分别验收

刷新统计信息会影响计划选择，新增索引会增加存储和写入维护，两类改动应分开进行。比较同一组参数的访问路径、排序和写入延迟，才能定位回归来源。小表快速建索引不能证明大表变更无风险，元数据锁等待与剩余磁盘空间也属于上线条件。

线上变更不应复制实验中的删除库语句。新增索引前保存原定义，查询改写前保留旧语句与参数口径。出现写入放大或计划回归时，优先恢复查询，再评估是否删除新增索引；删除原索引后的重建成本更高，不宜同时更换多个结构。

## 深分页与一致性边界

偏移分页需要读取并丢弃前面的记录，索引能避免排序，却不能让偏移成本消失。延迟关联先从覆盖索引取得页内主键，再取详情，可减少回表次数，但仍要扫描到偏移位置。连续浏览可以使用时间与主键的组合游标，跳到任意页则要接受额外代价。

时间可能重复，排序必须补充唯一主键；游标条件与排序方向要完全对应。分页期间发生插入、删除和时间修改时，即使排序唯一，也可能出现跨页遗漏或重复。需要稳定导出的任务应固定事务快照或业务截止条件，列表体验与一致性导出不能共用含糊的口径。

索引优化的验收应同时覆盖查询结果、扫描范围和写入代价。结果数量减少可能来自条件错误，查询变快也可能来自缓存变热。将样本造数规则、执行计划和回滚路径一起保留，才能区分结构改善与偶然现象，并给后续数据增长留下重新评估的依据。

## 参考文档

- [MySQL 5.7.19 — 索引访问与查询优化实现](https://github.com/mysql/mysql-server/blob/mysql-5.7.19/sql/sql_optimizer.cc)
- [MySQL 5.7.19 — EXPLAIN 输出实现](https://github.com/mysql/mysql-server/blob/mysql-5.7.19/sql/opt_explain.cc)
- [MySQL 5.7.19 — InnoDB 行读取与索引条件检查](https://github.com/mysql/mysql-server/blob/mysql-5.7.19/storage/innobase/row/row0sel.cc)
- [Use The Index, Luke — The right column order in multi-column indexes](https://use-the-index-luke.com/sql/where-clause/the-equals-operator/concatenated-keys)
- [Use The Index, Luke — Anatomy of an SQL Index](https://use-the-index-luke.com/sql/anatomy)
