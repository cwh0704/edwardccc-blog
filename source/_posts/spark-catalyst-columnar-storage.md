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

对一个按天分区的 Parquet 表查某一天、某个事件类型的金额，看起来只该读一天的数据，结果 Spark UI 里显示的读取字节数比预期大出很多。打开物理计划会发现 `PushedFilters` 为空：过滤条件写成了 `coalesce(amount, 0) > 100`，或者对分区列套了函数，Catalyst 无法把它翻译成数据源过滤条件下推给 Parquet，只能在 Spark 侧把当天分区的行全部解出来再过滤。类似地，列裁剪、分区裁剪、Join 策略也都可能被忽略。要弄清原因，得同时理解 Catalyst 的计划流程和列式存储的读取方式。

拿 Spark 3.4 的执行计划看一遍，这条链路会清楚很多。

<!-- more -->

## Catalyst 的四段处理流程

Spark SQL 从 SQL 文本或 DataFrame API 到可执行代码，大致经过四个阶段。

解析阶段把 SQL 变成未解析的逻辑计划（Unresolved Logical Plan），此时表和列还只是名字，没有类型信息。分析阶段由 Analyzer 借助 Catalog 把表名、列名解析成具体属性和数据类型，并做类型检查。优化阶段由 Optimizer 用一批规则反复改写计划树，比如谓词下推（`PushDownPredicates` 及其内部的 `PushPredicateThroughNonJoin`、`PushPredicateThroughJoin`）、列裁剪（`ColumnPruning`）、常量折叠、布尔表达式化简、连接重排等。规划阶段把逻辑算子映射成物理算子，比如 Join 选成 BroadcastHashJoin 还是 SortMergeJoin，再经过准备规则插入 Exchange、合并代码生成阶段，最后由 Whole-Stage Codegen 把多个算子融合成 Java 代码，交给 Janino 编译执行。

优化器大部分时候基于规则，只有部分决策用到了统计信息。Spark 3.4 默认 `spark.sql.cbo.enabled=false`、`spark.sql.cbo.joinReorder.enabled=false`，基于代价的连接重排要显式打开这些开关，再配合 `ANALYZE TABLE` 收集行数和列级统计才能生效；广播 Join 的阈值默认是 10MB，文件表的大小通常直接由文件清单估算，不一定依赖 ANALYZE。没有统计信息或 CBO 没开时，优化器对基数和 Join 顺序只能靠默认估计，同一套 SQL 换个库跑，执行计划可能完全不同。

```scala
val events = spark.table("dwd.user_events").filter($"dt" === "2023-08-06")

val result = events
  .filter($"event_type" === "pay" && $"amount" > 100)
  .select($"user_id", $"amount")

result.explain("extended")
```

`explain("extended")` 会完整输出 Parsed Logical Plan、Analyzed Logical Plan、Optimized Logical Plan 和 Physical Plan 四段计划，适合对照规则改写前后的变化；如果只想看物理计划，可以用 `explain("formatted")`，它只输出编号算子树和逐节点明细形式的物理计划，在算子很多时更易扫读。排查问题时最该看的是物理计划里的 `FileScan` 节点：`PartitionFilters`、`PushedFilters`、`ReadSchema` 三个字段直接对应分区裁剪、谓词下推和列裁剪是否生效。注意 `PushedFilters` 只是把条件下发给读取器做跳过，Spark 仍会在扫描节点之上保留一个 `Filter` 做正确性兜底，所以“下推了”不等于“执行计划里没有 Filter”。

## 列式存储减少读取量的方式

Parquet 和 ORC 都是按列组织数据的。一个文件先切成若干 Row Group（ORC 叫 Stripe，Parquet 默认约 128MB，Page 默认约 1MB），每个 Row Group 内部按列存成独立的 Column Chunk，再细分为 Page。每个 Row Group 的 footer 里记录了各列的统计信息，比如最小值、最大值、空值数量，有些还带字典编码；写入端如果生成了 ColumnIndex/OffsetIndex，读取时还能把裁剪细到 Page 级别。

这带来三个直接收益。列裁剪：查询只用到 `user_id` 和 `amount` 两列时，读取器只读这两列的 Chunk，其他列的 IO 完全省掉。谓词下推：对于带统计信息的列，读取器在 Row Group 甚至 Page 级别判断 `amount > 100` 是否可能命中，不可能命中的整块跳过；Spark 3.4 的向量化读取器会利用 Parquet 的列索引做页级过滤，文件里没有页索引时至少还能按 Row Group 的 min/max 跳过。压缩效率：同一列的数据类型一致、重复度高，字典编码加 RLE 再用 Snappy 或 Zstd 压缩，体积通常远小于行存。

上面查询通过 `explain("extended")` 打印出的物理计划片段是这样：

```text
== Physical Plan ==
*(1) Project [user_id#12, amount#13]
+- *(1) Filter ((isnotnull(event_type#14) AND isnotnull(amount#13)) AND ((event_type#14 = pay) AND (amount#13 > 100.0)))
   +- *(1) ColumnarToRow
      +- FileScan parquet dwd.user_events[user_id#12,amount#13,event_type#14,dt#5]
         PartitionFilters: [isnotnull(dt#5), (dt#5 = 2023-08-06)]
         PushedFilters: [IsNotNull(event_type), IsNotNull(amount), EqualTo(event_type,pay), GreaterThan(amount,100.0)]
         ReadSchema: struct<user_id:string,amount:double,event_type:string>
```

