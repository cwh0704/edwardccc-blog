---
title: "Spark SQL 优化器：Catalyst 与列式存储"
date: 2023-08-07 23:17:00
description: "沿 Catalyst 的解析、优化、物理计划与代码生成路径，结合 Parquet 与 ORC 解释列裁剪和谓词下推，并总结让优化器生效的做法与限制。"
categories:
  - 大数据
tags:
  - Spark
  - Spark SQL
cover: /img/covers/spark-catalyst-columnar-storage.svg
---

本地跑一条很简单的 SQL：从按天分区的 Parquet 表里查某一天、某个事件类型的金额，结果 Spark UI 显示读取的数据量是整张表的好几倍。SQL 本身没写错，问题藏在执行计划里——过滤条件套了一个 `coalesce`，导致 Parquet 的谓词下推没有生效，扫描阶段把大部分列和行都读了出来。想明白这件事，得从 Catalyst 和列式存储两个层面看。

Catalyst 决定“怎么算”，列式存储决定“读多少”，两者配合才有 Spark SQL 的性能。下面用 Spark 3.x 的执行计划把这条链路拆开。

<!-- more -->

## Catalyst 的四段旅程

Spark SQL 从 SQL 文本或 DataFrame API 到可执行代码，大致经过四个阶段。

第一段是解析，SQL 被解析成未解析的逻辑计划（Unresolved Logical Plan），此时表和列还只是名字，没有类型信息。第二段是分析，Analyzer 借助 Catalog 把表名、列名解析成具体的属性和数据类型，并做类型检查，得到已解析的逻辑计划。第三段是优化，Optimizer 用一批规则反复改写计划树，比如谓词下推（PushDownPredicate）、列裁剪（ColumnPruning）、常量折叠、布尔表达式化简、连接重排等。第四段是规划，Planner 把逻辑算子映射成物理算子，比如把 Join 选成 BroadcastHashJoin 还是 SortMergeJoin，然后经过准备规则插入 Exchange、合并代码生成阶段，最终由 Whole-Stage Codegen 把多个算子融合成 Java 代码，交给 Janino 编译执行。

优化器大部分时候基于规则，只有部分决策用到了统计信息。比如 Join 策略里，小表能不能广播取决于表大小和 `spark.sql.autoBroadcastJoinThreshold`；Join 顺序重排则依赖 `ANALYZE TABLE` 收集的统计信息。没有统计信息时，优化器只能靠默认估计，这就是为什么同样一条 SQL 换个库跑，执行计划可能完全不同。

```scala
val events = spark.table("dwd.user_events").filter($"dt" === "2023-08-06")

val result = events
  .filter($"event_type" === "pay" && $"amount" > 100)
  .select($"user_id", $"amount")

result.explain("formatted")
```

`explain("formatted")` 是 Spark 3.x 里比较直观的输出格式，会分别展示解析后的计划、优化后的逻辑计划和最终物理计划。排查问题时最该看的是物理计划里的 `FileScan` 节点：`PartitionFilters`、`PushedFilters`、`ReadSchema` 三个字段直接告诉你分区裁剪、谓词下推和列裁剪有没有生效。

## 列式存储为什么快

Parquet 和 ORC 都是按列组织数据的。一个文件先切成若干 Row Group（ORC 叫 Stripe），每个 Row Group 内部按列存成独立的 Column Chunk，再细分为 Page。每个 Row Group 的 footer 里记录了各列的统计信息，比如最小值、最大值、空值数量，有些还带字典编码和 Bloom Filter。

这带来三个直接收益。第一是列裁剪：查询只用到 `user_id` 和 `amount` 两列时，读取器只读这两列的 Chunk，其他列的 IO 完全省掉。第二是谓词下推：对于带统计信息的列，读取器在 Row Group 甚至 Page 级别判断 `amount > 100` 是否可能命中，不可能命中的整块跳过。第三是压缩效率：同一列的数据类型一致、重复度高，字典编码加 RLE 再用 Snappy 或 Zstd 压缩，体积通常远小于行存。

物理计划里常见这样的片段：

