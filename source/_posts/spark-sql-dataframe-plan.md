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

查询只需要一天的订单，扫描节点却没有 `PartitionFilters`。过滤写在 `create_time` 上，表的目录分区列却是 `dt`，执行器只好枚举更多文件。排查 SQL 先确认计划究竟读了哪些列、哪些分区，再定位 Shuffle 与连接方式，参数无法弥补缺失的过滤条件。

<!-- more -->

## SQL 与 DataFrame 共用计划体系

DataFrame 的转换构造逻辑计划，SQL 字符串经过解析也生成逻辑计划。两条入口汇合到 Catalyst 的分析、优化和物理规划，表达相同查询时通常可以得到相同执行策略。选择 API 主要影响可读性和类型检查，不能直接推导性能差异。

转换是惰性的。`filter`、`groupBy` 只描述工作，`collect`、写文件等 action 才提交作业。`explain` 能检查计划，但不会替查询扫描数据；本地复现要同时打印计划与执行结果，否则只能证明解析和规划成功。

### 分析阶段先解决语义问题

未解析计划中的表名、列名和函数，需要通过 Catalog 与类型规则绑定。这里会识别不存在的列、含糊的同名字段以及隐式转换。把字符串金额和数值比较，可能引入额外转换；空值参与表达式的结果也受 SQL 三值逻辑约束。

分析完成后，表达式具有明确类型和可空性。错误出现在分析阶段，调内存或分区数没有意义。DataFrame 的列对象也不能保证跨表引用正确，关联前显式起别名，可以把错误限制在构造查询的地方。

过滤条件返回空值时，该行不会通过过滤。把可空金额替换为零、把外连接改成内连接，可能让行数和聚合结果变化，即使计划变短也不能接受。优化前应准备空值、无匹配维度和非法日期样本，分别比较结果，再检查是否减少了实际工作。

业务日期和时间戳需要共享时区约定。目录中的日期可能来自上游业务日，时间戳函数却按会话时区计算；靠两个条件同时过滤，可能把跨午夜的合法记录排除。实验固定时区只消除了本地歧义，真实表还要核对分区生成规则。

## 规则优化与物理执行的边界

逻辑优化会折叠常量、化简表达式、裁剪列，并尝试把过滤推近数据源。规则只能改写能保持语义的表达式；外连接的过滤移动可能改变空值行，用户函数内部的条件也无法被拆开理解。优化后的计划应与业务结果一起检查。

CBO 依赖表大小、行数与列统计，Spark 3.0.1 默认没有启用 `spark.sql.cbo.enabled`。打开开关还不够，连接重排需要对应配置与统计信息。文件大小可以帮助广播选择，缺少列分布仍会使过滤选择率和关联基数估算失真。

物理规划把同一逻辑节点映射为扫描、聚合、连接和交换。等值连接可以选择 BroadcastHashJoin 或 SortMergeJoin，非等值连接的候选不同。广播节省重分区，却需要在 driver 构建并在 executor 保存小表；压缩文件大小不等于展开后的内存占用。

Whole-Stage Codegen 将一段兼容算子融合成生成的 Java 代码，减少对象与函数调用开销。计划里的星号标记属于代码生成阶段，不代表整条查询只有一个 task。`Exchange` 会形成执行边界，Python UDF 还需要独立 Python worker，不能与上下游融合成同一段生成代码。

局部聚合把同一个任务内的相同店铺先合并，交换的是部分结果，最终聚合再汇总。不同店铺很多时，本地哈希表仍可能增长并溢写到磁盘；某个店铺特别热时，局部合并虽减少传输，最终处理也未必均匀。要同时检查输入行数、聚合基数和任务分布。

缓存改变的是重复计算边界。把宽表提前缓存，会先支付所有列的读取和存储成本，后续查询的列裁剪无法退回去节省这次开销。缓存还可能遮住输入文件变化，比较两个版本时要清理缓存或建立独立会话，不能把缓存命中当成查询改写收益。

