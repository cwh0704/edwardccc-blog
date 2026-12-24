---
title: "JVM GC 调优实战：G1 参数与日志分析"
date: 2023-02-17 22:20:00
description: "从统一 GC 日志字段入手，结合示例分析 G1 的停顿、吞吐与疏散失败，讲清停顿目标、Region 大小、IHOP 和对象分配优化的取舍。"
categories:
  - 后端开发
tags:
  - JVM
  - GC
cover: /img/covers/jvm-g1-tuning-gc-logs.svg
---

线上常见到一种情况：服务每隔几分钟出现一次几百毫秒的响应尖刺，业务代码没改、数据库也正常，最后在 GC 日志里发现尖刺对应 `To-space exhausted` 之后的 `Pause Full (G1 Compaction Pause)`。堆使用率看起来还不到八成，但 G1 在回收时找不到足够的空闲 Region 疏散存活对象，只能退化成整堆整理的 Full GC。这类问题只看监控曲线猜不出来，需要把日志里的停顿类型、停顿时间和回收前后的堆占用拆开看。

<!-- more -->

## 先统一 GC 日志格式

JDK 9 起 HotSpot 改用统一日志框架，旧的 `-XX:+PrintGCDetails` 等参数被废弃并在后续版本移除，JDK 11/17 上排查统一写 `-Xlog`。日志信息要够，但别把每次分配的明细都打进生产日志：

```bash
java -Xms1g -Xmx1g \
  -Xlog:gc*,gc+heap=debug,gc+age=trace:file=logs/gc.log:time,uptime,level,tags:filecount=10,filesize=50m \
  -XX:+HeapDumpOnOutOfMemoryError -XX:HeapDumpPath=logs/heap.hprof \
  -jar order-service.jar
```

几个 tag 各有用途：`gc` 记录停顿类型和耗时；`gc+heap` 给出回收前后的堆占用，能看到 Humongous Region 数量；`gc+age=trace` 看对象年龄分布，用于判断晋升速率；`time,uptime` 方便和监控对齐。想看 IHOP 决策可以再加 `gc+ihop=debug`。日志按 50MB 滚动 10 个文件，保留足够现场又不会撑爆磁盘。

统一格式后的日志大致是这样：

```text
[2023-02-15T10:12:03.412+0800][12345.678s][info][gc] GC(128) Pause Young (Normal) (G1 Evacuation Pause) 512M->186M(1024M) 18.442ms
[2023-02-15T10:12:41.007+0800][12383.273s][info][gc] GC(129) Pause Young (Concurrent Start) (G1 Humongous Allocation) 520M->210M(1024M) 42.117ms
[2023-02-15T10:13:08.900+0800][12410.166s][info][gc] GC(130) Pause Remark 640M->640M(1024M) 6.021ms
[2023-02-15T10:13:08.955+0800][12410.221s][info][gc] GC(130) Pause Cleanup 640M->640M(1024M) 0.412ms
[2023-02-15T10:13:09.115+0800][12410.381s][info][gc] GC(131) To-space exhausted
[2023-02-15T10:13:09.120+0800][12410.386s][info][gc] GC(131) Pause Young (Mixed) (G1 Evacuation Pause) 1008M->1004M(1024M) 95.310ms
[2023-02-15T10:13:09.300+0800][12410.566s][info][gc] GC(132) Pause Full (G1 Compaction Pause) 1004M->680M(1024M) 812.334ms
```

`GC(129)` 括号里的 `Concurrent Start` 说明这次 Young GC 顺带触发了并发标记周期，`G1 Humongous Allocation` 直接指出诱因是大对象分配；后面 `GC(131)` 的 `To-space exhausted` 和紧接着的 `Pause Full (G1 Compaction Pause)` 说明疏散失败后退化成了整堆压缩。JDK 17 上疏散失败通常是先打 `To-space exhausted`，再打 Full GC 停顿；不同版本文案略有差异，判断时看停顿类型和前后堆占用，不要只搜 `Full GC`。

## MaxGCPauseMillis、RegionSize 与 IHOP

G1 把堆切成大小相等的 Region，每轮优先回收垃圾最多的 Region，并用停顿时间目标来倒推这次能回收多少个 Region。理解这一点之后，参数就好解释了。