```text
== Physical Plan ==
*(1) Project [user_id#12, amount#13]
+- *(1) Filter (isnotnull(amount#13) AND (amount#13 > 100))
   +- *(1) ColumnarToRow
      +- FileScan parquet events[user_id#12,amount#13,dt#5]
         PartitionFilters: [isnotnull(dt#5), (dt#5 = 2023-08-06)]
         PushedFilters: [IsNotNull(amount), GreaterThan(amount,100)]
         ReadSchema: struct<user_id:string,amount:double>
```

其中 `PartitionFilters` 表示目录分区被裁剪，只扫描 `dt=2023-08-06` 目录；`PushedFilters` 表示过滤条件下发到 Parquet 读取器，结合 Row Group 的 min/max 跳过数据块；`ReadSchema` 只有两列，说明列裁剪生效。`ColumnarToRow` 是因为后面的 Filter 和 Project 要走向量化之外的行式代码生成，并不代表前面的列式扫描没有优化。

## 让优化器真正生效

第一，过滤条件尽量直接作用在列上。对分区列做函数转换，比如 `date_format(dt, 'yyyy-MM-dd') = '2023-08-06'`，或者对普通列套 `coalesce(amount, 0) > 100`，都会让下推规则无法匹配。前者改成 `dt = '2023-08-06'`，后者在 ETL 写入时就处理空值。

第二，不要随手 `select *`。列裁剪只有在你明确写出需要的列时才最有效，尤其是几百列的宽表，多读十列就多十份解压和反序列化开销。中间结果缓存时也要注意，缓存整张宽表会挤占内存。

第三，显式控制 Join。维表不大时可以用 `/*+ BROADCAST(dim) */` 提示，或者确保 `ANALYZE TABLE` 统计信息足够新，让优化器自己选广播。广播阈值默认是 10MB，但表压缩率高、实际内存占用可能更大，盲目调大阈值容易把 driver 撑爆。

第四，善用 Spark 3.x 的 AQE。自适应查询执行会在 stage 之间根据实际 shuffle 数据量调整计划：合并过小的分区、把 SortMergeJoin 动态转成 BroadcastHashJoin、拆分倾斜分区。相关配置在 Spark 3.4 里大致是：

```sql
SET spark.sql.adaptive.enabled=true;
SET spark.sql.adaptive.coalescePartitions.enabled=true;
SET spark.sql.adaptive.skewJoin.enabled=true;
SET spark.sql.adaptive.localShuffleReader.enabled=true;

ANALYZE TABLE dwd.user_events COMPUTE STATISTICS FOR COLUMNS user_id, event_type, amount;
```

注意 `ANALYZE` 收集的列统计信息要随数据变化定期更新，否则过期的统计比没有统计更糟。

## 优化器看不见的边界

- **UDF 是黑盒**：不管是 Java UDF 还是 Scala UDF，优化器都不知道它的语义，过滤条件包在 UDF 里就别指望下推，列裁剪也会保守处理。能用内置函数表达的逻辑尽量不用 UDF。
- **`explain` 不是 AQE 之后的最终计划**：静态 `explain` 展示的是初始物理计划，静态编译阶段看不到运行时的分区大小调整。想看最终计划要去 Spark UI 的 SQL 页面，或者用 `explain` 结合 AQE 的实际执行指标。
- **小文件问题**：列式存储的性能建立在 Row Group 足够大、统计信息有效的基础上。目录下全是几 KB 的文件时，打开文件、读 footer 的开销占比极高，谓词下推也失去意义。按天分区加上定期合并小文件，往往比调任何优化器参数都管用。
- **非列式格式**：CSV、JSON 即使配合谓词下推，也要整行反序列化后才能过滤，收益远小于 Parquet/ORC。把原始日志尽快转成列式格式是数仓分层里最值得做的一步。
- **统计信息缺失的 Join**：没有表级和列级统计时，CBO 对 Join 顺序的估计可能离谱，表现为 stage 输入数据量不大但 shuffle 巨大。此时先补统计信息，再考虑加 hint。

我现在的排查习惯是：先看 `ReadSchema` 和 `PushedFilters` 确认读了多少、推了多少，再看 Spark UI 的输入字节数和 GC 时间，最后才调整 Join 和并行度。优化器很强，但它只基于你给它的信息做决策；把表和查询写成优化器能理解的样子，比事后加各种参数有效得多。