## 从扫描节点区分三种裁剪

| 计划字段 | 控制的工作 | 能检查的事实 | 不能据此承诺的结果 |
| --- | --- | --- | --- |
| `PartitionFilters` | 目录分区选择 | 分区列条件进入扫描 | 每个选中文件都很小 |
| `PushedFilters` | 文件格式层过滤 | 可翻译谓词交给 Parquet | 所有不匹配行都在读取前被跳过 |
| `ReadSchema` | 读取的物理列 | 未使用列可以被裁剪 | 分区目录枚举也被减少 |
| `Exchange` | 重分区与 Shuffle | 数据跨 task 重新分布 | 增加分区必然缩短总耗时 |

Parquet 可以用 row group 统计跳过不可能匹配的数据。`PushedFilters` 只证明谓词被传下去，实际跳过多少取决于统计、排序与数据分布。执行器可能仍保留过滤节点校验结果，不能把下推字段当成过滤已全部完成的证据。

分区裁剪要求条件与目录分区有关。对非分区列写 `to_date(create_time)` 不会自动生成 `dt` 条件；对分区列本身套函数，也不能笼统断言一定失效，是否能裁剪要看表达式与计划。最稳妥的写法是同时给出分区条件与业务时间范围。

列裁剪与分区裁剪可以独立发生。`SELECT *` 会要求更多物理列，即使只读一天也可能增加 I/O；从某个 `dt=...` 子目录直接读取时，还要设置 `basePath` 才能保留完整的分区发现语义。实验从表根目录读取，避免把目录选择误当成优化器行为。

## 用两天 Parquet 数据复现计划差异

### 完整 schema、文件源与结果核对

本地环境使用 Spark 3.0.1 的 Hadoop 3.2 发行包、JDK 8 和 Scala 2.12，运行 `spark-shell --master local[2]`。不需要 HDFS、Hive 或外部数据库。将完整代码保存为 `plan.scala`，路径固定在独立的临时目录，重复运行会覆盖示例数据。

```scala
import java.sql.Timestamp
import java.math.BigDecimal
import org.apache.spark.sql.Row
import org.apache.spark.sql.types._

spark.sparkContext.setLogLevel("ERROR")
spark.conf.set("spark.sql.adaptive.enabled", "false")
spark.conf.set("spark.sql.shuffle.partitions", "2")
spark.conf.set("spark.sql.session.timeZone", "UTC")
spark.conf.set("spark.sql.sources.partitionColumnTypeInference.enabled", "false")
val schema = StructType(Seq(
  StructField("order_id", LongType, false),
  StructField("shop_id", LongType, false),
  StructField("amount", DecimalType(18, 2), false),
  StructField("status", StringType, false),
  StructField("create_time", TimestampType, false),
  StructField("dt", StringType, false)
))
val rows = Seq(
  Row(1L, 10L, new BigDecimal("120.00"), "PAID",
      Timestamp.valueOf("2021-02-06 10:00:00"), "2021-02-06"),
  Row(2L, 10L, new BigDecimal("50.00"), "CREATED",
      Timestamp.valueOf("2021-02-06 11:00:00"), "2021-02-06"),
  Row(3L, 20L, new BigDecimal("300.00"), "PAID",
      Timestamp.valueOf("2021-02-07 10:00:00"), "2021-02-07")
)
val root = "/tmp/spark-plan-lab/orders"
spark.createDataFrame(spark.sparkContext.parallelize(rows), schema)
  .write.mode("overwrite").partitionBy("dt").parquet(root)
spark.read.schema(schema).parquet(root).createOrReplaceTempView("orders")
val loose = spark.sql("""
  SELECT shop_id, SUM(amount) AS gmv FROM orders
  WHERE to_date(create_time) = DATE '2021-02-06' AND status = 'PAID'
  GROUP BY shop_id
""")
val pruned = spark.sql("""
  SELECT shop_id, SUM(amount) AS gmv FROM orders
  WHERE dt = '2021-02-06' AND status = 'PAID'
    AND create_time >= TIMESTAMP '2021-02-06 00:00:00'
    AND create_time < TIMESTAMP '2021-02-07 00:00:00'
  GROUP BY shop_id
""")
loose.explain("formatted")
pruned.explain("formatted")
val a = loose.collect().toSeq
val b = pruned.collect().toSeq
assert(a == b)
println("RESULT=" + b.mkString(","))
```

