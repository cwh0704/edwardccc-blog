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

Java 进程占满一个核，进程仍然存活，业务日志也在输出。这时只看进程列表无法区分业务循环、垃圾收集和锁竞争。排查要把系统线程、Java 线程栈和堆变化关联起来，先取得低成本证据，再决定是否执行会触发回收或长时间写盘的操作。

<!-- more -->

## 从进程找到具体线程

`jps -lv` 可以列出当前可见的 Java 进程和参数，`top -Hp <pid>` 按线程显示占用。线程列表中的标识在 Linux 下是线程号，需要转换成十六进制，与 `jstack` 的 `nid` 对应。Java 线程编号、线程名与操作系统线程号并不是同一概念。

进程总 CPU 可以超过百分之百，线程视图更适合判断哪条线程持续忙碌。一次采样可能落在短暂正常计算上，应保留两三份栈并比较栈顶。连续出现同一个方法是定位线索，仍需结合线程 CPU 和输入确认，不能把一次 RUNNABLE 就判成死循环。

`jstack -l` 额外列出部分并发锁的持有信息，也会报告可检测的 Java 层死锁。线程转储属于 JVM 诊断操作，线程多或安全点响应慢时可能耗时较长。工具和目标进程应使用匹配的 JDK，并以同一操作系统用户执行，避免把权限或 Attach 失败误判成 JVM 无响应。

进程异常时可用 `kill -3` 请求 JVM 将栈写到标准输出，必须先确认日志重定向位置。它不终止 JVM，但可能增加日志量。直接重启会丢失线程与堆现场，若业务已严重受损，可先摘除实例并保存低成本证据，再恢复服务。

## 用本地程序验证线程号映射

### 制造一个忙线程和一个等待线程

保存为 `CpuProbe.java`。忙线程只做整数累加，等待线程停在闩锁上。关闭钩子解除循环和等待，不连接数据库、不制造内存泄漏。这个程序用于检查工具链和状态映射，不用于测量业务 CPU 成本。

```java
import java.util.concurrent.CountDownLatch;

public class CpuProbe {
    private static volatile boolean running = true;
    private static volatile long checksum;

    public static void main(String[] args) {
        CountDownLatch stop = new CountDownLatch(1);
        Thread busy = new Thread(() -> {
            long value = 0;
            while (running) {
                value++;
                checksum = value;
            }
        }, "cpu-probe");
        Thread idle = new Thread(() -> {
            try {
                stop.await();
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }, "idle-probe");
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            running = false;
            stop.countDown();
        }));
        busy.start();
        idle.start();
        System.out.println("ready");
    }
}
```

在安装了 JDK 8 和 procps 的 Linux 环境执行，保留原始日志，不把线程号写死在脚本里。

```bash
set -eu
javac CpuProbe.java
java CpuProbe > probe.log 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
for i in $(seq 1 50); do
  grep -q '^ready$' probe.log && break
  kill -0 "$pid"
  sleep 0.1
done
grep -q '^ready$' probe.log
top -b -H -d 1 -n 2 -p "$pid" > top.log
jstack -l "$pid" > stack-1.log
jstack -l "$pid" > stack-2.log
nid=$(awk '/^"cpu-probe"/ {
  for (i=1; i<=NF; i++) if ($i ~ /^nid=/) {
    sub(/^nid=/, "", $i); print $i; exit
  }
}' stack-1.log)
tid=$((nid))
awk -v tid="$tid" '$1 == tid { found=1 }
  END { print "tid-in-top=" (found ? "true" : "false") }' top.log
for file in stack-1.log stack-2.log; do
  awk '/^"(cpu-probe|idle-probe)"/ {
    name=$1; gsub(/"/, "", name); wanted=1; next
  }
  wanted && /java.lang.Thread.State/ {
    print name " " $2; wanted=0
  }' "$file"
done
```

本地 JDK 8 容器实际输出为：

```text
tid-in-top=true
idle-probe WAITING
cpu-probe RUNNABLE
idle-probe WAITING
cpu-probe RUNNABLE
```

线程打印顺序可能变化，比较时按名称检查状态即可。原始线程号和 CPU 百分比依运行环境变化，没有作为固定输出。实验只验证线程关联和等待状态；生产中的短暂高占用、JNI 调用或采样竞争，仍需要更长观察窗口。

## 栈顶、线程状态与 GC 趋势

| 证据 | 常见排查方向 | 还需要的证据 |
| --- | --- | --- |
| 忙线程反复停在业务方法 | 大输入、循环、正则回溯 | 请求样本与多次 CPU 采样 |
| GC 相关线程持续忙碌 | 分配过快或回收无收益 | jstat 计数增量、GC 日志 |
| 大量 BLOCKED 指向同一锁 | 同步竞争、锁内慢操作 | 锁持有者栈及等待时间 |
| CPU 低且大量 WAITING | 池排队、闩锁、条件等待 | 执行线程是否还在推进 |

RUNNABLE 也可能位于原生网络读，不等于正在使用 CPU。BLOCKED 是等待进入监视器，与并发包锁常见的 WAITING、TIMED_WAITING 不同。找锁竞争时应关联同一个锁标识和持有者，避免只统计线程状态总数。

