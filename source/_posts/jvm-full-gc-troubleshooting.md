---
title: "JVM 调优实战：一次 Full GC 排查记录"
date: 2019-07-16 22:27:00
description: "记录一次后台导出服务频繁 Full GC 的排查过程，结合 GC 日志、jstat 与堆转储定位大对象和无界缓存泄漏，并整理调优顺序与常见误区。"
categories:
  - 后端开发
tags:
  - JVM
  - 性能调优
cover: /img/covers/jvm-full-gc-troubleshooting.svg
---

一个后台导出服务的接口响应从几百毫秒涨到几秒，GC 日志里每隔十几分钟就出现一次 `[Full GC`，单次停顿在三秒以上。常见的直觉是堆不够大，把 `-Xmx` 从 2g 提到 4g 重启后，发现只是把 Full GC 的间隔拉长到了二十多分钟，单次停顿反而更长。问题不在堆大小上，得先弄清楚每次回收之后到底还剩多少活对象。

<!-- more -->

## 先看 GC 日志：回收后还剩多少活对象

这个服务跑在 Java 8 上，启动参数开着 `-XX:+UseConcMarkSweepGC` 和 `-XX:+PrintGCDetails`、`-XX:+PrintGCDateStamps`。翻日志时重点看 Full GC 前后的老年代占用：

```text
2019-07-10T15:42:18.771+0800: 18432.115: [Full GC (Allocation Failure) [CMS: 1791M->1778M(1792M), 3.2145678 secs] 2043M->1778M(2048M), [Metaspace: 82112K->82112K(1132544K)], 3.2150101 secs] [Times: user=3.22 sys=0.01, real=3.22 secs]
```

箭头左边是回收前、右边是回收后。老年代从 1791M 只降到 1778M，几乎没动，说明绝大多数对象都是存活的：调大堆只能把再次吃满的时间往后推，不能解决问题。如果回收后占用能明显回落、过一会儿又涨满，那更像是对象晋升过快或短时间大对象分配，处理方向完全不同。

再用 `jstat` 看趋势：

```bash
jstat -gcutil 21473 2000 5
#   S0     S1     E      O      M     CCS    YGC     YGCT    FGC    FGCT     GCT
#  0.00  99.82  78.34  97.15  93.20  91.44   4126   68.451     37  121.882  190.333
#  0.00  99.82  91.02  98.40  93.20  91.44   4127   68.473     37  121.882  190.355
#  0.00  99.82  12.67  99.12  93.20  91.44   4128   68.495     38  125.097  193.592
```

`O` 接近 99%，老年代持续上涨，`FGCT` 单次增加三秒多；`M`（Metaspace）和 `CCS`（压缩类空间）基本稳定，可以先排除动态生成类或类加载器泄漏导致的元空间问题。可以用 `jstat -gccause` 看最近一次和当前 GC 的原因。需要留意的是，在 CMS 下 `jstat` 的 `FGC`/`FGCT` 会把 CMS 周期里的 Initial Mark 和 Final Remark 两个 STW 阶段也计进去（一个 CMS 周期算两次），再加上真正的 Full GC，所以单看它增长不能等同于发生了多少次完整 Full GC，要和 GC 日志里的 `[Full GC`、`[CMS` 行对照。

## 找到持有者：histo 与堆转储

高峰期不适合直接导堆。低峰期先用 `jmap -histo:live` 看存活对象排行，这个命令会先触发一次 Full GC，等于人为制造一次停顿，白天不要随手敲。直方图里 `byte[]` 和业务 DTO 排得很高，但这只是症状，真正要回答的问题是“谁还引用着它们”。

```bash
# 存活对象直方图
jmap -histo:live 21473 | head -30

# 导出堆快照（不带 :live 会包含未回收对象，文件更大但少一次 Full GC）
jmap -dump:format=b,file=/tmp/export.hprof 21473
# 也可以：jcmd 21473 GC.heap_dump /tmp/export.hprof
```

把 dump 丢进 MAT 看支配树（Dominator Tree）和 Leak Suspects，很快就能定位到一个静态的 `ConcurrentHashMap`，导出任务按“租户 + 账期”把查询结果对象整个缓存起来，只 put 不 remove，也没有过期时间：

```java
private static final Map<String, ReportData> CACHE = new ConcurrentHashMap<>();

public ReportData load(String tenantId, String period) {
    String key = tenantId + ":" + period;
    return CACHE.computeIfAbsent(key, k -> queryFromDb(tenantId, period));
}
```

