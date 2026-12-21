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

把 MySQL 5.7 时代的报表 SQL 迁到 8.0，最常见的改写点集中在三处：部门树靠存储过程逐层拼临时表，日累计和环比靠会话变量，查询排序依赖反向扫描临时迎合索引。8.0 的递归 CTE、窗口函数和真正的降序索引能把这几类写法收短，不过写法短了，求值顺序和资源开销并没有跟着变。几个能直接跑的例子先过一遍，再谈迁移时的边界。

<!-- more -->

## CTE 与递归查询

CTE（Common Table Expression，公用表表达式）用 `WITH 名称 AS (...)` 给子查询起名，作用域只覆盖紧随其后的那条语句。同一个 `WITH` 里可以连续定义多个 CTE，后面的能引用前面的。它既不保证建临时表，也不保证建索引，优化器会结合引用次数和谓词决定合并还是物化，写的时候别默认“先算完一份，后面直接复用”，关键查询仍要看 `EXPLAIN`。

递归 CTE 分成锚点查询和递归部分，中间用 `UNION ALL` 连接。锚点决定初始行集，递归部分引用 CTE 自身不断展开，直到不再产生新行。MySQL 对递归部分有几条硬限制：不能有聚合函数、窗口函数、`GROUP BY`、`ORDER BY`、`DISTINCT`；CTE 只能引用一次，并且只能出现在 `FROM` 里，不能放进子查询，也不能放在 `LEFT JOIN` 的右侧。`UNION DISTINCT` 在语法上可用，但递归里通常没必要去重，防环还是得靠路径或深度。MySQL 8.0.19 起递归部分允许写 `LIMIT`，失控时临时加个上限能帮助快速定位问题。

```sql
SET SESSION cte_max_recursion_depth = 2000;

WITH RECURSIVE dept_tree AS (
    SELECT id, parent_id, name, 0 AS depth,
           CAST(id AS CHAR(512)) AS id_path,
           CAST(name AS CHAR(512)) AS name_path
    FROM department
    WHERE id = 100
    UNION ALL
    SELECT d.id, d.parent_id, d.name, dt.depth + 1,
           CONCAT(dt.id_path, ',', d.id),
           CONCAT(dt.name_path, ' / ', d.name)
    FROM department d
    JOIN dept_tree dt ON d.parent_id = dt.id
    WHERE dt.depth < 20
      AND FIND_IN_SET(d.id, dt.id_path) = 0
)
SELECT id, name, depth, name_path
FROM dept_tree
ORDER BY name_path;
```

示例里设了两个约束：`depth < 20` 限制业务上合理的层级，`id_path` 配 `FIND_IN_SET` 防止脏数据成环后无限展开。`cte_max_recursion_depth` 默认是 1000，超出会报 3636 号错误，而且它限制的是递归层数，不是最终结果行数。用递归 CTE 生成 2021 到 2023 年的日期序列时正好有 1095 行，默认上限就会触发报错；要么在当前会话调大变量，要么在 `WHERE` 里写清终止日期：

```sql
WITH RECURSIVE dates (d) AS (
    SELECT DATE '2021-01-01'
    UNION ALL
    SELECT d + INTERVAL 1 DAY FROM dates WHERE d < DATE '2023-12-31'
)
SELECT COUNT(*) FROM dates;
```

另外，`UNION` 与 `UNION ALL` 的差别在环上会被放大：就算换了去重，只要每层把 `depth`、`path` 这类递增列选出来，同一行在不同层长得不一样，去重也拦不住。路径判断或深度上限才是有效的终止条件。

## 窗口函数：排名、累计与环比

窗口函数在不减少行数的前提下，对当前行相关的窗口做计算。它和 `GROUP BY` 的分工是：前者保留每一行并附加聚合结果，后者把多行压成一行。执行顺序上，窗口函数在 `WHERE`、`GROUP BY`、`HAVING` 之后，在 `ORDER BY`、`LIMIT` 之前求值，所以不能直接在 `WHERE` 里写 `ROW_NUMBER() OVER (...) = 1`，要把查询包进 CTE 或派生表再过滤。

```sql
WITH daily AS (
    SELECT shop_id,
           DATE(created_at) AS stat_date,
           COUNT(*) AS order_cnt,
           SUM(amount) AS gmv
    FROM orders
    WHERE created_at >= '2021-07-01'
      AND created_at < '2021-08-01'
    GROUP BY shop_id, DATE(created_at)
)
SELECT shop_id,
       stat_date,
       gmv,
       SUM(gmv) OVER (
           PARTITION BY shop_id
           ORDER BY stat_date
           ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
       ) AS mtd_gmv,
       LAG(gmv, 1, 0) OVER (
           PARTITION BY shop_id
           ORDER BY stat_date
       ) AS prev_gmv,
       RANK() OVER (
           PARTITION BY stat_date
           ORDER BY gmv DESC
       ) AS gmv_rank
FROM daily
ORDER BY shop_id, stat_date;
```

