---
title: "JVM 垃圾回收器：G1 与 ZGC 的差异"
date: 2020-10-24 20:28:00
description: "对比 G1 的分区回收与停顿预测、ZGC 的染色指针与读屏障机制，结合 JDK 11/15 的启动参数和日志分析，说明不同堆规模与延迟目标下的选型边界和调参误区。"
categories:
  - 后端开发
tags:
  - JVM
  - GC
cover: /img/covers/jvm-gc-g1-vs-zgc.svg
---

把 `-XX:MaxGCPauseMillis` 从默认的 200ms 压到 50ms，并不一定能让服务更稳：G1 为了守住更小的停顿目标，每次 Young GC 只能挑更少的 Region，回收频率上升，CPU 花在 GC 上的时间变多，遇到存活对象多或者分配速率高的时候，照样会出现 `Pause Full (Evacuation Failure)` 或者 `to-space exhausted`。要判断该调什么、该不该换收集器，得先弄清 G1 怎么划分内存、怎么预测停顿，以及 ZGC 用染色指针和读屏障换来了什么。

<!-- more -->

## G1：分区、记忆集与停顿预测

G1 把整个堆分成大约 2048 个大小相等的 Region（1MB 到 32MB，2 的幂），每个 Region 根据当时的角色动态作为 Eden、Survivor 或 Old，不再是物理上连续的新生代和老年代。一个对象如果大于或等于 Region 大小的一半，就会占用一个或多个连续的 Humongous Region；这种大对象分配在老年代区域，回收时机不跟着普通 Young GC 走。大对象分配还会在每次分配时检查 IHOP 阈值，可能提前触发并发标记周期，频繁分配大数组、大字符串时很容易拖出 Full GC。

G1 的 Young GC 会暂停应用线程（STW），把存活对象复制到空闲 Region；如果找不到足够空闲 Region，就会发生 Evacuation Failure，日志里出现 `to-space exhausted`，随后往往退化成 Full GC。老年代占用升到 IHOP 阈值后，G1 启动并发标记：使用 SATB（Snapshot-At-The-Beginning）写屏障记录并发期间的引用变化，避免漏标；标记完成后进入 Mixed GC，按“垃圾最多优先”的顺序挑选老年代 Region 回收。为了只扫描被回收 Region 的引用，G1 用卡表和记忆集（Remembered Set）记录跨 Region 的引用关系，这也带来了额外的内存和写屏障开销。较新的 JDK 中 IHOP 会按历史数据自适应计算，可以用 `-XX:-G1UseAdaptiveIHOP` 关掉自适应，再用 `-XX:InitiatingHeapOccupancyPercent` 手动指定；JDK 8 则固定从 45% 起步。

`MaxGCPauseMillis` 是软目标不是硬承诺。G1 的停顿预测模型会根据历史数据估算本次能回收多少个 Region，从而把停顿控制在目标附近。把目标设得过低，G1 每次只能处理很少的 Region，回收频率上升，CPU 花在 GC 上的时间更多；如果存活对象本来就多、或者分配速度太快，再保守的目标也拦不住 Full GC。实践上保留默认 200ms 或按业务定一个合理值，然后通过 GC 日志判断瓶颈在分配速率、老年代占用还是大对象，而不是反复压小目标。另外可以留出 `-XX:G1ReservePercent`（默认 10%）的保留空间，降低把存活对象复制过去时找不到空 Region 的概率。

```bash
# JDK 8：日志参数还是旧的 PrintGCDetails
java -Xms8g -Xmx8g -XX:+UseG1GC -XX:MaxGCPauseMillis=200 \
  -XX:+PrintGCDetails -XX:+PrintGCDateStamps -Xloggc:/var/log/app/gc.log \
  -jar app.jar

# JDK 11：统一日志，打开 GC 与 Humongous 分配信息
java -Xms8g -Xmx8g -XX:+UseG1GC -XX:MaxGCPauseMillis=200 \
  -Xlog:gc*,gc+humongous=debug,gc+heap=info:file=/var/log/app/gc.log:time,uptime,level,tags:filecount=5,filesize=50m \
  -jar app.jar
```

