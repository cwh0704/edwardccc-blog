---
title: "Spark SQL 与 DataFrame：从 SQL 到执行计划"
date: 2021-02-07 14:55:00
description: "一条 SQL 把日期函数套在时间列上，耗时就从秒级变成分钟级。借 explain 拆解 Catalyst 流程与执行计划，并总结谓词下推、UDF 和广播等常见陷阱。"
categories:
  - 大数据
tags:
  - Spark
  - Spark SQL
cover: /img/covers/spark-sql-dataframe-plan.svg
---

一条查询本该只扫一天的分区，执行计划里 `PartitionFilters` 却是空的，结果把整月甚至整张表都读了一遍。常见原因是过滤条件写成了 `WHERE to_date(create_time) = '2021-02-06'`：列被函数包住，或者过滤的压根不是分区列，分区裁剪自然无从谈起。SQL 变慢先看 `explain`，确认扫描量、Shuffle 和连接方式，再谈参数，这个习惯能省掉大把盲调时间。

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

除了 `formatted` 这种把物理计划分成“计划树 + 节点详情”两部分的输出，Spark 3.0 的 `explain` 还支持 `extended`、`codegen`、`cost` 等模式；Scala 里 `explain(true)` 等价于 extended，会把 parsed、analyzed、optimized、physical 四个阶段的计划都打印出来，对比 optimized 前后发生了什么规则改写，是排查问题最快的方式。

## Catalyst 优化流程

Catalyst 基于树形结构做规则变换，大致分四步：

1. **解析与分析（Analysis）**：解析 SQL 或 DataFrame 计划，访问 Catalog 补全表、列的数据类型，处理别名和隐式类型转换。未解析的 `UnresolvedAttribute` 在这一步变成带类型的表达式。
2. **逻辑优化（Logical Optimization）**：一批基于规则的优化器，例如谓词下推（把 Filter 推到数据源附近）、列裁剪（只保留用到的列）、常量折叠、布尔表达式化简、嵌套字段裁剪。基于代价的优化（CBO）也挂在逻辑计划阶段，但它默认是关闭的，需要显式打开 `spark.sql.cbo.enabled`，并配合 `spark.sql.cbo.joinReorder.enabled` 和表/列的统计信息才能调整 join 顺序。
3. **物理计划（Physical Planning）**：同一逻辑计划可能有多种物理实现，例如 join 可以是 BroadcastHashJoin、SortMergeJoin 或 BroadcastNestedLoopJoin，聚合可以是 HashAggregate 或 SortAggregate。策略和代价模型根据数据量与配置挑选，得到可执行的物理计划。等值 join 在不能广播时默认倾向 SortMergeJoin（`spark.sql.join.preferSortMergeJoin` 默认 true）。
4. **代码生成（Whole-Stage Codegen）**：Tungsten 引擎把一段连续的算子编译成一个 Java 方法，减少虚函数调用、中间对象分配和序列化开销。计划中出现 `*(n)` 前缀就表示这一段由代码生成执行；不是所有算子都支持代码生成，没有 `*` 前缀的节点走普通执行路径，也可能成为性能瓶颈。

## 读懂 explain 里的关键节点

`formatted` 输出里主要看 `Scan`、`Filter`、`Exchange`、`Join` 和 `Aggregate` 几类节点：

- `FileScan parquet ... PartitionFilters: [dt=...] PushedFilters: [IsNotNull(status), ...]`：`PartitionFilters` 表示分区裁剪，`PushedFilters` 是下推到 Parquet 层的过滤条件。下推不等于一定过滤，Parquet 依赖每个 row group 的 min/max 统计决定是否跳过；数值列、排序过的列效果较好，字符串列的统计值在写入时会被截断，前缀相近的字符串过滤效果会打折扣。嵌套列、无统计信息的文件也可能无法跳过。
- `Exchange hashpartitioning(shop_id, 200)`：一次 Shuffle，括号里的数字是分区数，默认由 `spark.sql.shuffle.partitions` 决定（默认 200）。数据量大时 200 可能太小，每个 task 处理过多数据；分区太多则调度开销大。开启 AQE 后，计划里会多出合并小分区的 shuffle reader 节点。
- `HashAggregate(keys=[shop_id], functions=[partial_sum(amount), partial_count(1)], ...)`：聚合算子。`functions` 里带 `partial_` 前缀的节点是 map 端的局部聚合，它上面还会有一个不带 `partial_` 的最终聚合节点，两者之间通常就是一次 Shuffle。如果看到 `ObjectHashAggregate` 或 `SortAggregate`，往往说明聚合函数或数据类型不支持 HashAggregate 的直接路径。
- `BroadcastHashJoin` 对比 `SortMergeJoin`：小表被广播到每个 executor，避免 Shuffle；大表 join 大表走 SortMergeJoin，两侧都需要按 key 重分区和排序。非等值 join 则可能退化成 BroadcastNestedLoopJoin，代价很高。
- `*(1)`：代码生成的分阶段编号，可以和 Spark UI 的 SQL 页面里的 WholeStageCodegen 节点对应。

