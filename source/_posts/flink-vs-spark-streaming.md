---
title: "Flink 还是 Spark Streaming：实时计算选型"
date: 2021-03-23 21:44:00
description: "从微批与原生流的处理模型差异出发，比较 Flink 与 Spark Structured Streaming 在延迟、事件时间、状态规模和 Exactly-Once 上的取舍，并给出结合存量技术栈的选型判断。"
categories:
  - 大数据
tags:
  - Flink
  - Spark Streaming
cover: /img/covers/flink-vs-spark-streaming.svg
---

实时计算选型需要同时回答延迟、乱序、状态恢复和输出一致性。只比较吞吐或 API 数量，会漏掉长期运行中更难处理的部分。这里限定 Flink 1.12 与 Spark 3.1.1，将执行模型和恢复协议分开比较，再用本地文件流验证一段明确的语义。

<!-- more -->

## 微批与流水线决定执行节奏

DStream 把每个批次表示为 RDD，Structured Streaming 则用持续增长的表表达输入，默认仍按微批执行。每个触发批次读取确定的输入范围，规划任务、更新状态并提交输出；上一个批次未处理完，后续批次不会靠缩短触发间隔自动追上。

Flink 的算子长期运行，事件通过算子链与网络缓冲区传递，不需要为每批重新调度整段图。逐条处理也受缓冲刷新、序列化和下游速度影响，不能直接把框架模型换算成端到端延迟。选型实验应使用相同输入、状态与输出系统。

Spark 的 Continuous Processing 属于实验执行模式，支持的无状态投影和过滤等操作有限，无法替换这里讨论的窗口聚合，而且只提供至少一次语义。不能把连续模式的延迟与微批状态计算的恢复保证组合成同一个能力结论。

| 比较维度 | Structured Streaming 3.1.1 | Flink 1.12 |
| --- | --- | --- |
| 执行推进 | 微批触发与任务调度 | 长期运行算子与网络流水线 |
| 状态组织 | 按状态算子与分区保存版本 | 按 key group 与算子保存状态 |
| 乱序控制 | 水位线与输出模式 | 水位线、迟到保留与侧输出 |
| 反压表现 | 批次积压与处理时间增长 | 缓冲区压力向上游传播 |
| 端到端一致性 | 可重放源与可重试输出协议 | 一致快照与事务或幂等输出 |

反压需要从源到结果一起观测。Flink 下游缓冲区耗尽会阻止上游继续发送；Spark 的批次耗时超过触发周期会形成积压。增加并行度只有在源分区、状态分布和输出容量允许时才有效，热点键与单线程外部写入不会因此消失。

## 水位线表达对迟到的容忍

### 时间推进与结果可见性分开看

Flink 由输入生成水位线，多输入算子通常取最慢输入的进度。某个分区长时间空闲，会阻止窗口关闭；需要按实际输入语义配置空闲检测。把仍可能恢复的分区排除后，它重新带来的旧事件必须走明确的迟到处理路径。

事件时间窗口在水位线越过结束点后触发，允许迟到可以继续保留窗口状态，并产生更新结果。下游若只接受追加记录，就无法正确表达这些修正。保留期之外的事件可以写侧输出，再安排补算，不能默默把迟到计入另一个窗口。

Spark 的水位线来自已观察到的最大事件时间减去延迟，推进还受批次和多流策略影响。延迟范围内的数据有处理保证，超过范围的数据可能被丢弃，不能把它描述成所有算子都会严格按一条全局线删除记录。清理条件还取决于状态操作和输出模式。

窗口采用 append 模式时，需要等待结果不再变化才输出；update 模式输出本批变化，complete 模式输出完整结果。三者对下游负担和状态清理的要求不同。不能只看聚合函数相同，就认为两条链路的结果发布时间一致。

业务时间可能出现时钟偏差或错误的未来时间。少量异常值就能推进水位线并让正常事件显得迟到，校验应在进入状态算子前完成。补算还要保留原始事件时间和事件标识，按处理时间重新分桶会改变指标口径。

## 状态快照不覆盖全部副作用

Flink 的 Keyed State 随 key group 分布，RocksDBStateBackend 可以在本地磁盘保存状态并做增量 checkpoint。状态后端控制运行中的表示方式，远端 checkpoint 才承担节点丢失后的恢复；本地磁盘存在并不等于状态已持久化。

Spark 3.1.1 的状态存储按算子、分区和版本组织，运行时需要内存，恢复数据保存在兼容的持久存储中。状态规模受保留窗口和键基数控制，不能只按输入流量估算。状态 schema、算子结构和分区布局发生不兼容变化时，旧 checkpoint 不能直接复用。

Flink 的一致快照包含源位点与算子状态。事务 sink 在 checkpoint 完成后提交，恢复时处理未完成事务；Kafka 下游还需要读取已提交事务。事务超时必须覆盖 checkpoint 与恢复耗时，并受 broker 上限约束，算子状态恢复成功不代表输出事务仍然有效。

Spark 在微批前记录输入范围，完成输出后记录批次提交，失败可能重放同一批。内置文件 sink 借助提交日志处理重放；`foreachBatch` 的外部写入要自己实现幂等协议，Kafka sink 也不能直接视作端到端精确一次。业务主键覆盖与按批次记账解决的是不同重复问题。

发送通知、调用支付接口等副作用不随快照回滚。即使状态和结果表都一致，也需要为每个外部动作保存幂等标识与执行状态。不能在状态函数中随意调用外部接口，再指望框架故障恢复替代补偿。

## 用文件流验证 Spark 重启与去重

### 可重放源与日志式文件输出