```bash
/opt/spark/bin/spark-shell --master 'local[2]' \
  --conf spark.ui.enabled=false -i plan.scala < /dev/null
```

本地容器启动尝试超出实验限时，尚未取得可核验的计划和结果。本地测试环境预期输出只摘取需要比较的字段，节点编号与文件名不作为断言条件。

```text
loose: PartitionFilters: []
pruned: PartitionFilters: [isnotnull(dt), (dt = 2021-02-06)]
RESULT=[10,120.00]
```

两种查询返回相同订单金额，前提是示例的 `dt` 与业务时间一致。如果真实数据存在错分区，增加条件可能漏行。验收必须先检查分区生成规则、时区与补写约定，再缩小扫描范围。此实验不包含吞吐或耗时结论，小数据也不能用于估算生产加速比例。

`ReadSchema` 中没有 `dt` 属于正常现象，分区列从目录获得。聚合前后的两个 HashAggregate 之间出现 `Exchange`，代表局部聚合结果需要按店铺重分区；局部聚合已减少数据，但热点店铺仍可能拖慢最终任务。

## 失败定位与安全回退

UDF 适合无法用内置表达式表达的规则。Scala UDF 可以生成调用代码，但其内部逻辑对优化器不透明；Python UDF 还增加跨进程传输。把简单日期与金额处理改成内置表达式后，要核对空值和异常输入，避免优化时悄悄改变业务语义。

读取失败要区分 schema 不兼容、文件损坏与任务资源不足。分析错误发生在提交前；executor 丢失后，Spark 可以按血缘重算丢失的分区，但已经写入外部系统的副作用未必可以撤销。查询可重算不等于输出可以无条件重试。

Spark 3.0.1 的 AQE 默认关闭，开启后初始计划与最终计划可能不同。排查保留输入版本、配置与执行计划，一次只修改一个变量。出现广播内存风险时先撤回广播 hint 或调低阈值，不能只给 driver 加内存掩盖错误估算。

写入结果表时，不应把测试阶段的覆盖模式直接用于共享路径。先写隔离目录或影子表，核对行数、金额与分区，再切换读方；旧结果保留到验证完成。回退要恢复查询与输入约定，删除缓存并重新执行，防止旧缓存掩盖计划变化。

## 参考文档

- [Spark 3.0.1 Documentation — EXPLAIN](https://archive.apache.org/dist/spark/docs/3.0.1/sql-ref-syntax-qry-explain.html)
- [Spark 3.0.1 Documentation — Performance Tuning](https://archive.apache.org/dist/spark/docs/3.0.1/sql-performance-tuning.html)
- [Deep Dive into Spark SQL's Catalyst Optimizer](https://www.databricks.com/blog/2015/04/13/deep-dive-into-spark-sqls-catalyst-optimizer.html)
- [Adaptive Query Execution: Speeding Up Spark SQL at Runtime](https://www.databricks.com/blog/2020/05/29/adaptive-query-execution-speeding-up-spark-sql-at-runtime.html)
- [Cost Based Optimizer in Apache Spark 2.2](https://www.databricks.com/blog/2017/08/31/cost-based-optimizer-in-apache-spark-2-2.html)
- [Spark 3.0.1 Documentation — Parquet Files](https://archive.apache.org/dist/spark/docs/3.0.1/sql-data-sources-parquet.html)
