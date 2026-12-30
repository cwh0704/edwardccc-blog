---
title: "Spark 3.x AQE：自适应查询执行"
date: 2022-06-09 20:07:00
description: "从运行期统计重写的角度拆解 Spark 3.x AQE：分区合并、Join 策略切换与倾斜拆分怎么工作，核心参数在 3.2 中的默认值和生效条件，以及聚合倾斜、文件倾斜和 Structured Streaming 等边界。"
categories:
  - 大数据
tags:
  - Spark
  - AQE
cover: /img/covers/spark-aqe-adaptive-query-execution.svg
---

同一条 SQL 的过滤后数据量差异很大，静态计划却一直使用相同的 Shuffle 分区数和连接策略。补齐统计能改善估算，运行前仍无法准确获知每个分区的实际大小。AQE 把部分决策推迟到数据物化以后，利用运行期信息重写尚未执行的计划。

<!-- more -->

## Query Stage 是重规划的边界

Spark 3.2 默认开启 `spark.sql.adaptive.enabled`。AQE 将物理计划按 Exchange 边界组织为 Query Stage，先执行可运行的阶段，收集实际输出统计，再规划其余部分。已经完成的 map 输出不会因为策略改变就消失，优化仍需要付出前一阶段的成本。

Shuffle 的 map 输出统计包含各 reduce 分区的字节量；其他运行期统计来自物化后的阶段。不能把它当成任意叶节点的完整行数和分布直方图。重规划获得的是特定执行边界上的信息，源文件切分和进入 Exchange 前的长尾任务仍需单独处理。

```mermaid
flowchart LR
  A[初始物理计划] --> B[执行 Exchange 上游]
  B --> C[物化输出与运行期统计]
  C --> D[重写未执行计划]
  D --> E[执行剩余阶段]
  E --> F[最终结果与最终计划]
```

### 初始计划不能代替最终计划

执行前 `EXPLAIN` 中的 `isFinalPlan=false` 表示尚未完成自适应规划。要判断优化是否发生，需要对同一个查询触发 action，再检查最终执行计划。重新构造一条 SQL 并打印，只能得到新查询的初始计划，容易误判 AQE 没有生效。

AQE 只调整策略，不改变 SQL 的结果语义。聚合顺序变化可能影响浮点数的尾部误差，所以金额实验使用整数或定点类型。比较计划时同时核对结果，不能只因任务数量减少就接受改动。

## 小分区合并如何改变 reduce 读取

初始 Shuffle 分区数来自 `spark.sql.shuffle.partitions`，也可以由 `coalescePartitions.initialPartitionNum` 覆盖。map 侧依然按初始布局写出文件，AQE 根据字节统计把相邻分区交给较少的读取任务。减少的是后续调度和读取分片，已经完成的 map 工作不会被省掉。

合并受目标分区大小与最小大小约束。Spark 3.2 的 `coalescePartitions.parallelismFirst` 默认是 `true`，会优先并行度并忽略默认的 64MB 建议大小；设置成 `false` 才更直接地按建议大小合并。建议值也不等于每个最终任务的硬上限。

| 参数 | Spark 3.2 默认值 | 实际约束 |
| --- | --- | --- |
| `adaptive.enabled` | `true` | 自适应总开关 |
| `coalescePartitions.enabled` | `true` | 合并相邻的小分区 |
| `coalescePartitions.parallelismFirst` | `true` | 优先保留并行度 |
| `advisoryPartitionSizeInBytes` | `64MB` | 合并与倾斜拆分的建议大小 |
| `skewJoin.skewedPartitionFactor` | `5` | 相对中位数的倾斜条件 |
| `skewJoin.skewedPartitionThresholdInBytes` | `256MB` | 倾斜的绝对大小条件 |

普通合并只减少分区，无法修复初始分区过少。倾斜连接另有拆分机制，不能把两者合成“所有大分区都可以拆”。输入存在不可切分的大文件时，读取瓶颈也出现在 AQE 获得统计之前。