看 G1 日志时重点找三类信号：`Pause Young (Normal)` 和 `Pause Young (Mixed)` 的频率与耗时、`Pause Full` 前的触发原因、以及 `to-space exhausted`。一旦出现后两者，通常不是调小停顿目标能解决的，而是堆余量不足或短时间内晋升/大对象分配过多，需要先给足堆空间、优化对象生命周期，或者调大 `G1HeapRegionSize` 让大对象不再成为 Humongous。还要留意 Full GC 本身的代价：JDK 10 之前 G1 的 Full GC 是单线程 mark-sweep-compact，JDK 10 起才并行化（JEP 307）；在 JDK 8 上出现 Full GC，停顿往往是秒级而不是百毫秒级。

## ZGC：染色指针与读屏障

ZGC 从设计目标上就走另一条路：把停顿压到 10ms 以内，并且停顿时间基本不随堆大小增长，适合几十 GB 甚至更大的堆。它在 JDK 11 作为实验特性引入（JEP 333），当时只支持 Linux/x64，最大堆 4TB；JDK 14 开始支持 macOS 和 Windows，JDK 15（2020 年 9 月）转为正式产品特性（JEP 377），同时把最大堆提升到 16TB。它在当时的版本没有分代，整个堆作为一次回收周期处理。

ZGC 最核心的设计是染色指针（Colored Pointer）：64 位对象引用里划出 4 位作为元数据，标记对象的回收状态（Marked0、Marked1、Remapped、Finalizable），剩下的位表示对象地址。这样 GC 不需要在对象头里额外维护标记，也能通过指针本身判断对象是否已被标记或搬移。代价是不能使用压缩指针（Compressed Oops），需要 64 位寻址；同一块物理堆还要映射到多个虚拟地址视图，用来区分不同颜色，因此堆的虚拟地址空间占用远比实际堆大。

因为对象地址可能在并发标记和并发搬迁阶段变化，ZGC 在读取引用时加了读屏障（Load Barrier）：线程拿到引用后检查指针颜色，如果指向的是旧地址，就触发慢路径，在转发信息表里找到新地址、修正引用（自愈），必要时顺便完成标记。停顿只发生在根扫描等很短的阶段，绝大部分标记、搬迁都是并发的，所以堆再大，STW 停顿也只是毫秒级。反过来，读屏障作用在每一次引用读取上，吞吐量通常低于 G1 和 Parallel GC；如果业务分配速度超过并发回收速度，线程会遇到分配停顿（Allocation Stall），此时虽然 GC 停顿很短，接口延迟照样会抖。理解这一点很重要：ZGC 优化的是 GC 停顿，不是消除所有延迟抖动。

```bash
# JDK 11：ZGC 是实验特性，需要显式解锁，且当时只支持 Linux/x64
java -Xms16g -Xmx16g -XX:+UnlockExperimentalVMOptions -XX:+UseZGC \
  -Xlog:gc*:file=/var/log/app/zgc.log:time,uptime:filecount=3,filesize=50m \
  -jar app.jar

# JDK 15 起 ZGC 转正，不再需要 UnlockExperimentalVMOptions
java -Xms16g -Xmx16g -XX:+UseZGC -Xlog:gc*:file=/var/log/app/zgc.log \
  -jar app.jar
```

## 适用场景与选型判断

