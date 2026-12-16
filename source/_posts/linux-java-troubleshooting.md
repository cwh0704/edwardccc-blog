---
title: "Linux 排查 Java 进程：top、jstack 与 jmap"
date: 2018-08-15 18:26:00
description: "线上 Java 进程 CPU 飙高或内存持续上涨时，如何用 top 定位到具体线程，用 jstack 读栈，配合 jstat 与 jmap 区分业务死循环、频繁 GC 和内存泄漏，并说明生产环境执行这些命令的风险边界。"
categories:
  - 工程实践
tags:
  - Linux
  - JVM
  - 排查
cover: /img/covers/linux-java-troubleshooting.svg
---

下午四点，一个跑定时任务的后台服务突然报警：单核 CPU 连续五分钟 100%，接口超时，但进程还在，日志也在正常输出。远程登录上去，第一反应是看 `top`，可 `top` 只能告诉我 Java 进程整体占了满核，真正惹事的线程藏在进程里面。这类问题在没有 APM 的小团队里很常见，靠系统自带命令加 JDK 工具就能把范围缩到一条栈上。

<!-- more -->

## 先找到忙的是哪个线程

`top -Hp <pid>` 按线程列出 CPU 占用，找到排在前面的线程 id，再转成十六进制，到 `jstack` 输出里按 `nid` 匹配。`jstack` 会触发一次安全点，短暂停顿通常可以接受，但大堆或线程数很多的进程要尽量连抓两三次，单次快照可能正好落在正常代码上。

```bash
# 1. 找出 Java 进程
top -c -p $(pgrep -f my-service.jar)

# 2. 按线程看 CPU，记下高占用的 TID
top -Hp 12345

# 3. 线程 id 转十六进制（jstack 里 nid 是十六进制）
printf '%x\n' 12377

# 4. 抓栈并按 nid 定位
jstack -l 12345 > /tmp/jstack-1.log
grep -A 30 'nid=0x3059' /tmp/jstack-1.log
```

`-l` 会额外打印锁持有信息，排查死锁时有用。如果进程没响应，`jstack` 可能连不上，这时可以先 `kill -3 <pid>` 让 JVM 把线程栈打到标准输出（通常被重定向到 catalina.out 或 nohup 日志），只是输出会和其他日志混在一起。

## 从栈顶判断是哪一类问题

拿到栈后先看线程名和栈顶几帧，常见有几种样子。

第一种是业务线程停在某个循环或字符串处理里，栈顶反复出现同一个业务方法，比如正则匹配、JSON 序列化、排序比较器。可能是数据量比预期大，也可能是循环条件写错。之前遇到过一次解析设备上报报文，某条异常报文让正则回溯，单个线程打满 CPU，抓两次栈都停在 `java.util.regex.Matcher` 附近，才把嫌疑锁定到解析逻辑。

第二种是回收线程占满 CPU。`top -Hp` 里如果是 `VM Thread` 或 `GC task thread` 靠前，大概率是堆吃紧导致频繁 GC。这时不要急着抓业务栈，先用 `jstat` 看各代占用和 GC 次数、耗时：

```bash
# 每 2 秒输出一次 GC 统计，看 O（老年代）是否接近 100% 且 Full GC 次数持续上涨
jstat -gcutil 12345 2000 10

# 看堆参数是否合理，比如最大堆和元空间上限
jstat -gc 12345
```

如果 `OU` 很高、Full GC 后降不下来，基本是泄漏，转去 jmap。如果 GC 次数正常但旧生代仍有空间，CPU 高就要回到业务栈上找。

第三种是大量线程处于 BLOCKED 等待同一把锁，`jstack` 末尾或统计 `java.lang.Thread.State` 就能发现，此时 CPU 高可能是少数拿到锁的线程在卷，或者锁竞争引起频繁上下文切换，`vmstat 1` 里 `cs` 列会明显偏高。

## 内存泄漏：jstat 与 jmap 怎么配合

怀疑泄漏时先确认趋势，再导快照。`jmap -histo:live <pid>` 能列出存活对象数量和大小，但 `:live` 会先触发一次 Full GC，大堆上停顿明显，线上执行前要确认不在业务高峰。不带 `:live` 的 `jmap -histo` 统计的是当前堆里所有对象，包含等待回收的垃圾，容易误判。

```bash
# 先看类直方图，按实例数排序
jmap -histo:live 12345 | head -30

# 导出一份堆快照，事后用 MAT 或 VisualVM 分析
jmap -dump:live,format=b,file=/tmp/heap-12345.hprof 12345
```

如果 `jmap -dump` 本身就可能把服务拖垮，更稳妥的做法是启动参数里预置 OOM 自动转储：`-XX:+HeapDumpOnOutOfMemoryError -XX:HeapDumpPath=/data/dump/`。这样至少在真正溢出前不留遗憾，配合 `-XX:+PrintGCDetails -XX:+PrintGCDateStamps -Xloggc` 的 GC 日志，能还原是从哪次大对象分配开始一路恶化。

我之前排查过一个典型问题：老年代每半小时掉下去一点又涨回来，用 MAT 打开 dump 后看 Dominator Tree，一个全局 `ConcurrentHashMap` 只做 put 不做淘汰，key 是带时间戳的查询条件，每个请求 key 都不一样。`jmap -histo` 里它对应的 HashMap$Node 排在前列。把缓存换成有上限的组件并加过期时间后，曲线才平稳。

## 线上操作的边界

这些命令都跑在生产机器上，代价要心里有数。`jstack` 依赖安全点，对正在执行大堆内存拷贝或长时间 JNI 调用的线程可能等很久；`jmap -dump:live` 会先 Full GC 再暂停应用把堆写出去，堆、磁盘路径和磁盘空间都要提前确认，别写到根分区把机器写满。`jmap -histo:live` 同样会触发 Full GC，最好是低峰期抓两次对比，或者先从多个实例里挑一台摘掉流量再操作。

另外要区分“容器还是物理机”。2018 年不少服务还在用 Docker 跑，如果 JVM 是较早的 8 版本，没有正确识别 cgroup 内存上限，堆参数可能按宿主机内存算，容器一超限就被 `OOMKilled`，现象看起来像 JVM 崩溃，日志里却没有 OOM 堆栈。这种情况先用 `docker inspect` 看退出码是不是 137，再去核对 `-Xmx` 和容器 limit。

工具只是缩短定位路径，真正省时间的是平时把 GC 日志、堆转储目录和基础监控准备好。线上 CPU 飙高时能做的决策其实很少：抓两三次栈、看一次 GC 趋势、判断是业务代码还是 GC，然后决定重启、限流还是摘节点，剩下的交给本地复现。