单条报表数据不算大，但账期组合随时间无限增长，本质上就是内存泄漏。导出本身是低频操作，只需要短时间防重或给前端轮询结果，根本不需要永久驻留。修复方向是换成有界本地缓存，限制条数和写入后的存活时间，并把大结果集改成流式写文件，避免一次性在堆里拼出十几兆的对象：

```java
private static final LoadingCache<String, byte[]> EXPORT_CACHE = CacheBuilder.newBuilder()
        .maximumWeight(64 * 1024 * 1024)              // 按字节限制，比只数条数更可靠
        .weigher((String k, byte[] v) -> v.length)
        .expireAfterWrite(10, TimeUnit.MINUTES)
        .build(new CacheLoader<String, byte[]>() {
            @Override
            public byte[] load(String key) {
                return buildExportFile(key); // 或落临时文件，只缓存文件路径
            }
        });
```

如果只设 `maximumSize`，当单个值大小差异很大时，条数上限并不等于内存上限，按字节权重限制更稳。另一个隐患是导出接口没有分页上限，选择一年数据时 `SELECT` 结果全部塞进 `List`，这类大对象不会慢慢泄漏，但单次分配就能把新生代打穿，直接晋升老年代，同样需要限制时间范围和每批行数。

## 调参顺序与常见误区

这类问题把排查顺序固定下来会省很多时间：先确认现象和 GC 触发原因，再找对象持有者，修代码，最后才是调参数。顺序反了，很容易把一次内存泄漏调成“间隔更长的 Full GC”。

GC 日志括号里的原因也值得看：`Allocation Failure` 表示分配失败触发；`Promotion Failed` 表示对象向老年代晋升时放不下；`Concurrent Mode Failure` 说明 CMS 并发周期还没完成老年代就满了，这时会退化为单线程 Full GC，停顿更长。最后一种往往要用 `-XX:CMSInitiatingOccupancyFraction` 让 CMS 提前启动，但单独设置这个比例只对最初的周期有意义，JVM 之后会根据统计自行调整阈值，想固定生效必须同时加 `-XX:+UseCMSInitiatingOccupancyOnly`。还可以加上 `-XX:+PrintGCApplicationStoppedTime` 和 `-XX:+PrintReferenceGC`，确认安全点停顿是否来自引用处理而不是 GC 本身。

参数上保留几条明确有用的即可：

```bash
java -Xms2g -Xmx2g -XX:MetaspaceSize=128m -XX:MaxMetaspaceSize=256m \
     -XX:+UseConcMarkSweepGC \
     -XX:+PrintGCDetails -XX:+PrintGCDateStamps \
     -Xloggc:/opt/logs/export-gc.log \
     -XX:+HeapDumpOnOutOfMemoryError -XX:HeapDumpPath=/opt/logs/ \
     -jar export.jar
```

`-Xms` 和 `-Xmx` 设成一样，避免运行期扩缩容带来抖动；`-Xmn` 不要随手调大，新生代太大会挤压老年代，CMS 更容易触发并发模式失败；`-XX:+HeapDumpOnOutOfMemoryError` 建议常开，但 dump 目录要留够空间。线上如果条件允许，G1 在某些场景比 CMS 少一些碎片化问题，但 Java 8 默认不是 G1，它是否值得切换要看堆大小、延迟目标和实际压测结果，切换前后都拿同样的 GC 日志对比停顿分布，而不是听别人说 G1 好就换。

排查到最后可以记成几步：用 `jstat` 和 GC 日志里回收后的老年代水位区分泄漏与峰值；用 MAT 支配树找 retained heap 最大的对象，顺着 GC Roots 引用链确认持有者；确认是业务代码问题后给缓存和批量查询加上容量边界；最后才调整堆和收集器参数。

## 参考文档

- [Java 8 Garbage Collection Tuning Guide — Concurrent Mark Sweep (CMS) Collector](https://docs.oracle.com/javase/8/docs/technotes/guides/vm/gctuning/cms.html)
- [Java 8 Garbage Collection Tuning Guide — Garbage-First Garbage Collector](https://docs.oracle.com/javase/8/docs/technotes/guides/vm/gctuning/g1_gc.html)
- [Java 8 Garbage Collection Tuning Guide — Sizing the Generations](https://docs.oracle.com/javase/8/docs/technotes/guides/vm/gctuning/sizing.html)
- [Collecting and reading G1 garbage collector logs - part 2](https://www.redhat.com/en/blog/collecting-and-reading-g1-garbage-collector-logs-part-2)
- [GC forensics by example: multi-second pauses and allocation pressure](https://varoa.net/gc/jvm/java/garbage-collection/latency/gc-pause/2018/04/28/gc-analysis-by-example.html)