合并后的任务会读取一组连续分区，字节总量接近建议值即可，没有必要保持每个任务完全一样大。过大的建议值可能降低并行度并增加单任务内存，过小又保留大量调度开销。调试时要看最终分区规格与任务数，不能仅凭参数已经设置就认定生效。

多个交换节点共同参与连接时，需要协调读取分区布局，否则相同键可能落入不匹配的任务。自适应计划处理的是一组相关交换节点的读取安排，不能只拿一侧的分区数量推算连接并发。最终计划中每个阶段的关系比单个节点数字更有解释力。

## 连接切换与倾斜拆分

运行期发现一侧小于 `spark.sql.adaptive.autoBroadcastJoinThreshold`，可能将 SortMergeJoin 转成 BroadcastHashJoin。该阈值默认沿用静态广播阈值，静态阈值默认 10MB。转换可以节省后续排序，但若前置 Shuffle 已经物化，无法获得一开始就广播的全部收益。

`localShuffleReader` 在不再需要原有分区布局时尝试就近读取输出，典型场景是连接改为广播。它不承诺合并分区后一定消除远程读取；文件所在节点丢失时，也需要从可用位置读取或重算。广播大小还需按展开后的哈希表估计，不能只比较磁盘压缩字节。

显式广播 hint 可能限制优化器的选择。非空分区比例等规则也会抑制不合适的广播转换，不能断言“小于阈值一定广播”。`maxShuffledHashJoinLocalMapThreshold` 默认是零，若要优先选择 ShuffledHashJoin，需要同时满足局部分区大小与建议大小约束。

Spark 3.2 的倾斜连接优化面向 SortMergeJoin。分区要同时超过中位数的倍数与绝对阈值才被识别为倾斜；拆分按 map 输出块组织，并按连接语义复制匹配侧的数据。一个巨大 map 块仍可能无法充分拆开，复制也会增加读取成本。

拆分要保持匹配结果完整，所以连接类型和复制方向有约束。纯聚合、窗口热点不能直接套用连接倾斜优化；对单个超级 key，需要考虑预聚合、拆热点或两阶段计算。通过加盐改变 key 时，还要保证第二次归并和维表扩展语义正确。

当大部分分区为空，中位数可能很小，相对阈值不足以过滤噪声，绝对阈值仍必须满足。降低阈值虽然容易让测试触发拆分，也可能使正常分区被反复复制。生产验收要统计热点键的占比、拆分次数和额外读取量，不能只确认倾斜标记出现。

广播转换的收益还取决于小表是否能稳定装入内存。多个并发查询各自广播不同版本的小表，会叠加缓存和构建开销；统计字节低于阈值也不保证内存安全。遇到这种回归，应先限制广播并发或恢复排序连接，再评估阈值，避免依赖一次成功运行。

## 本地验证小分区合并

### 同一份输入检查计划与结果

使用 Spark 3.2.0、Scala 2.12 和 JDK 8，运行本地两个工作线程。输入是完整 schema 的确定性内存数据，输出用 `collect` 校验，不需要 Hive、Kafka 或外部表。保存为 `aqe.scala`，只调整合并相关参数，不混入连接或性能跑分。

