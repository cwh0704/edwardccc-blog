---
title: "大数据入门：HDFS 与 MapReduce"
date: 2020-11-24 23:36:00
description: "从 HDFS 块、副本与 NameNode 读写流程讲起，结合一个 WordCount 示例梳理 split、map、shuffle 与 reduce 全过程，并总结小文件、倾斜和 Combiner 误用等问题。"
categories:
  - 大数据
tags:
  - Hadoop
  - HDFS
  - MapReduce
cover: /img/covers/hadoop-hdfs-mapreduce-basics.svg
---

把 1GB 的日志文件和两个 100KB 的文本文件一起放进 HDFS 跑 WordCount，看到的 map 任务数会是 10 而不是 3：1GB 日志按 128MB 的块被切成 8 个分片，两个小文件各占 1 个分片。这个小实验把块、分片和并行度的关系摆得很清楚，也说明了为什么“文件很多但都不大”反而更让 NameNode 和作业调度难受。

<!-- more -->

## HDFS：块、副本与 NameNode

HDFS 是为大文件、顺序读写、一次写入多次读取设计的分布式文件系统，底层假设机器会经常坏。文件被切成长度固定的块，Hadoop 2.x 和 3.x 默认块大小是 128MB（1.x 是 64MB），每个块默认保存 3 个副本。大块的好处是减少 NameNode 需要管理的元数据对象数量，同时降低客户端寻址开销；代价是最后一个小块只存少量数据时也占一个块，小文件永远不会被合并。

NameNode 管理整个命名空间和块到 DataNode 的映射，全部放在内存里，由 fsimage 快照和 edit log 负责持久化；SecondaryNameNode 实际上是周期性合并 fsimage 和 editlog 的检查点节点，不是热备。生产上要用 Hadoop 2.x 引入的 NameNode HA：Active/Standby 两个 NameNode 通过一组 JournalNode 共享 edit log，配合 ZKFC 做自动故障切换；在 HA 部署里，原来 SecondaryNameNode 的检查点工作由 Standby NameNode 承担，不再单独部署。因为元数据在内存，小文件越多，文件和块对象越多，NameNode 内存压力越大，这也是 HDFS 不适合海量小文件的核心原因。按经验值，每个文件或块对象大约占用 150 字节堆内存，百万级小文件就会让 NameNode 堆明显吃紧。Hadoop 3.0 还引入了纠删码（Erasure Coding），用 RS-6-3 之类的编码把存储开销从 3 副本降到 1.5 倍左右，代价是编码解码消耗 CPU 和网络，且不适合小文件；HDFS 2.x 没有这个能力，只能靠副本数策略。

写文件时，客户端先请求 NameNode 创建文件，NameNode 返回一组 DataNode 组成写入管线（pipeline），客户端把数据切成 packet 依次发给第一个 DataNode，由它转发给下一个，确认沿反方向返回；所有副本写完才报告块完成。期间某个 DataNode 挂掉，管线会重建并继续。读文件时，客户端从 NameNode 取块位置，按网络拓扑距离优先读本机或同机架的副本，并校验 checksum。副本放置也遵循机架感知：第一个副本放在写入端所在节点或随机节点，第二个放在不同机架的节点，第三个放在与第二个同机架的另一节点，这样既防整机宕机，也避免所有读流量压在一个机架交换机上。

```bash
hdfs dfs -mkdir -p /user/example/input
hdfs dfs -put ./access.log /user/example/input/
hdfs dfs -ls /user/example/input
hdfs fsck /user/example/input/access.log -files -blocks -locations
hdfs getconf -confKey dfs.blocksize      # 默认 134217728 字节，即 128MB
```

`fsck` 能看到块数量和实际存放的 DataNode，排查副本缺失或块损坏时很直观；`hdfs getconf` 确认块大小，避免拿理论值硬算分片数。

## MapReduce：从 split 到 shuffle