几个容易含糊的细节。窗口帧方面，`OVER (ORDER BY stat_date)` 不显式写帧时，默认是 `RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW`，排序键相同的行算同一组 peer，会一起进入累计；如果明细里同一天有多行，累计值会在这一天内重复加上整组数据。上面的 `daily` 已经按天聚合，所以按行累计没有问题；对明细做累计时就要显式用 `ROWS`。`LAG` 取的是上一行而不是“昨天”，日期有缺口时拿到的可能是上周的值，严格做环比需要补全日期维度，再把 `daily` 左连接上去。排名函数里，`RANK` 并列后跳号（1、1、3），`DENSE_RANK` 不跳号（1、1、2），`ROW_NUMBER` 必须搭配唯一的次级排序键，否则并列行的顺序不稳定；另外 `LAG(gmv, 1, 0)` 的第三个参数只是缺省值，不代表按自然日取前一天。

5.7 里这些需求通常靠用户变量 `@sum := @sum + gmv` 或自连接实现。用户变量写法依赖读取顺序，优化器一旦改执行计划结果就可能错，MySQL 8.0 也不推荐在查询表达式里给用户变量赋值；自连接算累计的复杂度是平方级，数据量一大就吃不住。迁移时把这部分改写成窗口函数，风险和收益都比较直接。

## 降序索引的方向匹配

5.7 里 `INDEX idx (created_at DESC)` 中的 `DESC` 只是解析时被接受，实际仍按升序存储；8.0 才按指定方向存键值。单列降序索引的用处没有想象中大：InnoDB 本来就能反向扫描升序索引来满足 `ORDER BY created_at DESC`，只是反向扫描存在额外开销；降序索引的用处集中在混合方向的联合索引，让一个索引同时匹配 `ORDER BY col1 ASC, col2 DESC`。

```sql
ALTER TABLE orders
    ADD INDEX idx_shop_time (shop_id ASC, created_at DESC, id ASC);

EXPLAIN FORMAT=TREE
SELECT id, order_no, created_at
FROM orders
WHERE shop_id = 42
ORDER BY created_at DESC, id ASC
LIMIT 20;
```

`WHERE shop_id = 42` 等值命中第一列之后，后面的 `created_at DESC, id ASC` 与索引顺序一致，可以顺序读前 20 行就停，避开 filesort。把排序改成 `ORDER BY created_at ASC, id ASC` 时，反向扫描会把 `id` 一起倒序，得到的是 `created_at ASC, id DESC`，方向组合仍然不匹配，优化器可能还是选择排序。`EXPLAIN FORMAT=TREE` 从 8.0.16 开始提供，索引被反向扫描时会带 `(reverse)` 标记；8.0.18 起可以用 `EXPLAIN ANALYZE` 对比实际扫描行数和耗时，比只看索引定义靠谱。还有两个容易忽略的限制：含降序列的二级索引不支持 InnoDB 的 change buffer，写入密集的表要评估写放大；这类索引也不用于无 `GROUP BY` 的 `MIN()`/`MAX()` 优化。

## 隐藏索引与上线切换

8.0 支持把索引设为不可见：优化器默认忽略它，但索引本身仍然随写入维护。用途是给“删索引”加一道灰度：先把可疑索引隐藏，观察几天慢查询和执行计划，确认没有回归再执行 `DROP INDEX`。要留意，隐藏不等于禁用约束，唯一索引即使不可见也照样阻止重复值；主键和没有显式主键时的隐式主键不能被隐藏；带索引提示指向隐藏索引的查询会直接报错，不要默认 `FORCE INDEX` 还能强行用到。

```sql
ALTER TABLE orders ALTER INDEX idx_created_at INVISIBLE;
SELECT INDEX_NAME, IS_VISIBLE
FROM information_schema.statistics
WHERE TABLE_SCHEMA = 'demo' AND TABLE_NAME = 'orders';

-- 只在当前会话让优化器重新考虑隐藏索引
SET SESSION optimizer_switch = 'use_invisible_indexes=on';
-- 或者只对单条语句生效
EXPLAIN SELECT /*+ SET_VAR(optimizer_switch = 'use_invisible_indexes=on') */ *
FROM orders WHERE created_at >= '2021-08-01';
```

隐藏索引依然占磁盘空间和写入成本，不能当长期优化手段。上线流程里，新增二级索引尽量用 `ALGORITHM=INPLACE, LOCK=NONE` 在低峰执行，删除前先隐藏至少覆盖一个完整业务周期，并同时观察慢查询日志和执行计划变化；如果隐藏期间出现新的全表扫描或排序，立即设回 `VISIBLE`，这一步基本是元数据操作，成本远低于删掉再重建。判断一个索引能不能删，靠的是隐藏后的真实负载表现；索引列长得像不像有用，说明不了什么。

## 参考文档

- [MySQL 8.0 Reference Manual — WITH (Common Table Expressions)](https://dev.mysql.com/doc/refman/8.0/en/with.html)
- [MySQL 8.0 Reference Manual — Window Function Concepts and Syntax](https://dev.mysql.com/doc/refman/8.0/en/window-functions-usage.html)
- [MySQL 8.0 Reference Manual — Descending Indexes](https://dev.mysql.com/doc/refman/8.0/en/descending-indexes.html)
- [MySQL 8.0 Reference Manual — Invisible Indexes](https://dev.mysql.com/doc/refman/8.0/en/invisible-indexes.html)
- [Percona Blog — MySQL 8.0 Window Functions: A Quick Taste](https://www.percona.com/blog/mysql-8-0-window-functions-a-quick-taste/)
