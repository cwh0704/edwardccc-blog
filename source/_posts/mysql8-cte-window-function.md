---
title: "MySQL 8.0 新特性：CTE、窗口函数与降序索引"
date: 2021-08-09 23:15:00
description: "用部门树、日订单报表和混合排序查询演示 MySQL 8.0 的递归 CTE、窗口函数、降序索引与隐藏索引，对比 5.7 写法并总结常见边界问题。"
categories:
  - 数据与存储
tags:
  - MySQL
  - SQL
cover: /img/covers/mysql8-cte-window-function.svg
---

一个运营报表要从 MySQL 5.7 迁到 8.0：原来查部门树靠存储过程逐层往下拼临时表，算日累计和环比靠会话变量，SQL 又长又依赖执行顺序。升级后改用 `WITH RECURSIVE` 和窗口函数，语句短了一半，也终于能让优化器自己选择执行计划。不过第一版就踩了两个坑：用递归 CTE 生成三年的日期维度直接报错，把窗口函数写进 `WHERE` 也被 MySQL 拒绝。

8.0 的新语法确实能少写很多胶水代码，但它没有改变 SQL 的求值顺序，也有自己的资源上限。下面用几个真实可跑的例子把用法和边界串起来。

<!-- more -->

## CTE 与递归查询

CTE（Common Table Expression，公用表表达式）用 `WITH 名称 AS (...)` 给子查询起名，作用域只覆盖紧随其后的那一条语句，可以连续定义多个，后面的 CTE 能引用前面的。它不会自动建临时表或索引，优化器会根据引用次数和谓词条件决定合并还是物化，所以不要默认“写了 CTE 就一定会先算完再复用”，关键查询还是要看 `EXPLAIN`。

递归 CTE 由锚点查询和递归部分组成，用 `UNION ALL` 连接。锚点决定起点，递归部分引用 CTE 自身不断向下展开，直到不产生新行。递归部分不能使用聚合函数、窗口函数、`GROUP BY`、`ORDER BY`、`DISTINCT`，也不能把 CTE 放在 `LEFT JOIN` 右侧之类的位置，这些限制在写复杂报表时会遇到。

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

这里保留了两道保险：`depth < 20` 控制业务上合理的层级，`id_path` 配合 `FIND_IN_SET` 防止脏数据里出现环导致无限展开。MySQL 的 `cte_max_recursion_depth` 默认是 1000，超过会报 3636 号错误。我第一次用它生成 2021 到 2023 年的日期序列，1095 行正好超限，才发现这个参数限制的是迭代次数而不是结果集行数；要么在会话里调大，要么在 `WHERE` 里明确加上终止日期，让优化器和你都清楚边界在哪。

另一个常被忽略的点是 `UNION` 与 `UNION ALL` 的差别。递归部分每轮都要把新行和上一轮结果合并，`UNION` 会做全量去重，开销不小；但即便用了去重，如果你把 `depth`、`path` 这类每层都变化的列选出来，环上的行永远不会重复，去重也救不了，还是得靠路径判断或深度限制。顺序上，`ORDER BY` 只能放在最外层的 `SELECT`，递归部分内部的排序会被拒绝。

## 窗口函数：排名、累计与环比

窗口函数在不收缩行数的前提下，对“当前行相关的窗口”做计算。它和 `GROUP BY` 的分工很明确：`GROUP BY` 把多行压成一行，窗口函数保留每一行并附加聚合结果。执行顺序上，窗口函数在 `WHERE`、`GROUP BY`、`HAVING` 之后，在 `ORDER BY`、`LIMIT` 之前，所以不能直接在 `WHERE` 里写 `ROW_NUMBER() OVER (...) = 1`，得把查询包成 CTE 或派生表再过滤。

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

几个容易含糊的地方。第一是窗口帧：`OVER (ORDER BY stat_date)` 不写帧时，默认是 `RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW`，会把排序键值相同的行当成同一个 peer 一起算进去。如果明细数据里同一天有多条记录，累计值会在同一天内重复把整组加一遍；按行累计就要显式写 `ROWS BETWEEN ...`。第二是 `LAG` 取的是“上一行”而不是“昨天”，日期有缺口时拿到的可能是上周的数据，需要严格环比就得先补全日期维度，再把 `daily` 左连接上去。第三是排名函数：`RANK` 遇到并列会跳号（1、1、3），`DENSE_RANK` 不跳号（1、1、2），`ROW_NUMBER` 必须配合唯一的次级排序键，否则并列行的顺序不稳定。

在 5.7 里，累计和排名通常靠用户变量 `@sum := @sum + gmv` 或自连接实现。用户变量写法依赖读取顺序，优化器一旦改计划结果就可能错，8.0 也开始提示这种用法已废弃；自连接算累计是平方级复杂度，数据量一大就撑不住。迁移时把这类 SQL 改写成窗口函数，通常是最低风险、收益也最直接的一步。

## 真正的降序索引

5.7 里 `INDEX idx (created_at DESC)` 中的 `DESC` 只是语法兼容，实际仍按升序存储，优化器也当作普通升序索引；8.0 开始才真正支持按指定方向存储索引键。不过单列降序索引的价值没有想象中大：InnoDB 可以反向扫描升序索引来满足 `ORDER BY created_at DESC`，真正省掉排序的是混合方向的联合索引。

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

`WHERE shop_id = 42` 等值命中第一列后，后面的 `created_at DESC, id ASC` 与索引顺序完全一致，可以顺序读取前 20 行就停，避免 `Using filesort`。如果查询改成 `ORDER BY created_at ASC, id ASC`，虽然可以反向扫描整个索引，但方向组合不匹配，优化器仍可能选择排序。用 `EXPLAIN` 看 `Extra` 里的 `Using filesort`，条件允许的话再用 8.0.18 之后的 `EXPLAIN ANALYZE` 对比实际扫描行数和耗时，比只看索引定义可靠。

## 隐藏索引与上线切换

8.0 支持把索引设为不可见：优化器默认忽略它，但索引本身仍在维护，写入开销不变。它的用途是做“删索引前的灰度”：先把可疑索引隐藏，观察几天慢查询和执行计划，确认没有回归再真正 `DROP INDEX`，比直接删除再紧急回滚安全得多。

```sql
ALTER TABLE orders ALTER INDEX idx_created_at INVISIBLE;
SHOW INDEX FROM orders;
-- 需要对比统计信息时，只在当前会话让优化器重新使用隐藏索引
SET SESSION optimizer_switch = 'use_invisible_indexes=on';
```

要注意两点：隐藏索引依然占用磁盘和写入成本，不能当成长期优化手段；另外某些显式指定索引的写法与隐藏索引的组合行为要实测，别假设 `FORCE INDEX` 一定还能用。迁移期我们的原则是：新增索引走 `ALGORITHM=INPLACE, LOCK=NONE` 并在低峰执行，删除索引先隐藏至少一个完整业务周期。MySQL 8.0 的 CTE、窗口函数和降序索引解决的是“SQL 表达力”问题，而隐藏索引解决的是“变更安全”问题，前者让语句更清晰，后者让上线更可控，两边都值得在迁移计划里单独列一项。
