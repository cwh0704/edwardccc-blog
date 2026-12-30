---
title: "MySQL 8.0 新特性：CTE、窗口函数与降序索引"
date: 2021-08-09 23:15:00
description: "从部门树、日订单环比到混合排序，演示 MySQL 8.0 的递归 CTE、窗口函数、降序索引与隐藏索引，并整理 5.7 迁移和上线切换中的边界问题。"
categories:
  - 数据与存储
tags:
  - MySQL
  - SQL
cover: /img/covers/mysql8-cte-window-function.svg
---

部门树、逐日累计和混合方向排序，可以在 MySQL 八点零中用更直接的 SQL 表达。语句变短后，递归终止、窗口范围和索引方向仍需要单独验证。用一套带环部门和缺日期订单的合成数据，把语义边界与结构切换放在同一个可清理实验里。

<!-- more -->

## 递归查询的终止条件

公用表表达式只在紧随其后的语句中有效。普通表达式可能合并到外层查询，也可能物化；命名并不保证提前计算或只计算一次。递归表达式则由锚点产生初始行，再逐轮展开，直到没有新行。结果规模取决于每层分支数量，层数有限也可能产生很多记录。

递归部分限制聚合、窗口和排序等操作，树的展示排序应放在外层。默认递归深度为一千，限制的是迭代层数，不是返回行数。把上限调大只能推迟错误，不能替代业务深度限制和环检测。生成日期序列时也应给出明确终止日期，避免意外扩展。

### 路径列的宽度由锚点决定

递归中不断拼接路径，锚点的字符串宽度必须容纳最长结果，否则严格模式会报截断错误。路径记录已访问编号，可以阻止同一分支再次进入同一节点。简单改用去重联合并不能解决所有环：如果结果还带递增深度或不同路径，每轮记录仍然不同。

路径检查不会修复部门关系，也不会识别所有业务非法结构。多父节点的关系可能产生重复路径，孤立节点可能从选定根本无法访问。应分别验证根的存在性、节点覆盖与父子约束，再决定结果是否可以用于权限计算，不能把“查询结束”当成树结构正确。

## 窗口范围与日期缺口

窗口计算保留输入行，分组聚合将多行压成一行。窗口在过滤和分组之后求值，因此排名结果需要包一层再过滤。日累计应先按店铺与日期汇总，避免明细数量改变窗口行数。排序键相同的记录属于同伴组，默认范围窗口会把同伴一起纳入累计。

逐行累计可显式使用行窗口，并用唯一编号稳定同值排序。范围窗口用于按值定义的累计，不能因为输出看似重复就认为错误。上一行函数只读取排序后的上一行，日期缺失时得到前一个有数据的日期；要求自然日环比，需要补齐日期后再连接每日汇总。

| 表达需求 | 明确写法 | 验证边界 |
| --- | --- | --- |
| 每行累计 | `ROWS` 加唯一排序键 | 同时间记录顺序 |
| 同值共同累计 | `RANGE` | 同伴组一起进入 |
| 上一条记录 | `LAG` | 不保证是昨天 |
| 并列排名 | `RANK` / `DENSE_RANK` | 是否跳号 |
| 每组唯一首行 | `ROW_NUMBER` | 次级排序必须稳定 |

从用户变量累计迁移时，要先固定旧结果的业务定义。变量求值依赖读取顺序，不能拿某次偶然正确的输出当规范。还应区分无记录与金额为零，环比的前值为零时应明确返回空值或特殊状态，避免除零和补零掩盖数据缺失。

### 补日期与并列结果要分别验收

补齐日期后，缺少订单与金额为零应有不同含义。没有记录可以保留缺失标志，再决定累计是否补零；上一日没有数据时，环比应明确返回空值还是视作零。将所有缺失直接填零，会掩盖数据延迟和导入失败，报表数值虽能计算，解释却可能错误。

排名的并列处理也属于业务规则。竞赛排名会跳过被并列占用的名次，稠密排名不会，唯一行号则必须确定先后顺序。按店铺编号打破并列可以稳定输出，却不等于业务认为该店铺更优，展示规则与计算口径应分别记录，避免迁移后无声改变排名。

递归结果用于后续连接时，还要检查是否一节点多路径。路径合法不代表节点唯一，重复节点可能把金额或权限展开多次。业务只需要节点集合时，可以在外层明确去重；需要完整路径时，应保留路径并让后续连接按路径解释，不能通过随意去重掩盖关系模型的问题。

## 一套数据验证递归和窗口

实验使用空白本地 MySQL 八点零点二十三实例。专用库只包含四个部门和五笔订单，其中部门关系故意成环，店铺四十二故意缺少七月二日。新建库失败时应停止，末尾清理仅针对本实验对象，不向已有业务库执行任何变更。

