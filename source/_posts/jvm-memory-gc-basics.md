---
title: "JVM 内存区域与垃圾回收入门"
date: 2018-01-16 21:50:00
description: "梳理 JVM 运行时数据区、Java 8 中的堆与元空间布局，说明可达性分析、分代回收和常见回收器的工作过程，并结合参数与工具定位内存溢出和频繁 Full GC 问题。"
categories:
  - 后端开发
tags:
  - Java
  - JVM
cover: /img/covers/jvm-memory-gc-basics.svg
---

后台任务服务跑上几天后响应变慢，监控里老年代占用持续走高，Full GC 越来越频繁，每次回收完内存却几乎不下降，这类现象通常指向存活对象持续增长。用 `jmap` 导出一份堆快照，看支配树和到 GC Roots 的引用链，常常能定位到那个只增不删的容器。参数调整前需区分堆、元空间与直接内存，并结合对象分配路径和回收后存活量确定排查范围。

<!-- more -->

## 运行时数据区域

程序计数器是线程私有的，记录当前线程执行字节码的地址，是 JVM 规范中唯一不会发生内存溢出的区域。虚拟机栈同样线程私有，每个方法执行对应一个栈帧，里面保存局部变量表、操作数栈、动态链接和方法返回地址；局部变量表的槽位在编译期确定，`long` 和 `double` 占两个槽。栈深度超过限制抛出 `StackOverflowError`，常见于没有终止条件的递归；栈无法继续扩展时则可能抛内存溢出错误。

本地方法栈服务 native 方法，HotSpot 中它与虚拟机栈合并实现。

堆是所有线程共享的区域，几乎全部对象实例和数组都在这里分配。Java 8 的堆按分代划分，新生代包含 Eden 和两个 Survivor，默认 `SurvivorRatio=8`，即 Eden 与单个 Survivor 的比例为 8:1，整体默认是 8:1:1；老年代存放长期存活对象和大对象，默认 `NewRatio=2` 表示老年代与新生代比例为 2:1。

方法区是规范里的概念，用来存放类元信息、运行时常量池等；Java 8 移除了 HotSpot 的永久代，改用本地内存的 Metaspace，字符串常量池则在 Java 7 就已经移入堆中。每个线程还会通过 NIO 的 `DirectByteBuffer` 使用直接内存，它不受堆大小限制，由 `-XX:MaxDirectMemorySize` 约束，未显式设置时默认与 `-Xmx` 相同，泄漏时同样会抛内存溢出。

对象被 `new` 出来后，JVM 先做类加载检查，再在 Eden 分配内存。分配方式取决于堆是否规整：有压缩整理的收集器用指针碰撞，否则用空闲列表；为了减少多线程竞争，每个线程有 TLAB 优先在本地缓冲区分配。对象内存布局包含对象头（Mark Word、类型指针，数组额外记录长度）、实例数据和对齐填充。如果对象只在方法内使用且没有逃逸，即时编译器还可能通过逃逸分析和标量替换消除堆分配，这是“对象都在堆上”说法的一个例外。

## 可达性分析与分代回收

判断对象是否可回收使用可达性分析，从 GC Roots 出发不可达的对象才可能被回收。GC Roots 包括虚拟机栈局部变量表里的引用、方法区静态属性和常量引用、本地方法栈的 JNI 引用等。引用计数法无法处理循环引用，主流 JVM 都没有采用。

Java 把引用分为强、软、弱、虚四类：软引用可在内存不足时被清除；GC 判定对象为弱可达时才清除弱引用，对象仍强可达时不会仅因发生 GC 就被回收。`ThreadLocalMap` 的 key 是弱引用、value 是强引用，线程池线程长期复用而不调用 `remove()` 时可能保留 value。虚引用配合引用队列用于跟踪回收与资源清理，常见于直接内存管理。

回收算法各有取舍。标记清除不移动对象，会产生内存碎片；复制算法把存活对象复制到另一半空间，适合存活率低的新生代；标记整理在清除后把对象向一端移动，减少碎片但移动成本高，适合老年代。新生代对象大多朝生夕死，于是分成 Eden 和两块 Survivor，每次 Minor GC 把 Eden 和当前使用的 Survivor 中的存活对象复制到另一块，年龄加一。

`-XX:MaxTenuringThreshold` 控制晋升年龄上限，Parallel 收集器默认 15，CMS 默认 6；实际晋升还受动态年龄判定影响，如果某年龄的对象在 Survivor 中占比超过 `-XX:TargetSurvivorRatio`（默认 50%），这个年龄及以上的对象会提前晋升。

特别大的对象可以用 `-XX:PretenureSizeThreshold` 控制直接进入老年代，但该参数只对 Serial 和 ParNew 生效，在默认的 Parallel Scavenge 下会被忽略；G1 则把超过 Region 一半的对象当作 Humongous 对象放进老年代的一组连续 Region。

