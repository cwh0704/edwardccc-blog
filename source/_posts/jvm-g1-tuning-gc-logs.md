---
title: "JVM GC 调优实战：G1 参数与日志分析"
date: 2023-02-17 22:20:00
description: "从统一 GC 日志字段入手，结合本地示例分析 G1 的停顿、吞吐与晋升失败，讲清停顿目标、Region 大小和对象分配的调优取舍。"
categories:
  - 后端开发
tags:
  - JVM
  - GC
cover: /img/covers/jvm-g1-tuning-gc-logs.svg
---

一次排查里，服务监控每隔几分钟就出现一次几百毫秒的响应尖刺，业务代码没改、数据库也正常，最后把 GC 日志拉出来才发现，每次尖刺都对应一次 `Pause Full (Evacuation Failure)`。当时堆只用了八成左右，看上去离 OOM 还很远，但 G1 在回收时找不到足够连续的空闲 Region 存放存活对象，只能退化成整堆整理的 Full GC。

这类问题靠看监控曲线是猜不出来的，必须把日志里的停顿类型、停顿时间和堆变化量拆开看。下面按“先统一日志，再读日志，最后动参数和分配”的顺序整理我后来一直在用的方法。

<!-- more -->

## 先统一 GC 日志格式

JDK 9 之后 `-XX:+PrintGCDetails` 那套参数已经被移除，JDK 11/17 统一使用 `-Xlog`。线上排查时信息要够，但不能把每次分配的明细都打进生产日志，否则日志本身会成为问题：

```bash
java -Xms2g -Xmx2g \
  -Xlog:gc*,gc+heap=debug,gc+age=trace:file=logs/gc.log:time,uptime,level,tags:filecount=10,filesize=50m \
  -XX:+HeapDumpOnOutOfMemoryError -XX:HeapDumpPath=logs/heap.hprof \
  -jar order-service.jar
```

这里几个 tag 各有用途：`gc` 记录每次停顿的类型和耗时；`gc+heap` 给出回收前后的堆占用；`gc+age=trace` 能看对象年龄分布，用来判断晋升速率；`time,uptime` 方便和时间戳对齐监控。日志按 50MB 滚动 10 个文件，保留足够现场又不会撑爆磁盘。

统一格式后的日志大致是这样：

```text
[2023-02-15T10:12:03.412+0800][12345.678s][info][gc] GC(128) Pause Young (Normal) (G1 Evacuation Pause) 512M->186M(1024M) 18.442ms
[2023-02-15T10:12:41.007+0800][12383.273s][info][gc] GC(129) Pause Young (Concurrent Start) (G1 Humongous Allocation) 520M->210M(1024M) 42.117ms
[2023-02-15T10:13:08.900+0800][12410.166s][info][gc] GC(130) Pause Remark 640M->640M(1024M) 6.021ms
[2023-02-15T10:13:08.955+0800][12410.221s][info][gc] GC(131) Pause Cleanup 640M->640M(1024M) 0.412ms
[2023-02-15T10:13:09.300+0800][12410.566s][info][gc] GC(132) Pause Full (Evacuation Failure) 1012M->680M(1024M) 812.334ms
```

注意 `GC(129)` 括号里的 `Concurrent Start` 和 `Humongous Allocation`：前者说明这次 Young GC 顺带触发了并发标记周期，后者直接指出了诱因是大对象分配。一行日志里其实已经藏了答案。

## G1 的三个核心参数到底控制什么

G1 把堆切成大小相等的 Region，每轮优先回收垃圾最多的 Region，并用停顿时间目标来倒推这次能回收多少个 Region。理解这一点之后，参数就好解释了。

- `-XX:MaxGCPauseMillis`：软目标，默认 200ms。它不是“保证一定小于这个值”，而是 G1 规划回收集合时的预算。设得太激进，比如 30ms，G1 只能缩小 Young 区、减少每次回收的 Region，结果 Young GC 频率大幅上升，吞吐下降，存活对象来不及晋升就被反复拷贝，反而更容易触发并发周期。
- `-XX:G1HeapRegionSize`：单个 Region 大小，1MB 到 32MB 的 2 的幂，默认约等于堆大小除以 2048。超过 Region 一半大小的对象会进入 Humongous Region，这类对象直接绕过 Young 区，既浪费 Region 空间，又会提前触发并发标记，是停顿抖动的常见来源。
- `-XX:InitiatingHeapOccupancyPercent`：IHOP，默认 45，触发并发标记的堆占用阈值。JDK 17 默认开启自适应 IHOP，会根据历史标记耗时和分配速率动态调整。如果把它硬设得过高，并发标记来不及完成，Mixed GC 还没收起老年代，下一次分配就可能撞上 Evacuation Failure；设得过低则并发标记线程和业务线程抢 CPU。