MapReduce 的数据流可以概括为“分片、映射、洗牌、归约”。输入分片（split）由 InputFormat 计算，默认一个 HDFS 块对应一个 split，但 split 和块是两个概念，可以通过 `mapreduce.input.fileinputformat.split.maxsize` 和 `split.minsize` 调整；每个 split 对应一个 map 任务，RecordReader 把字节流解析成键值对，TextInputFormat 产出的是“行偏移量，行文本”。行记录可能跨分片，LineRecordReader 会多读一点直到行尾，所以分片数和块数并不总是严格一一对应。另一个常被忽略的地方是压缩：gzip 压缩文件不可切分，一个几 GB 的 `.gz` 文件只会生成一个 map 任务，并行度上不来；bzip2 以及带索引的 LZO、ORC、Parquet 等格式可以切分，规划输入文件时要留意压缩方式。

map 输出先写进内存环形缓冲区（默认约 100MB，可用 `mapreduce.task.io.sort.mb` 调整），达到阈值（`mapreduce.map.sort.spill.percent` 默认 0.80）后按 key 排序并溢写到本地磁盘，溢写前可以执行 Combiner 做本地预聚合，再按照 Partitioner 分给对应的 reduce。所有溢写文件最后合并成一个按分区和 key 有序的文件。reduce 端通过 HTTP 从各个 map 任务拉取属于自己分区的数据（pull 模型），归并排序后将相同 key 的值交给一次 `reduce` 调用。理解 shuffle 就能明白：MapReduce 的性能瓶颈通常不在 map 或 reduce 函数本身，而在数据量、序列化、磁盘溢写和网络传输。

下面是最小的 WordCount 核心类，TokenizerMapper 按空白切词，IntSumReducer 累加计数：

```java
public class WordCount {
    public static class TokenizerMapper extends Mapper<Object, Text, Text, IntWritable> {
        private final Text word = new Text();
        private final IntWritable one = new IntWritable(1);

        @Override
        protected void map(Object key, Text value, Context context)
                throws IOException, InterruptedException {
            StringTokenizer itr = new StringTokenizer(value.toString());
            while (itr.hasMoreTokens()) {
                word.set(itr.nextToken());
                context.write(word, one);   // 每次复用 word 对象，框架会立即序列化
            }
        }
    }

    public static class IntSumReducer extends Reducer<Text, IntWritable, Text, IntWritable> {
        private final IntWritable result = new IntWritable();
        @Override
        protected void reduce(Text key, Iterable<IntWritable> values, Context context)
                throws IOException, InterruptedException {
            int sum = 0;
            for (IntWritable val : values) {
                sum += val.get();
            }
            result.set(sum);
            context.write(key, result);
        }
    }
}
```

驱动类里把 Mapper、Combiner、Reducer 和输入输出路径配上，Combiner 可以直接复用 Reducer，因为求和满足交换律和结合律：

```java
Job job = Job.getInstance(new Configuration(), "word count");
job.setJarByClass(WordCount.class);
job.setMapperClass(WordCount.TokenizerMapper.class);
job.setCombinerClass(WordCount.IntSumReducer.class);  // 只对可结合且可交换的操作成立
job.setReducerClass(WordCount.IntSumReducer.class);
job.setNumReduceTasks(4);                              // 默认只有 1 个 reduce，按输出规模设置
job.setOutputKeyClass(Text.class);
job.setOutputValueClass(IntWritable.class);
FileInputFormat.addInputPath(job, new Path("/user/example/input"));
FileOutputFormat.setOutputPath(job, new Path("/user/example/output"));
System.exit(job.waitForCompletion(true) ? 0 : 1);
```

老版本默认 reduce 数是 1，所有数据汇到一个 reduce 不仅慢还容易内存吃紧，作业里最好显式设置；如果只需要清洗过滤、不需要聚合，把 reduce 设为 0 走 map-only 作业，可以完全跳过 shuffle。

## 小文件、数据倾斜与常见的坑

