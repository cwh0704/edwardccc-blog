---
title: "Linux 排查 Java 进程：top、jstack 与 jmap"
date: 2018-08-15 18:26:00
description: "线上 Java 进程 CPU 飙高或内存持续上涨时，用 top 定位线程、jstack 读栈，配合 jstat 与 jmap 区分死循环、频繁 GC 和内存泄漏，并说明生产环境操作的风险边界。"
categories:
  - 工程实践
tags:
  - Linux
  - JVM
  - 排查
cover: /img/covers/linux-java-troubleshooting.svg
---

线上告警说某个 Java 服务单核 CPU 持续 100%、接口超时，进程却还活着，日志也在正常输出。登录机器后第一眼只能看到 Java 进程整体占满了一个核，真正惹事的线程藏在进程里面。没有 APM 的环境里，靠系统自带命令加 JDK 工具，通常就能把范围缩到一条具体的线程栈上。

<!-- more -->

## 先定位到具体的线程

`top -Hp <pid>` 会按线程展开 CPU 占用，找到排在前面的线程 ID（Linux 下的 TID），转成十六进制后去 `jstack` 输出里按 `nid` 匹配。`jstack` 需要让 JVM 走到安全点（safepoint），会有一次短暂的停顿；大堆或线程数很多的进程尽量连抓两三次，单次快照可能正好撞在正常代码上。

```bash
# 1. 确认 Java 进程和启动参数
jps -lv
# 或：ps -ef | grep java

# 2. 按线程查看 CPU，记下占用高的 TID（第一列）
top -Hp 12345

# 3. 线程 ID 转十六进制，jstack 里的 nid 是十六进制
printf '%x\n' 12377

# 4. 抓两次线程栈，按 nid 定位
jstack -l 12345 > /tmp/jstack-1.log
sleep 5
jstack -l 12345 > /tmp/jstack-2.log
grep -A 30 'nid=0x3059' /tmp/jstack-1.log
```

`-l` 会额外打印 `java.util.concurrent` 的锁持有信息，排查死锁时很有用，`jstack` 自己也会在输出末尾提示 `Found one Java-level deadlock`。JDK 8 里也可以用 `jcmd <pid> Thread.print -l` 得到同样的结果。进程卡死到 `jstack` 连不上时，可以 `kill -3 <pid>` 让 JVM 把线程栈打到标准输出，通常被重定向进了 catalina.out 或 nohup 日志，代价是和业务日志混在一起。

## 从栈顶判断是哪类问题

拿到栈后先看线程名、线程状态和栈顶几帧，常见的有三类。

常见的一类是业务线程停在同一段逻辑里，栈顶反复出现某个业务方法，比如正则匹配、JSON 序列化、排序比较器或死循环。数据量超出预期和循环条件写错都可能有这种表现。连续两次快照都停在 `java.util.regex.Matcher`、某个 `compare` 方法或者同一个业务方法附近，基本可以锁定方向。正则回溯导致的 CPU 打满很隐蔽：输入变长或出现极端不匹配的文本时，回溯次数呈指数增长，单条异常报文就能让一个线程跑满。

另一类是 GC 线程占满 CPU。`top -Hp` 里靠前的是 `VM Thread`、`GC task thread#0`（Parallel GC）或 CMS 的并发标记线程，通常说明堆吃紧、GC 频繁。这时先别急着抓业务栈，用 `jstat` 看各代占用和 GC 次数、耗时：

```bash
# 每 2 秒输出一次，观察 O（老年代）和 FGC/FGCT 的变化
jstat -gcutil 12345 2000 10

# 看各区的具体容量和已用空间（KB）
jstat -gc 12345
```

`-gcutil` 输出里 `O` 接近 100% 且 `FGC` 持续上涨、`FGCT` 每次增加几百毫秒甚至几秒，基本是回收不过来。如果 Full GC 之后老年代占用能明显回落、过一阵又涨满，方向是对象晋升太快或短期大对象分配；如果每次都降不下来，转去查泄漏。

还有一类是大量线程处于 `BLOCKED`，等同一把锁。`jstack` 输出里按 `java.lang.Thread.State` 统计一下就能发现；这时 CPU 高可能是少数拿到锁的线程在忙，或者锁竞争引起频繁上下文切换，`vmstat 1` 的 `cs`（context switch）列会明显偏高。`top` 里 `wa` 高、`us` 低则更像 IO 或锁等待，不是死循环。

## 内存问题：jstat 与 jmap 怎么配合