其中 `PartitionFilters` 表示目录分区被裁剪，只扫描 `dt=2023-08-06` 目录；`PushedFilters` 表示过滤条件下发到 Parquet 读取器，结合 Row Group 的 min/max 跳过数据块；`ReadSchema` 只包含查询实际用到的三列，说明列裁剪生效。`ColumnarToRow` 是列式扫描和后面的行式算子之间的转换，因为 Filter 和 Project 走 Whole-Stage Codegen 的行式处理，并不代表前面的列式扫描没有优化。

## 让优化器真正生效

过滤条件尽量直接作用在列上。对分区列做函数转换，比如 `date_format(dt, 'yyyy-MM-dd') = '2023-08-06'`，会让分区裁剪失效；改成 `dt = '2023-08-06'` 即可。对普通列套 `coalesce(amount, 0) > 100`，Parquet 的过滤器翻译器只认识列与字面量的比较、`IN`、空值判断、字符串前后缀/包含和它们的 `AND`/`OR` 组合，认不出 `coalesce`，下推列表里就不会出现针对 `amount` 的比较条件。大多数时候直接写 `amount > 100` 就行，NULL 在 WHERE 中本来就不会通过过滤；确实需要默认值的，在 ETL 写入阶段处理好。

不要随手 `select *`。列裁剪只有在明确写出需要的列时才最有效，尤其是几百列的宽表，多读十列就多十份解压和反序列化开销。中间结果缓存时也要注意，缓存整张宽表会挤占内存。

Join 策略要显式控制。维表不大时可以用 `/*+ BROADCAST(dim) */` 提示，或者确保统计信息和 CBO 配置到位，让优化器自己选广播。广播阈值默认是 10MB，但表压缩率高、实际展开到内存可能更大，盲目调大阈值容易把 driver 或 executor 撑爆。Spark 3.2 之后 AQE 也有 `spark.sql.adaptive.autoBroadcastJoinThreshold`，可以在运行时按实际 stage 统计再决定是否转广播。

Spark 3.x 的 AQE 打开就能省去不少手工调参。自适应查询执行会在 stage 之间根据实际 shuffle 数据量调整计划：合并过小的分区、把 SortMergeJoin 动态转成 BroadcastHashJoin、拆分倾斜分区。Spark 3.2 起 AQE 默认开启，这里列出的开关在 3.4 里默认也都是 true，显式写出来便于核对和回滚：

```sql
SET spark.sql.adaptive.enabled=true;
SET spark.sql.adaptive.coalescePartitions.enabled=true;
SET spark.sql.adaptive.skewJoin.enabled=true;

ANALYZE TABLE dwd.user_events COMPUTE STATISTICS FOR COLUMNS user_id, event_type, amount;
```

注意 `ANALYZE` 收集的列统计信息要随数据变化定期更新，否则过期的统计比没有统计更糟；AQE 的运行时统计也不能替代表级统计，两者负责的阶段不同。

## 优化器帮不上忙的情况

UDF 是黑盒。不管是 Java UDF、Scala UDF 还是 Python UDF，优化器都不知道它的语义，过滤条件包在 UDF 里就别指望下推，列裁剪也会保守处理。能用内置函数表达的逻辑尽量不用 UDF。

`explain` 在 AQE 下也有一个容易误判的行为。查询执行前 explain 打印的 `AdaptiveSparkPlan` 会标 `isFinalPlan=false`，看到的是初始计划；执行过一次 action 后再对同一个 DataFrame 调 explain，会显示 `isFinalPlan=true` 和 `== Final Plan ==`，Spark UI 的 SQL 页面也能看到最终计划。只调一次 explain，看不到运行时调整后的分区数和广播转换。

小文件会抵消这些收益。列式存储的性能建立在 Row Group 足够大、统计信息有效的基础上，目录下全是几 KB 的文件时，打开文件、读 footer 的开销占比极高，谓词下推也失去意义。按天分区加上定期合并小文件，往往比调任何优化器参数都管用。

CSV、JSON 这类非列式格式即使配合谓词下推，也要整行反序列化后才能过滤，收益远小于 Parquet/ORC。把原始日志尽快转成列式格式，对数仓分层来说是最划算的一步。

没有表级和列级统计、又没开 CBO 时，优化器对 Join 顺序的估计可能离谱，表现为 stage 输入数据量不大但 shuffle 巨大。此时先补统计信息并确认 CBO 相关开关，再考虑加 hint。

排查这类问题时，可以按固定顺序看：先看 `ReadSchema` 和 `PushedFilters` 确认读了多少、推了多少，再看 Spark UI 的输入字节数和 GC 时间，最后才调整 Join 和并行度。优化器很强，但它只基于输入给它的信息做决策；把表和查询写成优化器能理解的样子，比事后加各种参数有效得多。

## 参考文档

- [Spark SQL Performance Tuning — Spark 3.4.1 Documentation](https://archive.apache.org/dist/spark/docs/3.4.1/sql-performance-tuning.html)
- [EXPLAIN — Spark 3.4.1 Documentation](https://archive.apache.org/dist/spark/docs/3.4.1/sql-ref-syntax-qry-explain.html)
- [Databricks Blog — Deep Dive into Spark SQL's Catalyst Optimizer](https://www.databricks.com/blog/2015/04/13/deep-dive-into-spark-sqls-catalyst-optimizer.html)
- [Databricks Blog — Adaptive Query Execution: Speeding up Spark SQL at Runtime](https://www.databricks.com/blog/2020/05/29/adaptive-query-execution-speeding-up-spark-sql-at-runtime.html)
- [Apache Parquet Documentation — Metadata](https://parquet.apache.org/docs/file-format/metadata/)
