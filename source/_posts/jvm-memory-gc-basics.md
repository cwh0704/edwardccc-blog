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

一个后台定时任务服务跑几天后响应越来越慢，监控里老年代占用持续走高，Full GC 次数不断增加，但每次回收完内存几乎没降回去。用 `jmap` 导出一份堆快照分析，才发现某个成员 Map 的结果只增不删。这类问题如果不清楚对象分配在哪个区域、什么时候触发回收，只能对着日志猜。下面按内存区域、垃圾判定与回收算法、参数和排查工具的顺序把基础过一遍。

<!-- more -->

## 运行时数据区域

程序计数器是线程私有的，记录当前线程执行字节码的行号，它是唯一不会发生内存溢出的区域。虚拟机栈也是线程私有的，每个方法执行对应一个栈帧，里面存局部变量表、操作数栈、动态链接和方法返回地址；局部变量表的槽位在编译期确定，long 和 double 占两个槽。栈深度超过限制抛 `StackOverflowError`，常见于无终止条件的递归；栈无法继续扩展时则可能抛内存溢出错误。本地方法栈服务 native 方法，在 HotSpot 里和虚拟机栈合并实现。

堆是所有线程共享的，几乎全部对象实例和数组都在这里分配。Java 8 中堆按分代划分，新生代包含 Eden 和两个 Survivor，默认比例是 8:1:1，老年代存放大对象和长期存活对象。方法区是规范里的概念，存类元信息、运行时常量池等；Java 8 移除了 HotSpot 的永久代，改为使用本地内存的 Metaspace，字符串常量池则早在 Java 7 就已经移入堆中。每个线程还有一块直接内存用于 NIO 的 DirectByteBuffer，不受堆大小限制，由 `-XX:MaxDirectMemorySize` 约束，泄漏时同样会导致内存溢出。

一个对象被 `new` 出来后，JVM 先做类加载检查，再在 Eden 分配内存。分配方式取决于堆是否规整，有压缩整理的回收器用指针碰撞，否则用空闲列表；为了避免多线程竞争，每个线程有 TLAB 优先在本地缓冲区分配。对象内存布局包含对象头（Mark Word、类型指针，数组还有长度）、实例数据和对齐填充。如果对象只在方法内使用且没有逃逸，即时编译器还可能通过栈上分配和标量替换消除堆分配，这也是“所有对象都在堆上”说法的一个例外。

## 垃圾判定与分代回收

判定对象是否可回收用可达性分析，从 GC Roots 出发不可达的对象才可能被回收。GC Roots 包括虚拟机栈局部变量表里的引用、方法区静态属性和常量引用、本地方法栈的 JNI 引用等。引用计数法无法处理循环引用，主流 JVM 都没用它。Java 把引用分成强、软、弱、虚四类：软引用在内存不足时回收，适合做内存缓存；弱引用只要发生 GC 就回收，`ThreadLocalMap` 的 key 就是弱引用，但 value 是强引用，线程池线程复用时不调用 `remove()` 容易造成泄漏；虚引用主要配合引用队列管理直接内存。

回收算法各有取舍。标记清除不移动对象，但会产生内存碎片；复制算法把存活对象拷到另一半空间，适合存活率低的新生代；标记整理在清除后把对象向一端移动，减少碎片但移动成本高，适合老年代。新生代对象大部分朝生夕死，于是分成 Eden 和 Survivor 两块，每次 Minor GC 把 Eden 和一块 Survivor 的存活对象复制到另一块，存活下来的年龄加一，达到 `-XX:MaxTenuringThreshold` 或者 Survivor 空间不足时晋升老年代；特别大的对象用 `-XX:PretenureSizeThreshold` 控制直接进老年代，避免在 Survivor 之间来回复制。

Java 8 默认使用 Parallel Scavenge 加 Parallel Old，追求吞吐量。对停顿敏感的服务可以用 CMS，它和年轻代的 ParNew 配合，把老年代回收拆成初始标记、并发标记、重新标记和并发清除，主要标记和清除阶段与业务线程并发运行；但并发期间业务仍在分配对象，可能出现并发模式失败或晋升失败，退化为单线程的 Serial Old 回收，停顿会突然变长。CMS 还有浮动垃圾和内存碎片问题，需要预留空间并定期整理。G1 在 Java 8 已经可以使用，把堆划分成 Region 并根据停顿目标选择回收区域，但它此时还不是默认回收器，小堆下未必比 Parallel 或 CMS 更省事，选型要结合版本和压测。

## 参数、GC 日志与排查工具

```bash
java -Xms2g -Xmx2g -Xmn512m \
     -XX:MetaspaceSize=128m -XX:MaxMetaspaceSize=256m \
     -XX:+UseConcMarkSweepGC \
     -XX:+PrintGCDetails -XX:+PrintGCDateStamps \
     -Xloggc:/opt/logs/app-gc.log \
     -XX:+HeapDumpOnOutOfMemoryError -XX:HeapDumpPath=/opt/logs/heap.hprof \
     -jar app.jar
```

`-Xms` 与 `-Xmx` 设为相同值可以避免运行期反复扩缩容；`-Xmn` 直接固定新生代大小，调得过小会让短命对象过早晋升，调得过大则老年代空间紧张，不确定时可以先只设 `-XX:NewRatio`。CMS 场景下年轻代会自动选用 ParNew，启动时看一眼 GC 日志里的实际回收器组合，不同小版本日志措辞略有差异。`PrintGCDetails` 和 `PrintGCDateStamps` 是 Java 8 的写法，等到升级 Java 9 以后要换成统一的 `-Xlog` 参数。`HeapDumpOnOutOfMemoryError` 建议常开，但目录要有足够磁盘空间。

```bash
jps -l                              # 找到进程号
jstat -gcutil 12345 1000            # 每秒查看各区使用率、GC 次数和耗时
jmap -histo:live 12345 | head -20   # 查看存活对象直方图，注意会触发 Full GC
jmap -dump:format=b,file=/tmp/heap.hprof 12345
jstack 12345 > /tmp/thread.txt
```

`jmap -histo:live` 会触发一次 Full GC，线上高峰别随意执行；导出堆快照也会短暂停顿，堆很大时最好在低峰或者从负载均衡摘下一台再做。分析堆用 MAT 之类的工具，看支配树和到 GC Roots 的引用链，比单纯看哪个类对象多更容易找到持有者。GC 日志里先区分 Minor GC 和 Full GC 的频率、耗时以及回收前后的老年代占用：如果回收后老年代几乎不降，大概率是存活对象持续增长；如果老年代降了但很快涨回来，可能是晋升太快或大对象分配频繁。

常见的内存溢出信息也对应不同区域：`Java heap space` 是堆内对象无法回收；`GC overhead limit exceeded` 表示 GC 占了绝大多数时间却没回收多少空间；`Metaspace` 往往是动态生成类或类加载器泄漏；`Unable to create new native thread` 要查线程数量和系统限制；直接内存不足时异常信息会提到 Direct buffer memory。定位时先确认是哪个区域，再找持有大量对象的引用链，最后才谈调参数，顺序反了容易白忙半天。