```sql
CREATE DATABASE lab_mysql8_2021;
USE lab_mysql8_2021;
CREATE TABLE department (
  id INT PRIMARY KEY, parent_id INT, name VARCHAR(20) NOT NULL
);
INSERT INTO department VALUES
  (1,3,'root'),(2,1,'platform'),(3,2,'storage'),(4,1,'data');
SET SESSION cte_max_recursion_depth = 30;
WITH RECURSIVE dept_tree AS (
  SELECT id, parent_id, 0 AS depth, CAST(id AS CHAR(512)) AS id_path
  FROM department WHERE id = 1
  UNION ALL
  SELECT d.id, d.parent_id, t.depth + 1, CONCAT(t.id_path, ',', d.id)
  FROM department d JOIN dept_tree t ON d.parent_id = t.id
  WHERE t.depth < 10 AND FIND_IN_SET(d.id, t.id_path) = 0
)
SELECT id, depth, id_path FROM dept_tree ORDER BY id;
CREATE TABLE orders (
  id BIGINT PRIMARY KEY,
  shop_id INT NOT NULL,
  created_at DATETIME NOT NULL,
  amount DECIMAL(10,2) NOT NULL,
  KEY idx_created_at (created_at),
  KEY idx_shop_time (shop_id ASC, created_at DESC, id ASC)
) ENGINE=InnoDB;
INSERT INTO orders VALUES
  (1,42,'2021-07-01 10:00:00',10),(2,42,'2021-07-01 10:00:00',20),
  (3,42,'2021-07-03 11:00:00',30),(4,7,'2021-07-01 09:00:00',40),
  (5,7,'2021-07-02 09:00:00',50);
WITH daily AS (
  SELECT shop_id, DATE(created_at) AS dt, SUM(amount) AS gmv
  FROM orders
  WHERE created_at >= '2021-07-01' AND created_at < '2021-08-01'
  GROUP BY shop_id, DATE(created_at)
)
SELECT shop_id, dt, gmv,
       SUM(gmv) OVER (PARTITION BY shop_id ORDER BY dt
         ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cumulative,
       LAG(gmv, 1, 0) OVER (PARTITION BY shop_id ORDER BY dt) AS previous_row
FROM daily ORDER BY shop_id, dt;
SELECT id,
       SUM(amount) OVER (ORDER BY created_at, id
         ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS rows_sum,
       SUM(amount) OVER (ORDER BY created_at
         RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS range_sum
FROM orders WHERE shop_id = 42 ORDER BY created_at, id;
EXPLAIN SELECT id, created_at FROM orders FORCE INDEX (idx_shop_time)
WHERE shop_id = 42 ORDER BY created_at DESC, id ASC LIMIT 2;
ALTER TABLE orders ALTER INDEX idx_created_at INVISIBLE;
SELECT DISTINCT INDEX_NAME, IS_VISIBLE
FROM information_schema.statistics
WHERE TABLE_SCHEMA = 'lab_mysql8_2021' AND TABLE_NAME = 'orders'
ORDER BY INDEX_NAME;
ALTER TABLE orders ALTER INDEX idx_created_at VISIBLE;
DROP DATABASE lab_mysql8_2021;
```

本地测试环境实际输出的确定性结果摘录为：

```text
id  depth  id_path
1   0      1
2   1      1,2
3   2      1,2,3
4   1      1,4
shop_id  dt          gmv    cumulative  previous_row
7        2021-07-01  40.00  40.00       0.00
7        2021-07-02  50.00  90.00       40.00
42       2021-07-01  30.00  30.00       0.00
42       2021-07-03  30.00  60.00       30.00
id  rows_sum  range_sum
1   10.00     30.00
2   30.00     30.00
3   60.00     60.00
idx_created_at  NO
```

带环关系没有重复进入根节点，同时间的两笔金额展示了行窗口和范围窗口的差异。隐藏索引的输出只摘取目标索引。计划验证使用提示固定访问路径，不代表五行表的自然选择；实验没有测试大树展开、窗口溢写或大表索引构建。

## 降序索引与混合方向

五点七接受索引定义中的降序关键字，但不按降序存键；八点零支持真实降序索引。单列升序索引可通过反向扫描满足降序查询，因此新增降序索引应有明确理由。混合方向的联合排序更有区分度，索引中时间降序、编号升序可以直接匹配对应的列表查询。

反向扫描会同时反转所有未被等值固定的排序列。时间升序、编号升序无法由时间降序、编号升序的索引整体反转获得。应把过滤列、排序列和方向一起核对，补上唯一编号消除同时间排序歧义。仅检查索引定义中出现降序，不能确认排序节点已经消失。

含降序列的二级索引还会改变写入维护特性，需要评估写入成本。窗口查询即使存在类似索引，也可能执行自己的排序和物化，不能把列表查询的计划结论套到报表上。小样本计划只确认方向匹配，长期收益要结合实际过滤量和访问频率。

## 隐藏索引与迁移回退

不可见索引仍然被写入维护，唯一约束也继续生效，默认只是让优化器忽略它。隐藏不会释放磁盘，不能作为减少写放大的长期手段。主键不能隐藏，指向不可见索引的提示也需要检查，避免灰度期间因查询提示直接失败。

### 删除之前保留恢复开关

将索引改为不可见后，应观察完整业务周期中的查询路径与错误，出现回归时恢复可见。删除后再恢复需要重新构建，成本与元数据切换不同。候选索引、旧 SQL 和参数集应分别保留，避免同时升级语法、修改结构和删除旧索引，导致无法定位回归来源。

递归和窗口不能直接回退到五点七执行，迁移应保留旧版实现或路由开关。验收除了正常结果，还应覆盖环、缺日期、并列、空值与金额精度。新语法解决表达问题，失败预算和数据定义仍由应用承担；只有这些口径明确，切换才有可操作的退路。

## 参考文档

- [MySQL 8.0 Reference Manual — WITH (Common Table Expressions)](https://docs.oracle.com/cd/E17952_01/mysql-8.0-en/with.html)
- [MySQL 8.0 Reference Manual — Window Function Concepts and Syntax](https://docs.oracle.com/cd/E17952_01/mysql-8.0-en/window-functions-usage.html)
- [MySQL 8.0 Reference Manual — Descending Indexes](https://docs.oracle.com/cd/E17952_01/mysql-8.0-en/descending-indexes.html)
- [MySQL 8.0 Reference Manual — Invisible Indexes](https://docs.oracle.com/cd/E17952_01/mysql-8.0-en/invisible-indexes.html)
- [Percona Blog — MySQL 8.0 Window Functions: A Quick Taste](https://www.percona.com/blog/mysql-8-0-window-functions-a-quick-taste/)