本地实验使用 Spark 3.1.1、Scala 2.12、JDK 8，源是完整 CSV schema，sink 是 Parquet 文件。用事件标识和事件时间共同去重，连续三次启动同一查询，保留同一 checkpoint 与输出路径。该实验不测 Flink，也不用于比较两者性能。

```scala
import java.nio.file.Files
import java.nio.charset.StandardCharsets
import org.apache.spark.sql.types._
import org.apache.spark.sql.streaming.Trigger
import spark.implicits._

spark.sparkContext.setLogLevel("ERROR")
spark.conf.set("spark.sql.shuffle.partitions", "2")
spark.conf.set("spark.sql.session.timeZone", "UTC")
val root = Files.createTempDirectory("stream-choice-lab").toString
val input = java.nio.file.Paths.get(root, "input")
Files.createDirectories(input)
val output = root + "/output"
val checkpoint = root + "/checkpoint"
val schema = StructType(Seq(
  StructField("event_id", LongType, false),
  StructField("shop_id", LongType, false),
  StructField("amount", LongType, false),
  StructField("event_time", TimestampType, false)
))
def put(name: String, rows: String): Unit = {
  Files.write(input.resolve(name), rows.getBytes(StandardCharsets.UTF_8))
}
def runOnce(): Unit = {
  val events = spark.readStream.schema(schema)
    .option("timestampFormat", "yyyy-MM-dd HH:mm:ss").csv(input.toString)
    .withWatermark("event_time", "5 seconds")
    .dropDuplicates("event_id", "event_time")
  val q = events.writeStream.format("parquet").outputMode("append")
    .option("checkpointLocation", checkpoint)
    .trigger(Trigger.Once()).start(output)
  q.awaitTermination()
}
def ids(): Seq[Long] = spark.read.parquet(output)
  .select("event_id").as[Long].collect().toSeq.sorted
put("a.csv", "1,10,100,2021-03-23 00:00:00\n" +
  "1,10,100,2021-03-23 00:00:00\n2,20,200,2021-03-23 00:00:01\n")
runOnce()
assert(ids() == Seq(1L, 2L))
println("FIRST=" + ids().mkString(","))
runOnce()
assert(ids() == Seq(1L, 2L))
println("RESTART=" + ids().mkString(","))
put("b.csv", "2,20,200,2021-03-23 00:00:01\n" +
  "3,30,300,2021-03-23 00:00:02\n")
runOnce()
assert(ids() == Seq(1L, 2L, 3L))
println("NEXT=" + ids().mkString(","))
```

```bash
/opt/spark/bin/spark-shell --master 'local[2]' \
  --conf spark.ui.enabled=false -i streaming.scala < /dev/null
```

容器中的重启验证未在实验限时内完成，状态恢复结果仍未确认。本地测试环境预期输出是确定性的事件标识集合，文件数量与临时目录名称不参与断言。

```text
FIRST=1,2
RESTART=1,2
NEXT=1,2,3
```

首轮同文件中的重复记录被状态去重，再次启动没有新文件，不应增加结果。新增文件后，旧事件再次出现，恢复的状态仍能识别它。这里的水位线尚未清理对应状态，不能据此承诺任意久远的重复事件都会被消除。

文件必须完整写好再让查询发现，持续覆盖同名源文件会破坏可重放约定。读取结果时保留 `_spark_metadata`，不能把任意目录中的所有物理文件当成已提交结果。这个测试没有注入崩溃、Kafka 事务失效或节点丢失，正常重启的结论不应扩大。

## 选型要包含失败恢复预算

秒级到分钟级指标、较简单的 SQL 状态操作和成熟的 Spark 调度体系，可以优先评估 Structured Streaming。需要精细的迟到分流、复杂事件处理与持续流水线时，Flink 更方便表达。两者都需要先验证源、状态与 sink，而非仅跑一段内存计算。

状态过大时，延长 checkpoint 间隔能减轻存储压力，却增加故障回放和事务可见延迟。需要同时测正常处理、快照耗时、恢复读取与追赶积压，不能只测稳态吞吐。输入日志保留期还必须长于最坏停机和恢复时间，否则缺失位点无法靠调参补回。

发版先从隔离输入和影子输出恢复，验证状态 schema、时间语义与旧结果一致。Spark 修改状态操作或分区布局时不要复用原 checkpoint；Flink 改状态名称、序列化或最大并行度也需要迁移验证。回退应保留旧程序、快照和源数据，避免新版本清理了旧状态后才发现无法恢复。

运维成本还包括独立集群、监控和输出补偿。没有严格延迟需求时，不必为了逐条执行迁移成熟任务；已有框架不能表达重要的状态与迟到语义时，也不应只为了复用集群继续堆补丁。选型验收同时记录恢复时间、结果正确性与稳态吞吐，并据此核对延迟、状态和输出协议要求。

## 参考文档

- [Apache Flink 1.12 Documentation — Stateful Stream Processing](https://nightlies.apache.org/flink/flink-docs-release-1.12/concepts/stateful-stream-processing.html)
- [Apache Flink 1.12 Documentation — Checkpoints](https://nightlies.apache.org/flink/flink-docs-release-1.12/ops/state/checkpoints.html)
- [An Overview of End-to-End Exactly-Once Processing in Apache Flink](https://flink.apache.org/2018/02/28/an-overview-of-end-to-end-exactly-once-processing-in-apache-flink-with-apache-kafka-too/)
- [Structured Streaming Programming Guide — Spark 3.1.1 Documentation](https://archive.apache.org/dist/spark/docs/3.1.1/structured-streaming-programming-guide.html)
- [Event time processing in Apache Spark and Apache Flink (codecentric Blog)](https://www.codecentric.de/en/knowledge-hub/blog/event-time-processing-apache-spark-apache-flink)