Java 8 在服务端默认使用 Parallel Scavenge 加 Parallel Old，追求吞吐量，并默认开启自适应大小策略（`UseAdaptiveSizePolicy`）。

对停顿敏感的服务可以选 CMS，它和年轻代的 ParNew 配合，把老年代回收拆成初始标记、并发标记、重新标记和并发清除，主要标记与清除阶段和业务线程并发运行；但并发期间业务仍在分配对象，可能发生并发模式失败或晋升失败，退化为单线程的 Serial Old 做停顿式压缩回收，停顿会突然变长。CMS 还有浮动垃圾和内存碎片问题，需要预留空间并定期整理。

G1 在 Java 8 已经可以通过 `-XX:+UseG1GC` 启用，它把堆划分为 Region 并按停顿目标选择回收区域，但此时还不是默认回收器，小堆下未必比 Parallel 或 CMS 更省事，选型要结合堆大小和压测结果。

## GC 参数、日志与常用工具

```bash
java -Xms2g -Xmx2g -Xmn512m \
     -XX:MetaspaceSize=128m -XX:MaxMetaspaceSize=256m \
     -XX:+UseConcMarkSweepGC \
     -XX:+PrintGCDetails -XX:+PrintGCDateStamps \
     -Xloggc:/opt/logs/app-gc.log \
     -XX:+HeapDumpOnOutOfMemoryError -XX:HeapDumpPath=/opt/logs/heap.hprof \
     -jar app.jar
```

`-Xms` 与 `-Xmx` 设为相同值可以避免运行期反复扩缩容。`-Xmn` 直接固定新生代大小，会覆盖 `NewRatio`；使用 G1 时不要再加 `-Xmn`，让 G1 按停顿目标自行调整新生代，否则容易影响它的回收策略。

`MetaspaceSize` 控制的是第一次触发元空间 GC 的阈值，并不是预分配的初始大小，后续会根据使用情况动态调整；`MaxMetaspaceSize` 默认不限制，只受本地内存约束，动态生成大量代理类或类加载器泄漏时仍可能触发 `Metaspace` 溢出。`PrintGCDetails` 和 `PrintGCDateStamps` 是 Java 8 的参数写法，升级到 Java 9 之后要换成统一的 `-Xlog` 参数。

`HeapDumpOnOutOfMemoryError` 建议常开，但目录要留够磁盘空间。

```bash
jps -l                                        # 查看 Java 进程和主类
jstat -gcutil 12345 1000                      # 每秒查看各区使用率、GC 次数和耗时
jmap -histo:live 12345 | head -20             # 存活对象直方图，会先触发一次 Full GC
jmap -dump:live,format=b,file=/tmp/heap.hprof 12345
jstack 12345 > /tmp/thread.txt
```

`jmap -histo:live` 会触发一次 Full GC，线上高峰期不要随意执行；导出堆快照也会让应用短暂停顿，堆很大时最好在低峰或者先把实例从负载均衡摘下来再做。分析堆快照可以用 MAT 之类的工具，重点看支配树、Retained Heap 和到 GC Roots 的引用链，比单纯看哪个类的对象数量多更容易找到持有者。

读 GC 日志时先区分 Young GC 和 Full GC 的频率、耗时以及回收前后的占用。如果 Full GC 后老年代几乎不下降，大概率是存活对象持续增长或者存在泄漏；如果老年代降下去了但很快又涨回来，可能是对象晋升太快或分配速率过高。

常见的内存溢出信息也对应不同区域：`Java heap space` 是堆内对象无法回收；`GC overhead limit exceeded` 表示 GC 占用了绝大部分时间却只回收了很少空间；`Metaspace` 往往与动态生成类或类加载器泄漏有关；`Unable to create new native thread` 要检查线程数量和系统限制；直接内存不足时异常信息会提到 `Direct buffer memory`。

按异常信息和监控确认受影响的内存区域，再沿 GC Roots 引用链定位持有者；参数调整需对照回收后占用，确认没有继续增长的容器或未释放资源。

## 参考文档

- [Java Virtual Machine Specification, Java SE 8 — Chapter 2: The Structure of the Java Virtual Machine](https://docs.oracle.com/javase/specs/jvms/se8/html/jvms-2.html)
- [Java SE 8 HotSpot GC Tuning Guide — Generations](https://docs.oracle.com/javase/8/docs/technotes/guides/vm/gctuning/generations.html)
- [Java SE 8 HotSpot GC Tuning Guide — The Parallel Collector](https://docs.oracle.com/javase/8/docs/technotes/guides/vm/gctuning/parallel.html)
- [Java SE 8 HotSpot GC Tuning Guide — Concurrent Mark Sweep (CMS) Collector](https://docs.oracle.com/javase/8/docs/technotes/guides/vm/gctuning/cms.html)
- [Java Garbage Collection Distilled — InfoQ](https://www.infoq.com/articles/Java_Garbage_Collection_Distilled/)