| 维度 | G1 | ZGC（2020 年版本） |
| --- | --- | --- |
| 堆布局 | 等大 Region，分代 | 分页，无分代 |
| 停顿目标 | 软目标，默认 200ms | 通常控制在 10ms 内，与堆大小关系小 |
| 吞吐与开销 | 吞吐较高，依赖记忆集 | 读屏障有吞吐成本，内存/地址空间开销更高 |
| Full GC | 退化为全堆压缩，JDK 10 起并行 | 并发回收跟不上时出现 Allocation Stall |
| 成熟度 | JDK 9 起默认，生产广泛使用 | JDK 15 转正，实践较少 |
| 主要调参 | MaxGCPauseMillis、IHOP、Region 大小、G1ReservePercent | 堆容量与并发线程，无停顿时间目标参数 |

判断可以分层：8G 到 32G 堆、延迟目标在几十到几百毫秒的常规后端服务，G1 足够，别为了“最新”切 ZGC；堆特别大，或者应用对尾延迟极其敏感且 CPU 有余量，可以在 JDK 15 上认真评估 ZGC，先灰度再全量。真正要追求极低停顿又不想承担 ZGC 的吞吐代价，也可以考虑把大堆拆小、用更多实例分担，而不是把所有内存塞进一个 JVM。JDK 11 上的 ZGC 还是实验特性，除非已经在用 JDK 15，否则不建议直接上生产。

## 常见的坑

- **把 `MaxGCPauseMillis` 当保证**：它只影响 G1 选择回收哪些 Region，不能突破堆容量和存活对象数量的物理限制。
- **忽略 Humongous 对象**：大数组、超大字符串（常见于一次性拼装大报文、本地缓存大对象）会直接进 Humongous Region。用 `-Xlog:gc+heap=info` 看 `Humongous regions` 的数量，从代码上拆分或复用缓冲，比事后调 Region 更有效。
- **`System.gc()` 和直接内存**：代码或依赖显式调用 `System.gc()`，在 G1 默认配置下会触发 Full GC；早期 NIO 直接内存分配也可能触发这种调用。确认来源后考虑 `-XX:+ExplicitGCInvokesConcurrent`（让显式 GC 走并发周期）或从根本上移除显式调用。
- **容器里 GC 线程过多**：JVM 按可见 CPU 数决定并行 GC 线程，容器如果没正确感知 CPU 配额，可能在 4 核的配额里按宿主机 64 核起线程，随后被 cgroup 限流。JDK 10 起 `UseContainerSupport` 默认开启，JDK 8u191 之后也回移了这个能力，确认它生效，必要时设置 `-XX:ActiveProcessorCount` 或显式限制 GC 线程数。
- **只看 GC 日志就下结论**：接口 P99 抖动不一定来自 GC，安全点（Safepoint）停顿、CPU 限流、锁竞争都会造成类似现象。结合 `-Xlog:safepoint` 和线程栈一起看，才能判断是否真的该换回收器。

```bash
# 查看 JVM 最终生效的 GC 相关参数（示例，JDK 11）
java -XX:+PrintFlagsFinal -version | grep -E 'UseG1GC|UseZGC|MaxGCPauseMillis|G1HeapRegionSize'
```

调 GC 的顺序应该是先观测、再定位分配模式和停顿来源，最后才动参数或换回收器。G1 和 ZGC 不是新旧替代关系，而是吞吐、延迟、内存开销之间的不同取舍。

## 参考文档

- [Java 15 Garbage Collection Tuning Guide — Garbage-First (G1) Garbage Collector Tuning](https://docs.oracle.com/en/java/javase/15/gctuning/garbage-first-garbage-collector-tuning.html)
- [Java 15 Garbage Collection Tuning Guide — The Z Garbage Collector](https://docs.oracle.com/en/java/javase/15/gctuning/z-garbage-collector.html)
- [JEP 333: ZGC: A Scalable Low-Latency Garbage Collector (Experimental)](https://openjdk.org/jeps/333)
- [JEP 377: ZGC: A Scalable Low-Latency Garbage Collector (Production)](https://openjdk.org/jeps/377)
- [Java's new Z Garbage Collector (ZGC) is very exciting](https://www.opsian.com/blog/javas-new-zgc-is-very-exciting/)