另外两个常被忽略的老年代参数是 `G1HeapWastePercent`（默认 5，允许浪费的空 Region 比例）和 `G1MixedGCLiveThresholdPercent`（默认 85，存活率超过它的 Region 不参与 Mixed GC）。存活对象很多、碎片化严重时，即使总空闲空间足够，也可能找不到连续空间完成疏散。

## 用日志判断问题出在停顿、吞吐还是晋升

分析 G1 日志时，我会先把停顿分成三类，而不是只看“GC 次数”：

| 日志类型 | 含义 | 关注点 |
| --- | --- | --- |
| Pause Young (Normal) | 常规 Young GC | 间隔、单次耗时、回收前后堆差 |
| Pause Young (Concurrent Start) + Mixed GC | 启动并发标记并清理老年代 | 并发周期是否完成、Mixed GC 次数 |
| Pause Full (Evacuation Failure) | 疏散失败后的整堆回收 | 出现频率、前后存活量、碎片情况 |

如果 Young GC 每 10 秒一次、每次 20ms，总停顿已经占到吞吐的 0.2%，还可以接受；但如果变成每 1 秒一次，单次再短，CPU 也被复制和扫描吃掉了。这时要看两件事：对象分配速率（两次 Young GC 之间的堆增长量除以间隔）和晋升速率（`gc+age=trace` 里每次年龄晋升的字节数）。如果晋升速率明显偏高，说明对象生命周期被拉长了，比如某个本地缓存没有上限，或者一次批量任务构造了大量中间对象。

告警和复盘不需要人工翻大日志，用几行 awk 就能把关键指标拉出来：

```bash
# 统计 Full GC 次数与总耗时（示例日志文件）
awk '/Pause Full/ {
  n++; v = $0; sub(/.* /, "", v); sub(/ms$/, "", v);
  total += v; if (v > max) max = v;
} END { printf "full_gc=%d avg=%.1fms max=%.1fms\n", n, total/n, max }' logs/gc.log

# 找出所有超过 200ms 的停顿
grep -E "Pause (Young|Full)" logs/gc.log | awk '{
  for (i = 1; i <= NF; i++)
    if ($i ~ /ms$/) { v = $i; sub(/ms$/, "", v); if (v + 0 > 200) print; }
}'
```

看到 `Evacuation Failure`，优先怀疑三件事：Humongous 对象过多、老年代存活率高且碎片化、并发标记赶不上分配速度。日志里 `Pause Remark` 前后通常能对应一次并发周期的起止，拿它和 `Concurrent Start` 的时间点比较，就能判断周期是否正常走完。

## 参数调整与对象分配优化

调 G1 之前，先确认真正目标是低延迟还是高吞吐。追求延迟时可以接受年轻代小一点，但目标不能低到让回收频繁发生；追求吞吐时，G1 本身就不是最优选择，Parallel GC 在 Java 17 里依然存在，批处理场景没必要硬上 G1。

参数层面我一般只动下面这些：

```bash
-Xms4g -Xmx4g                     # 固定堆，避免动态扩缩带来的停顿
-XX:MaxGCPauseMillis=150          # 按 SLA 设一个合理软目标，不要低于 50ms
-XX:G1HeapRegionSize=8m           # 大量 2~4MB 大对象时，减少 Humongous
-XX:+UseStringDeduplication       # 字符串重复度高时可开，先对比效果
-XX:NativeMemoryTracking=summary
```

容器环境下还要给堆外留余量：线程栈、Metaspace、直接内存、CodeCache 都不在 `-Xmx` 里，堆直接顶到容器 Limit 容易触发 OOMKilled。经验上给堆留出容器内存的 65% 到 75%，再结合 NMT 看实际占用，而不是拍脑袋。

对象分配上的收益往往比调参数更大。本地写一段简单的分配示例，用 4MB Region 跑一下就能复现 Humongous 分配：

```java
// 4MB 的 Region 下，超过 2MB 的数组会直接进入 Humongous Region
public void buildPayload() {
    byte[] buffer = new byte[3 * 1024 * 1024]; // 3MB
    for (int i = 0; i < buffer.length; i += 4096) {
        buffer[i] = 1;
    }
    // 用完立刻丢弃，但拷贝、拆分时可以改成流式处理或复用缓冲区
}
```

线上很多大对象来自序列化：一次性把整个列表序列化成一个大 JSON 字符串、一次性查出全量结果、日志里拼接超长报文。改成流式写出、分页查询或限制日志截断长度之后，Humongous Allocation 基本就消失了。其次是有界缓存，任何以业务主键做 key 的 Map 都应该设置容量上限和过期时间，否则它迟早变成老年代里回收不掉的那批对象。

最后，调参必须有对照。改完参数后用相同的本地压测流量或灰度实例对比一周的日志：Young GC 间隔、单次最大停顿、Full GC 次数、回收后堆占用四项一起看，单看某一项变好没有意义。我踩过的坑就是只把 `MaxGCPauseMillis` 从 200 调到 50，单次停顿确实短了，但 Young GC 次数翻了几倍，接口整体吞吐掉了两成，最后又调了回去。