- `-XX:MaxGCPauseMillis`：软目标，默认 200ms。它表示 G1 规划回收集合时的预算，并不保证一定小于这个值。设得太激进，比如 30ms，G1 只能缩小 Young 区、减少每次回收的 Region，Young GC 频率大幅上升，存活对象来不及晋升就被反复拷贝，反而更容易触发并发周期。
- `-XX:G1HeapRegionSize`：单个 Region 大小，JDK 17 下是 1MB 到 32MB 的 2 的幂，默认按最大堆除以 2048 估算，上限 32MB；比如 4GB 堆默认 2MB、8GB 堆默认 4MB。大小达到 Region 一半及以上的对象会进入 Humongous Region，按连续 Region 分配且占用老年代，既浪费尾部空间，又可能在分配时提前触发并发标记。
- `-XX:InitiatingHeapOccupancyPercent`：IHOP，默认 45，老年代占用达到该比例时触发并发标记。自适应 IHOP 在 JDK 9 起就默认开启（`G1UseAdaptiveIHOP`）；开启时 45 只是初始值，G1 会根据历史并发标记耗时和分配速率动态调整。硬设过高会让并发标记赶不上，Mixed GC 还没收起老年代就撞上疏散失败；设得过低则并发标记线程和业务线程抢 CPU。关闭自适应（`-XX:-G1UseAdaptiveIHOP`）后，这个参数才是固定阈值。

另外几个老年代参数常被忽略：`G1HeapWastePercent`（默认 5，允许回收候选集中未被回收的空间比例）和 `G1MixedGCLiveThresholdPercent`（默认 85，存活率超过它的 Region 不参与 Mixed GC）。`G1ReservePercent` 默认 10，是疏散预留的空闲堆比例，调大能降低疏散失败概率，代价是可用堆变小。

## 用日志判断问题出在停顿、吞吐还是晋升

分析 G1 日志时，先把停顿分成几类，而不是只看“GC 次数”：

| 日志类型 | 含义 | 关注点 |
| --- | --- | --- |
| Pause Young (Normal) | 常规 Young GC | 间隔、单次耗时、回收前后堆差 |
| Pause Young (Concurrent Start) + Pause Remark/Cleanup、Pause Young (Mixed) | 启动并发标记、完成标记并清理老年代 | 并发周期是否完成、Mixed GC 次数与耗时 |
| To-space exhausted + Pause Full (G1 Compaction Pause) | 疏散失败后的整堆回收 | 出现频率、前后存活量、Humongous 数量 |

如果 Young GC 每 10 秒一次、每次 20ms，还可以接受；如果变成每 1 秒一次，单次再短，CPU 也被复制和扫描吃掉了。这时要看两件事：对象分配速率（两次 Young GC 之间的堆增长量除以间隔）和晋升速率（`gc+age=trace` 里每次年龄晋升的字节数）。晋升速率明显偏高，说明对象生命周期被拉长了，比如本地缓存没有上限，或者批量任务构造了大量中间对象。

告警和复盘不需要人工翻大日志，用几行 awk 就能把关键指标拉出来：

```bash
# 统计 Full GC 次数与耗时（过滤 gc,start 行，只统计带 ms 耗时的汇总行）
awk '/Pause Full/ && !/gc,start/ && $NF ~ /ms$/ {
  n++; v = $NF; sub(/ms$/, "", v); v += 0;
  total += v; if (v > max) max = v;
} END {
  if (n > 0) printf "full_gc=%d avg=%.1fms max=%.1fms\n", n, total/n, max;
  else print "full_gc=0"
}' logs/gc.log

# 找出所有超过 200ms 的停顿
grep -E "Pause (Young|Full)" logs/gc.log | awk '{
  for (i = 1; i <= NF; i++)
    if ($i ~ /ms$/) { v = $i; sub(/ms$/, "", v); if (v + 0 > 200) print; }
}'
```

看到 `To-space exhausted`，优先怀疑三件事：Humongous 对象过多、老年代存活率高且碎片化、并发标记赶不上分配速度。`Pause Remark`、`Pause Cleanup` 和 `Concurrent Start` 的时间点能帮助判断并发周期是否正常走完；同时用 `jstat -gcutil <pid> 1000` 和 `jcmd <pid> GC.heap_info` 快速核对各区占比。