## 让优化器失效的几类写法

**UDF 是优化器的黑盒。** Scala 或 Java 写的 UDF 对 Catalyst 来说只是“一个函数”，它无法把过滤条件下推到 UDF 内部，也无法做常量折叠、布尔化简，返回可空性只能按声明处理，因此 `Filter UDF(col)` 不会出现在 `PushedFilters` 里。需要说清的是，Scala UDF 本身仍然会生成调用代码，可以参与 whole-stage codegen，只是每次调用都要做 UTF-8 与 Java 对象的转换并走函数包装，开销高于内置表达式；Python UDF 则必须交给 Python worker 执行，物理计划里会出现 `BatchEvalPython` 或 `ArrowEvalPython` 节点，这一段无法与上下游算子融合进同一个代码生成阶段。能用内置函数表达的逻辑不要写 UDF；确实需要时，Spark 2.3 起提供的向量化 pandas UDF 通过 Arrow 批量传输，吞吐比逐行 Python UDF 高很多，但依然不参与谓词优化。

**函数包裹列会让下推和裁剪失效。** `to_date(create_time) = '2021-02-06'`、`substr(dt, 1, 7) = '2021-02'` 这类写法都可能让分区裁剪失效，应改成对列的范围比较，例如 `create_time >= '2021-02-06 00:00:00' AND create_time < '2021-02-07 00:00:00'`；如果表本身按 `dt` 分区，过滤条件里也要直接写 `dt = '2021-02-06'`。同样，`SELECT *` 会让列裁剪无从发挥，列式存储的优势要求只读取需要的列。Spark 3.0 还支持动态分区裁剪（`spark.sql.optimizer.dynamicPartitionPruning.enabled` 默认开启），维表 join 后会在 `PartitionFilters` 里看到 `dynamicpruningexpression`，它只在分区列与 join 条件存在关联时才生效。

**没有统计信息，CBO 算出来的代价没有意义。** 对文件表来说，表的总大小通常能从文件元数据算出来，所以广播选择不一定差；但列级统计（行数、NDV、min/max）缺失时，过滤选择率和 join 基数只能靠默认猜测，CBO 的 join 顺序和代价比较就不可靠。需要先 `ANALYZE TABLE orders COMPUTE STATISTICS FOR COLUMNS shop_id, amount` 收集列统计，再打开 `spark.sql.cbo.enabled`，大表还可以周期性只重算参与 join 的列。

**广播阈值要结合内存看。** `spark.sql.autoBroadcastJoinThreshold` 默认 10MB，小表广播能省掉一次 Shuffle，但广播表会常驻 driver 和 executor 内存，接近阈值的大表广播可能导致内存压力甚至 OOM。Spark 3.0 引入的自适应执行（AQE，`spark.sql.adaptive.enabled`，在 3.0 默认关闭）会根据运行时统计合并小分区、把 SortMergeJoin 转为 BroadcastHashJoin 并处理部分倾斜，但广播是在运行时判断的，内存预算同样要留够，建议在测试环境打开对比。

实际排查时，先拿 `explain` 和 Spark UI 的 SQL 执行图对齐，确认是扫描数据太多、Shuffle 数据量太大、倾斜还是代码生成没生效，再动参数。改完一个配置重新看计划有没有变化，比背下来一堆配置项有用得多；SQL 本身没写对时，调参通常只能治标。

## 参考文档

- [Spark 3.0.1 Documentation — EXPLAIN](https://archive.apache.org/dist/spark/docs/3.0.1/sql-ref-syntax-qry-explain.html)
- [Spark 3.0.1 Documentation — Performance Tuning](https://archive.apache.org/dist/spark/docs/3.0.1/sql-performance-tuning.html)
- [Deep Dive into Spark SQL's Catalyst Optimizer](https://www.databricks.com/blog/2015/04/13/deep-dive-into-spark-sqls-catalyst-optimizer.html)
- [Adaptive Query Execution: Speeding Up Spark SQL at Runtime](https://www.databricks.com/blog/2020/05/29/adaptive-query-execution-speeding-up-spark-sql-at-runtime.html)
- [Cost Based Optimizer in Apache Spark 2.2](https://www.databricks.com/blog/2017/08/31/cost-based-optimizer-in-apache-spark-2-2.html)