正则回溯、比较器和序列化在异常输入下可能变成热点。GC 线程忙时先观察 `jstat -gcutil <pid> 2000 10`，比较老年代占用、Full 次数和累计耗时的增量。累计值很大只说明进程运行期间发生过回收，不能证明当前仍在恶化。

Full 后老年代明显下降，随后迅速增长，可能是短命对象晋升或批量分配；持续降不下来才进一步找长期引用。Metaspace、直接内存和线程栈不完全体现在老年代列中，进程内存上涨但堆稳定时，应把方向转到堆外，而非继续扩大堆。

`vmstat` 的上下文切换和系统 CPU 可以辅助判断线程过多。`top` 的等待 I/O 比例是系统层信号，不能直接推导某个 Java 锁正在等待。数据库慢、磁盘慢和线程池饥饿可能呈现相似的请求超时，证据必须落到具体资源。

## 内存诊断按成本升级

普通 `jmap -histo` 包含尚未回收的对象，类排名只反映当前数量与浅大小。带 `:live` 的直方图通常先触发 Full GC，不能在高峰连续抓取再把额外停顿当成原有故障。堆快照更适合离线分析，也更需要提前摘流量与检查磁盘。

```bash
# 用当前可见的 Java 进程替换 PID，三个命令按需要分别执行
PID=12345
jstat -gcutil "$PID" 2000 10
jmap -histo "$PID" > histogram.txt
jmap -dump:live,format=b,file="heap-$PID.hprof" "$PID"
```

诊断命令块是对目标进程的操作模板，未在业务服务上执行。类直方图里的数组或 DTO 排在前面不能证明泄漏。堆分析要看支配树和到 GC Roots 的引用链，区分浅大小与保留大小，确认静态集合、监听器或线程上下文是否持续持有本应释放的对象。

堆转储可能接近堆容量，还包含口令、业务数据和请求内容。目录需要受限权限、独立容量预算和清理策略，不能公开上传。预置 `HeapDumpOnOutOfMemoryError` 只能帮助 Java 层内存异常；转储失败、进程被直接杀死时，不会自动补出现场。

## 容器边界与恢复操作

容器里要统一 PID 命名空间。宿主机看到的线程号不一定能与容器内的栈直接匹配，Attach 使用的临时目录也要可访问。最稳妥的是在同一容器视角执行工具；没有诊断工具时，先确认权限和路径，再决定复制匹配版本的工具或使用信号转储。

退出码一百三十七表示收到 SIGKILL，不能单凭退出码断言是内存超限。还需检查容器的 `OOMKilled` 标记、内核日志与资源限额。被内核直接终止时，JVM 没有机会写堆快照，Java 日志为空并不矛盾。

Java 8 的容器感知能力随更新版本变化，不能仅凭“使用 Java 8”假定 CPU 和内存限额都已生效。排查应记录完整版本和实际启动参数，显式限定堆并为堆外留空间。恢复优先处理失控输入、限流或摘实例，重启后检查同类信号是否重现，不把暂时恢复等同于根因消失。

进程的常驻内存与 Java 存活对象大小不能直接对应。堆已经提交但尚未归还给操作系统、共享库、线程栈和直接内存都可能计入进程占用。堆回收后 RSS 不立刻下降，并不能单独证明泄漏，必须把堆基线与进程基线分别记录。

`jstack` 没报告死锁，也不代表系统不存在等待环。工作线程全部等待同池子任务、连接池资源耗尽，或者数据库锁互等，都可能不属于它检测的监视器死锁。线程转储要找所有等待者依赖的推进者，确认是否还有线程能够释放资源。

GC 计数工具读取的是 JVM 暴露的运行数据。目标进程禁用性能数据、权限不匹配或命名空间不可见时，工具失败不代表 GC 没发生。先检查错误信息和进程参数，再换 GC 日志取证，不能把空输出填成零次回收。

导出快照前应测算剩余磁盘、已有日志占用和服务排空状态。快照写完还要确认文件完整、访问权限正确，离线分析只使用受控副本。恢复实例前检查临时文件是否影响磁盘告警，并保留必要现场到问题定位结束。

系统线程号会在进程和线程退出后复用。保存 top 与栈时应记录同一进程的启动时间，避免重启后拿新线程号匹配旧栈。连续快照的意义是比较同一个生命周期内的状态，跨进程拼接会制造不存在的热点证据。

## 参考文档

- [jstack — Java Stack Trace Tool](https://docs.oracle.com/javase/8/docs/technotes/tools/unix/jstack.html)
- [jmap — Memory Map Tool](https://docs.oracle.com/javase/8/docs/technotes/tools/unix/jmap.html)
- [jstat — JVM Statistics Monitoring Tool](https://docs.oracle.com/javase/8/docs/technotes/tools/unix/jstat.html)
- [top(1) — Linux manual page](https://man7.org/linux/man-pages/man1/top.1.html)
- [Java Flame Graphs — Brendan Gregg](https://www.brendangregg.com/blog/2014-06-12/java-flame-graphs.html)