## 参数调整与对象分配优化

调 G1 之前，先确认目标是低延迟还是高吞吐。追求吞吐时，G1 本身就不是最优选择，Parallel GC 在 Java 17 里依然存在，批处理场景没必要硬上 G1。G1 从 JDK 9 起就是默认收集器，不需要再写 `-XX:+UseG1GC`。

参数层面一般只动这几项：

```bash
-Xms4g -Xmx4g                     # 固定堆，避免动态扩缩带来的停顿
-XX:MaxGCPauseMillis=150          # 按 SLA 设软目标，不要低于 50ms
-XX:G1HeapRegionSize=8m           # 大量 2~4MB 大对象时，减少 Humongous
-XX:G1ReservePercent=15           # 疏散失败频繁时提高预留，代价是可用堆变小
-XX:+UseStringDeduplication       # 字符串重复度高时可开，开启后先对比 CPU 与内存
-XX:NativeMemoryTracking=summary
```

容器环境下还要给堆外留余量：线程栈、Metaspace、直接内存、CodeCache 都不在 `-Xmx` 里，堆直接顶到容器 Limit 容易触发 OOMKilled。JDK 10 起 JVM 默认支持容器感知，但 `MaxRAMPercentage` 默认只有 25%，不能指望不配参数就自动用满容器内存；可以显式设置 `-Xmx`，或用 `-XX:MaxRAMPercentage=70`，再用 `jcmd <pid> VM.native_memory summary.diff` 核对实际占用。经验上给堆留出容器内存的 65% 到 75%。

对象分配上的收益往往比调参数更大。用 4MB Region 跑一段简单示例就能复现 Humongous 分配：

```java
// 4MB 的 Region 下，达到 2MB（Region 的一半）及以上的数组会进入 Humongous Region
public void buildPayload() {
    byte[] buffer = new byte[3 * 1024 * 1024]; // 3MB
    for (int i = 0; i < buffer.length; i += 4096) {
        buffer[i] = 1;
    }
    // 用完即弃，但大数组会独占连续 Region；能流式处理或复用缓冲区就别反复分配
}
```

线上很多大对象来自序列化：一次性把列表序列化成大 JSON、一次性查出全量结果、日志里拼接超长报文。改成流式写出、分页查询或截断日志后，Humongous Allocation 基本就消失了。把 Region 调大也能让原有的 3MB 数组不再算 Humongous，但 Region 变大后回收粒度变粗，停顿目标更难控制，要一起权衡。另外是检查无界缓存，任何以业务主键做 key 的 Map 都应该设置容量上限和过期时间，否则它迟早变成老年代里回收不掉的那批对象。

## 改完参数后怎么对比验证

调参必须有对照。改完参数后用相同的压测流量或灰度实例对比一周日志：Young GC 间隔、最大停顿、Full GC 次数、回收后堆占用、分配速率和 CPU 一起看，单看某一项变好没有意义。常见误区是只把 `MaxGCPauseMillis` 从 200 调到 50，单次停顿确实短了，但 Young GC 次数翻了几倍，吞吐掉了两成，最后还得调回去。每次只改一两个参数，先改分配再改 Region，停顿目标放到最后调。

先用日志判断是停顿、吞吐还是疏散失败，再看分配速率和存活对象；能通过减少大对象、修掉无界缓存解决就不要急着改参数。参数只是给 G1 一个目标，存活对象和分配速率才决定实际的上限。

## 参考文档

- [Oracle JDK 17 — Garbage-First Garbage Collector Tuning](https://docs.oracle.com/en/java/javase/17/gctuning/garbage-first-garbage-collector-tuning.html)
- [Oracle JDK 17 — The java Command](https://docs.oracle.com/en/java/javase/17/docs/specs/man/java.html)
- [JEP 158: Unified JVM Logging](https://openjdk.org/jeps/158)
- [JEP 248: Make G1 the Default Garbage Collector](https://openjdk.org/jeps/248)
- [HubSpot Engineering — G1GC Fundamentals: Lessons from Taming Garbage Collection](https://hubspot.engineering/blog/g1gc-fundamentals-lessons-from-taming-garbage-collection/)