```scala
import org.apache.spark.sql.Row
import org.apache.spark.sql.types._
import org.apache.spark.sql.functions._

spark.sparkContext.setLogLevel("ERROR")
spark.conf.set("spark.sql.shuffle.partitions", "32")
spark.conf.set("spark.sql.adaptive.enabled", "true")
spark.conf.set("spark.sql.adaptive.coalescePartitions.enabled", "true")
spark.conf.set("spark.sql.adaptive.coalescePartitions.parallelismFirst", "false")
spark.conf.set("spark.sql.adaptive.advisoryPartitionSizeInBytes", "64MB")
val schema = StructType(Seq(
  StructField("order_id", LongType, false),
  StructField("shop_id", IntegerType, false),
  StructField("amount", LongType, false)
))
val input = (0 until 2000).map(i => Row(i.toLong, i % 4, 1L))
val orders = spark.createDataFrame(
  spark.sparkContext.parallelize(input, 4), schema)
def query() = orders.groupBy("shop_id").agg(sum("amount").as("total"))
val adaptive = query()
println("INITIAL=" + adaptive.queryExecution.executedPlan.toString)
val actual = adaptive.collect().toSeq.sortBy(_.getInt(0))
val finalPlan = adaptive.queryExecution.executedPlan.toString
println("FINAL=" + finalPlan)
assert(finalPlan.contains("isFinalPlan=true"))
assert(finalPlan.contains("coalesced"))
println("ROWS=" + actual.mkString(","))
spark.conf.set("spark.sql.adaptive.enabled", "false")
val baseline = query().collect().toSeq.sortBy(_.getInt(0))
assert(actual == baseline)
println("SAME_RESULT=" + (actual == baseline))
```

```bash
/opt/spark/bin/spark-shell --master 'local[2]' \
  --conf spark.ui.enabled=false -i aqe.scala < /dev/null
```

本地容器尝试在限时内未完成，合并断言尚未获得实测确认。本地测试环境预期输出只列计划特征和确定性结果，执行耗时不作为比较对象。

```text
INITIAL: AdaptiveSparkPlan isFinalPlan=false
INITIAL: Exchange hashpartitioning(shop_id, 32)
FINAL: AdaptiveSparkPlan isFinalPlan=true
FINAL: AQEShuffleRead coalesced
ROWS=[0,500],[1,500],[2,500],[3,500]
SAME_RESULT=true
```

预期结果中，四个店铺各有五百条单位金额记录，打开和关闭 AQE 时金额一致。`coalesced` 用于确认本次小分区合并，性能收益、广播转换与倾斜拆分需另设用例验证。若断言失败，应保留完整计划，检查 Exchange 是否存在、配置是否作用于同一会话。

## 失效边界与回滚判断

Structured Streaming 查询不使用这套批查询 AQE。状态分区、窗口清理和流输出提交需要按流执行模型设计，不能拿离线合并参数直接迁移。已缓存的数据同样要区分缓存构建阶段与读取缓存后的阶段，输入变化可能被缓存遮住。

executor 丢失会使 Shuffle 输出失效，调度器可以重算相关阶段，但这属于任务恢复。重规划不会撤销已经发生的外部写入，也不会让带副作用的 UDF 自动具有幂等性。SQL 应尽量保持计算纯粹，结果提交由明确的输出协议负责。

出现回归时保留输入快照、初始和最终计划、配置以及任务分布，先撤回最近修改的单项参数。可以关闭某个自适应功能，必要时关闭总开关与基线对照；不要同时改广播阈值、分区数和输入规模，否则无法解释收益来源。

选择 AQE 的理由是数据规模和过滤结果存在波动，仍须维护统计与合理初始并行度。稳定的查询也要检查扫描、聚合热点和缓存行为。验收依据是结果正确、最终策略符合资源边界，任务数量减少只是其中一项观测。

## 参考文档

- [Spark 3.2.0 Documentation — SQL Performance Tuning](https://archive.apache.org/dist/spark/docs/3.2.0/sql-performance-tuning.html)
- [Spark 3.2.0 Documentation — Configuration](https://archive.apache.org/dist/spark/docs/3.2.0/configuration.html)
- [Spark 3.2.0 Documentation — Web UI](https://archive.apache.org/dist/spark/docs/3.2.0/web-ui.html)
- [Databricks Documentation — Adaptive Query Execution](https://docs.databricks.com/aws/en/optimizations/aqe)
- [Databricks Blog — Adaptive Query Execution: Speeding Up Spark SQL at Runtime](https://www.databricks.com/blog/2020/05/29/adaptive-query-execution-speeding-up-spark-sql-at-runtime.html)