**小文件问题**在 HDFS 和 MapReduce 两个层面都存在：HDFS 里每个文件都占 NameNode 元数据和至少一个块；MapReduce 里每个小文件至少拉起一个 map 任务，任务启动和 JVM 开销远大于处理这几 KB 数据本身。解决办法是在上游合并（日志按时间窗口滚成大文件），或者使用 `CombineFileInputFormat` 把多个小文件合成一个 split，也可以用 SequenceFile、HAR 归档。能合并源头数据就别等查询时再补救。

**数据倾斜**指某个 key 的记录数远多于其他 key，所有 reduce 中有一个明显拖后腿，表现为大部分任务完成、少数任务跑到最后。先用 Counters 和每个 reduce 的输出记录数定位热点 key，再针对性处理：能用 Combiner 先在 map 端聚合的尽量用；自定义 Partitioner 把热点 key 打散到多个 reduce，做两阶段聚合，第一阶段给热点 key 加随机后缀局部聚合，第二阶段去掉后缀汇总；或者对极端倾斜的业务单独拆作业处理。没有通用银弹，先采样看 key 分布最省时间。

几个容易忽略的细节：

- **Combiner 不能乱用**。它可能执行 0 次、1 次或多次，框架不保证；必须满足输出类型与 map 一致、运算可结合可交换。求平均值不能直接把 map 输出丢给 Combiner 做平均，需要改成携带 sum 和 count 的复合结果，在 reduce 再相除。
- **对象复用**。Hadoop 在 map 和 reduce 中会复用传入的 key/value 对象以降低分配开销。如果把 `value` 或 key 存进集合稍后统一处理，必须拷贝一个新对象，否则集合里全是最后一条数据。
- **shuffle 的磁盘与压缩**。map 输出溢写到本地磁盘，磁盘满了或 IO 慢会直接拖垮作业；`mapreduce.map.output.compress=true` 可以压缩 shuffle 数据，再配合 `mapreduce.map.output.compress.codec` 指定编解码器，用 CPU 换网络和磁盘，压缩率高的场景收益明显。
- **推测执行**。`mapreduce.map.speculative` 默认开启，慢节点上的任务会被复制到其他节点执行，缓解长尾；但对有外部副作用的操作要确保幂等，否则同一条记录可能被处理两次。
- **fetch 失败**。日志里反复出现 fetch failure，通常不是单个 reduce 的问题，而是某个 map 节点磁盘或网络异常导致输出取不到，框架重跑 map 后依然失败时要检查节点健康和本地磁盘空间。

到了 2020 年，日常的分析查询大多通过 Hive 或 Spark 提交到 YARN，直接手写 MapReduce 作业的场景已经不多，但 split 怎么切、shuffle 怎么排序落盘、reduce 为什么会拖尾，这些机制在更高层引擎里只是被封装了，并没有消失。先把 HDFS 和 MapReduce 的模型跑通，再排查上层作业慢或倾斜时，心里会有一张清晰的数据流图。

## 参考文档

- [Apache Hadoop 3.2.1 — HDFS Architecture](https://hadoop.apache.org/docs/r3.2.1/hadoop-project-dist/hadoop-hdfs/HdfsDesign.html)
- [Apache Hadoop 3.2.1 — MapReduce Tutorial](https://hadoop.apache.org/docs/r3.2.1/hadoop-mapreduce-client/hadoop-mapreduce-client-core/MapReduceTutorial.html)
- [Apache Hadoop 3.2.1 — HDFS High Availability Using the Quorum Journal Manager](https://hadoop.apache.org/docs/r3.2.1/hadoop-project-dist/hadoop-hdfs/HDFSHighAvailabilityWithQJM.html)
- [Apache Hadoop 3.2.1 — Hadoop Commands Guide](https://hadoop.apache.org/docs/r3.2.1/hadoop-project-dist/hadoop-common/CommandsManual.html)
- [Cloudera Blog — Small Files, Big Foils: Addressing the Associated Metadata and Application Challenges](https://www.cloudera.com/blog/technical/small-files-big-foils-addressing-the-associated-metadata-and-application-challenges.html)
