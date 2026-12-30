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

响应尖刺与 GC 同时出现时，先确认是哪一种停顿。`To-space exhausted` 表示疏散时缺少目标空间，随后可能发生整堆整理；堆使用率没有到百分之百也不能排除它。G1 需要空闲 Region 承接存活对象，单看占用曲线，无法判断并发标记是否赶得上分配。

<!-- more -->

## 先把日志和时间口径统一

JDK 9 引入统一日志，JDK 11 和 17 可以用 `-Xlog` 记录 GC。时间戳用于关联请求和系统监控，运行时长用于计算同一进程内的间隔。日志轮转只限制日志文件，不限制堆转储文件，两个目录都要准备容量与保留策略。

排查需要停顿汇总、堆分区变化和并发标记信息。对象年龄明细适合短时间采样，长期打开会增加日志量。启动参数必须属于所用 JDK，不能把 Java 8 的日志参数和统一日志拼在一起；错误参数可能直接让应用无法启动。

汇总行末尾的耗时代表一次事件，不要把同一个 GC 编号的开始行再次计数。Young、Remark、Cleanup 和 Full 都可能有停顿，标记线程的并发运行时间不等于业务暂停时间。计算暂停占比时，应先区分并发事件与停止应用线程的事件。

同一个 GC 编号可以包含多个阶段日志。`Concurrent Start` 表示本次年轻代回收顺带启动并发标记；`Mixed` 表示回收集合中包含部分老年代 Region。看到 `Pause Full` 应结合原因判断，显式调用 `System.gc()` 和疏散失败不是同一种故障。

## Region、回收集合与停顿目标

### 空间为什么不能只看百分比

G1 把堆划成等大的 Region，年轻代回收要疏散选中区域内的存活对象。老年代需要并发标记估算存活量，再通过混合回收逐批处理候选区域。标记结束不等于老年代已经腾出空间，分配继续增长时，后续混合回收仍可能来不及。

`MaxGCPauseMillis` 默认二百毫秒，是规划回收集合的软目标。更紧的预算可能缩小年轻代并增加回收频率，也可能因固定开销和存活量无法满足。只降低单次停顿，却让回收更频繁，整体吞吐和尾延迟未必改善。

JDK 17 的 Region 大小通常按堆规模选择二的幂，可配置范围为一到三十二兆字节。对象含头部后的大小超过 Region 的一半，会走 Humongous 分配路径。大对象使用连续 Region，末尾空间可能浪费，并直接进入老年代相关的管理路径。

提高 Region 大小能改变大对象分类，但会降低回收粒度。把三兆字节数组从大对象改成普通对象，并没有消除三兆字节分配，也没有证明暂停更短。流式序列化、限制查询批量和减少无界缓存，可以直接减少分配或存活量，应先于参数试验。

### 并发标记与疏散预留

IHOP 默认初始值为百分之四十五，触发依据涉及老年代占用相对堆容量的阈值。自适应 IHOP 默认开启，学习分配速率和标记耗时后会调整阈值；不能把初始值当成长期固定的老年代百分比。关闭自适应后才适合按固定阈值解释。

`G1ReservePercent` 默认百分之十，为疏散保留空间；提高预留会减少可供应用使用的空间。`G1HeapWastePercent` 默认百分之五，剩余候选区域可回收空间相对堆容量过小时可以停止混合回收。老年代区域存活率太高，也可能不被选入混合回收集合。

## 用日志区分三类压力

| 观察到的现象 | 优先检查 | 不足以证明的结论 |
| --- | --- | --- |
| 年轻代回收频繁，回收后明显下降 | 分配速率、年轻代大小、CPU | 频繁就一定是泄漏 |
| 老年代基线持续上升 | 存活对象、缓存上限、标记进度 | 年龄表能直接给出全部晋升量 |
| 疏散失败或整堆回收 | 空闲 Region、大对象、回收原因 | 只提高堆上限就能解决 |

对象年龄表展示幸存者的年龄分布，不能直接当成晋升字节计数。老年代 Region 数量也受大对象与混合回收影响。估算分配和晋升时，需要限定事件类型，并结合回收前后的分区变化；堆占用差值只是近似值，不能替代分配分析工具。

可以用一个统计脚本检查带耗时的 Full 汇总行。这个规则避免计入 `gc,start`，也不会把并发标记时间误算为暂停。它只覆盖当前文件，轮转日志需要按时间顺序合并，并检查是否发生截断。

```bash
awk '/Pause Full/ && !/gc,start/ && $NF ~ /ms$/ {
  n++; v = $NF; sub(/ms$/, "", v); v += 0;
  total += v; if (v > max) max = v;
} END {
  if (n > 0) printf "full_gc=%d avg=%.1fms max=%.1fms\n", n, total/n, max;
  else print "full_gc=0";
}' logs/gc-large.log
```

## 用完整程序验证大对象分类