怀疑泄漏时先用 `jstat` 确认趋势，再导快照。`jmap -histo:live <pid>` 列出存活对象的数量和占用，但 `:live` 会先触发一次 Full GC，大堆上的停顿和开销要提前有心理准备。不带 `:live` 的 `jmap -histo` 统计当前堆里所有对象，包含等待回收的垃圾，数值偏大，容易误判。

```bash
# 类直方图，按占用排序
jmap -histo:live 12345 | head -30

# 导出存活对象的堆快照，事后用 MAT 或 VisualVM 分析
jmap -dump:live,format=b,file=/tmp/heap-12345.hprof 12345

# jcmd 的等价写法
jcmd 12345 GC.class_histogram
jcmd 12345 GC.heap_dump /tmp/heap-12345.hprof
```

直方图里 `byte[]`、业务 DTO 排在前排只能说明症状，真正要回答的是谁还引用着它们。dump 用 MAT 打开后看支配树（Dominator Tree）和 Leak Suspects：找 retained heap 最大的对象，再顺着 GC Roots 引用链确认持有者。常见模式是静态集合只增不删、带时间戳的 key 永远不同、监听器注册后没注销、`ThreadLocal` 用完不 `remove`。`jmap -dump` 本身可能把服务拖垮，更稳妥的做法是启动参数里预置 OOM 自动转储，配合 Java 8 的 GC 日志参数，至少能还原是从哪次分配开始恶化：

```bash
java -Xms2g -Xmx2g \
     -XX:+HeapDumpOnOutOfMemoryError -XX:HeapDumpPath=/data/dump/ \
     -XX:+PrintGCDetails -XX:+PrintGCDateStamps \
     -Xloggc:/data/logs/gc.log -jar app.jar
```

Java 8 的 GC 日志还是这套 `PrintGCDetails` 参数；统一日志（`-Xlog:gc`）是 Java 9 才有的写法，别混用。另外，`HeapDumpPath` 要指向空间足够的分区，dump 写一半把磁盘打满会让故障变得更难处理。

## 在生产机上执行这些命令的代价

这些命令都跑在生产机器上，代价要心里有数。`jstack` 依赖安全点，正在做长时间 JNI 调用或大内存拷贝的线程可能等很久；`jmap -dump:live` 先触发 Full GC 再把堆写出去，堆越大停顿越长；`jmap -histo:live` 同样会 Full GC。比较稳的做法是低峰期抓两次对比，或者从多个实例里挑一台摘掉流量再操作，并确认磁盘有足够空间。

容器环境还要多一层判断。Docker 下 JVM 退出码 137 表示被内核 SIGKILL（128+9），多半是超过 cgroup 内存上限被 `OOMKilled`，而不是 Java 层抛了 `OutOfMemoryError`，所以日志和堆转储里什么都没有。2018 年常见的问题是较老的 8 版本按宿主机内存计算默认堆：8u131 之后能自动识别 Docker 的 CPU 限制，内存限制则需要显式打开实验开关 `-XX:+UnlockExperimentalVMOptions -XX:+UseCGroupMemoryLimitForHeap`，配合 `-XX:MaxRAMFraction`（默认 4，即上限的四分之一）估算堆；或者直接显式写死 `-Xmx`。`docker inspect` 看 `OOMKilled` 和退出码，再看容器 limit 与 `-Xmx` 的差值，比盲猜快得多。

线上 CPU 飙高时能做的决策其实不多：抓两三次栈、看一次 GC 趋势、判断是业务代码还是 GC，然后决定重启、限流还是摘节点，剩下的交给本地复现。省时间的办法是在平时把 GC 日志、堆转储目录和基础监控准备好，等告警响了再上机器敲命令，往往来不及。

## 参考文档

- [jstack — Java Stack Trace Tool](https://docs.oracle.com/javase/8/docs/technotes/tools/unix/jstack.html)
- [jmap — Memory Map Tool](https://docs.oracle.com/javase/8/docs/technotes/tools/unix/jmap.html)
- [jstat — JVM Statistics Monitoring Tool](https://docs.oracle.com/javase/8/docs/technotes/tools/unix/jstat.html)
- [top(1) — Linux manual page](https://man7.org/linux/man-pages/man1/top.1.html)
- [CloudFoundry: Java thread and heap dump analysis on remote containers](https://fabianlee.org/2017/12/08/cloudfoundry-java-thread-and-heap-dump-analysis-on-remote-containers/)
