---
title: "Spark SQL 与 DataFrame：从 SQL 到执行计划"
date: 2021-02-07 14:55:00
description: "一条 SQL 只是把日期函数套在了时间列上，耗时就从秒级变成分钟级。借 explain 输出拆解 Catalyst 的分析、优化、物理计划与代码生成，并总结谓词下推、UDF 和小文件等常见问题。"
categories:
  - 大数据
tags:
  - Spark
  - Spark SQL
cover: /img/covers/spark-sql-dataframe-plan.svg
---

把报表里的一条 SQL 搬上 Spark 3.0 时，遇到一个奇怪的现象：不加条件时查询两秒出结果，加了一个 `WHERE to_date(create_time) = '2021-02-06'` 反而扫了整月的分区，跑了快两分钟。执行计划里 `PartitionFilters` 是空的，分区裁剪根本没生效。从那以后我养成了习惯：SQL 变慢先看 `explain`，再谈参数。

<!-- more -->

## DataFrame 与 SQL 最终汇合到同一套计划

DataFrame API 和 `spark.sql("...")` 不是两套引擎。DataFrame 的每次转换都在构造一棵未解析的逻辑计划（Unresolved LogicalPlan）树；SQL 字符串经过解析器后得到的也是同一类树，里面的列和表在分析阶段才去 Catalog 里解析成具体类型。之后两者走完全相同的优化器和执行器。

```scala
val orders = spark.read.parquet("hdfs:///warehouse/orders/dt=2021-02-06")
val result = orders
  .filter($"status" === "PAID" && $"amount" > 100)
  .groupBy($"shop_id")
  .agg(sum($"amount").as("gmv"), count("*").as("cnt"))
  .orderBy($"gmv".desc)

result.explain("formatted")   // Spark 3.0 起支持 formatted 模式
```

等价的 SQL 写法是：

```sql
EXPLAIN FORMATTED
SELECT shop_id, SUM(amount) AS gmv, COUNT(*) AS cnt
FROM orders
WHERE dt = '2021-02-06' AND status = 'PAID' AND amount > 100
GROUP BY shop_id
ORDER BY gmv DESC;
```

除了 `formatted` 这种格式化输出，`explain(true)` 会把 parsed、analyzed、optimized、physical 四个阶段的计划都打印出来，对比 optimized 前后发生了什么规则改写，是排查问题最快的方式。

## Catalyst 优化流程

Catalyst 基于树形结构做规则变换，大致分四步：

1. **解析与分析（Analysis）**：解析 SQL 或 DataFrame 计划，访问 Catalog 补全表、列的数据类型，处理别名和隐式类型转换。未解析的 `UnresolvedAttribute` 在这一步变成带类型的表达式。
2. **逻辑优化（Logical Optimization）**：一批基于规则的优化器，例如谓词下推（把 Filter 推到数据源附近）、列裁剪（只保留用到的列）、常量折叠、布尔表达式化简、Limit 下推、嵌套字段裁剪。如果表上有统计信息，还可以走基于代价的优化（CBO）调整 join 顺序。
3. **物理计划（Physical Planning）**：同一逻辑计划可能有多种物理实现，例如 join 可以是 BroadcastHashJoin、SortMergeJoin 或 BroadcastNestedLoopJoin，聚合可以是 HashAggregate 或 SortAggregate。策略模式和 CBO 根据代价与规则挑选，得到可执行的物理计划。
4. **代码生成（Whole-Stage Codegen）**：Tungsten 引擎把一段连续的算子编译成一个 Java 方法，减少虚函数调用、中间对象分配和序列化开销。计划中出现 `*(n)` 前缀就表示这一段由代码生成执行。

## 读懂 explain 里的关键节点

`formatted` 输出里最值得关注的是 `Scan`、`Filter`、`Exchange`、`Join` 和 `Aggregate` 几类节点：

- `FileScan parquet ... PartitionFilters: [dt=...] PushedFilters: [IsNotNull(status), ...]`：`PartitionFilters` 表示分区裁剪，`PushedFilters` 是下推到 Parquet 层的过滤条件。下推不等于一定过滤，Parquet 依赖每个 row group 的 min/max 统计决定是否跳过，字符串列的效果通常不如数值列。
- `Exchange hashpartitioning(shop_id, 200)`：一次 Shuffle，括号里的数字是分区数，默认 200。数据量大时 200 可能太小，每个 task 处理过多数据；分区太多则调度开销大。
- `HashAggregate(keys=[shop_id], functions=[sum(amount), count(1)], ...)`：聚合算子。如果括号后带 `partial_` 前缀，说明是 map 端的局部聚合，后面还有一次 `final` 聚合。
- `BroadcastHashJoin` 对比 `SortMergeJoin`：小表被广播到每个 executor，避免 Shuffle；大表 join 大表走 SortMergeJoin，两侧都需要按 key 重分区和排序。
- `*(1)`：代码生成的分阶段编号，可以和 Spark UI 的 SQL 页面里的 WholeStageCodegen 节点对应。

## 常见陷阱与调优思路

**UDF 是优化器的黑盒。** Scala 或 Java 写的 UDF 对 Catalyst 来说只是“一个函数”，它无法把过滤条件下推到 UDF 内部，也会中断 whole-stage codegen。能用内置函数表达的逻辑不要写 UDF；确实需要时，Spark 3.0 的向量化 pandas UDF 吞吐更高，但依然不参与谓词优化。

**函数包裹列会让下推和裁剪失效。** `to_date(create_time) = '2021-02-06'`、`substr(dt, 1, 7) = '2021-02'` 这类写法都可能让分区裁剪失效，应改成对列的范围比较，例如 `create_time >= '2021-02-06 00:00:00' AND create_time < '2021-02-07 00:00:00'`。同样，`SELECT *` 会让列裁剪无从发挥，列式存储的优势要求只读取需要的列。

**缺少统计信息时 CBO 形同虚设。** 未执行 `ANALYZE TABLE orders COMPUTE STATISTICS FOR COLUMNS ...` 前，优化器只能按默认大小估算表，join 顺序和广播选择可能很不靠谱。大表周期性收集统计信息，尤其是参与 join 的列。

**广播阈值要结合内存看。** `spark.sql.autoBroadcastJoinThreshold` 默认 10MB，小表广播能省掉一次 Shuffle，但广播表会常驻 executor 和 driver 内存，接近阈值的大表广播可能导致内存压力。Spark 3.0 引入的自适应执行（AQE，`spark.sql.adaptive.enabled`，当时默认关闭）会根据运行时统计合并小分区并在运行时把 SortMergeJoin 转为 BroadcastHashJoin，值得在测试环境打开对比。

最后一点经验：不要凭感觉猜瓶颈，先拿 `explain` 和 Spark UI 的 SQL 执行图对齐，确认是扫描数据太多、Shuffle 数据量太大、倾斜还是代码生成没生效，再动参数。理解计划的结构，比背下来一堆配置项有用得多。