保存为 `PayloadProbe.java`，在 JDK 17 下运行。静态字段使数组在显式回收时仍然存活，避免编译器和生命周期影响观察。两个进程使用相同的六十四兆字节堆和四兆字节 Region，只改变数组大小。

```java
public class PayloadProbe {
    private static volatile byte[] retained;

    public static void main(String[] args) {
        int kib = Integer.parseInt(args[0]);
        if (kib <= 0 || kib > 8192) throw new IllegalArgumentException("size");
        retained = new byte[kib * 1024];
        for (int i = 0; i < retained.length; i += 4096) retained[i] = 1;
        System.gc();
        System.out.println("payloadKiB=" + kib + " retained=" + retained.length);
    }
}
```

```bash
mkdir -p logs
javac PayloadProbe.java
java -Xms64m -Xmx64m -XX:+UseG1GC -XX:G1HeapRegionSize=4m \
  -Xlog:gc*,gc+heap=debug:file=logs/gc-large.log:uptime,level,tags \
  PayloadProbe 3072
java -Xms64m -Xmx64m -XX:+UseG1GC -XX:G1HeapRegionSize=4m \
  -Xlog:gc*,gc+heap=debug:file=logs/gc-small.log:uptime,level,tags \
  PayloadProbe 1536
for name in large small; do
  printf '%s: ' "$name"
  grep 'Humongous regions:' "logs/gc-$name.log" | cut -d']' -f4-
done
```

本地 JDK 17 容器实际输出的业务行与 Region 字段为：

```text
payloadKiB=3072 retained=3145728
payloadKiB=1536 retained=1572864
large:  GC(0) Humongous regions: 1->1
small:  GC(0) Humongous regions: 0->0
```

这是对象分类实验，不是性能基准。日志中的 Full 由程序主动调用回收产生，不能拿来证明疏散失败。不同补丁版本或运行参数可能出现更多事件，应检查保留数组对应的 Region 变化，不依赖固定的 GC 编号；实际暂停耗时不作为文章的比较结论。

## 调整顺序与回滚标准

参数变更先保留基线，固定请求组成、并发和机器资源，每轮只改一个主要因素。比较暂停分布、暂停总占比、吞吐、CPU、回收后存活量与失败次数。长尾由外部调用造成时，即使 GC 指标改善，请求延迟也可能不变。

大对象明显时先缩小单批与缓冲区，再试 Region；老年代存活量高时先找引用持有者；并发标记赶不上时再检查 IHOP 与 CPU 余量。更早标记会消耗更多并发资源，增加预留会压缩应用空间，两者都需要验证相反方向的副作用。

容器上限还包括线程栈、直接内存、元空间和代码缓存。堆不能顶满容器限额，堆转储与日志也不能无限增长。灰度实例出现更高 CPU、吞吐下降或新的 Full 时，恢复旧参数并保留两组日志；恢复后仍有高存活量，应继续修复对象持有关系，不能把参数回滚当成内存问题已经解决。

空闲 Region 总量足够也不保证大对象能分配。多个连续 Region 的需求与普通疏散的空间需求不同，碎片会影响前者。日志里 Humongous 数量高时，应同时检查单个对象大小、保留时间和连续分配需求，不能只把所有大对象字节数除以堆容量。

停顿还包含根扫描、记忆集处理和存活对象复制。老年代容器反复指向新的年轻代对象，会增加跨 Region 引用相关的记录与扫描工作；即使分配字节数接近，引用结构不同也可能改变停顿组成。阶段日志适合找出哪个环节变长，再决定是否缩减批量或调整数据结构。

标记期间死亡的部分对象可能留到后续周期回收，看到老年代短期抬升不等于永久泄漏。应跨越完整标记和混合回收周期比较基线，同时检查缓存与队列是否仍在增长。只截取一个年轻代停顿前后的堆值，很容易把延迟回收当成存活量上升。

实验重跑时应确认显式回收未被启动参数忽略，否则日志可能不再出现相同事件，需恢复原有实验参数。生产诊断不应添加主动回收代码来复现这组输出，应使用真实流量自然产生的回收事件进行对照，区分主动触发与疏散失败的原因。

## 参考文档

- [Oracle JDK 17 — Garbage-First Garbage Collector Tuning](https://docs.oracle.com/en/java/javase/17/gctuning/garbage-first-garbage-collector-tuning.html)
- [Oracle JDK 17 — The java Command](https://docs.oracle.com/en/java/javase/17/docs/specs/man/java.html)
- [JEP 158: Unified JVM Logging](https://openjdk.org/jeps/158)
- [JEP 248: Make G1 the Default Garbage Collector](https://openjdk.org/jeps/248)
- [HubSpot Engineering — G1GC Fundamentals: Lessons from Taming Garbage Collection](https://hubspot.engineering/blog/g1gc-fundamentals-lessons-from-taming-garbage-collection/)
