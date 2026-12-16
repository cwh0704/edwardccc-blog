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

周三下午，一个后台导出服务的接口响应从几百毫秒涨到三四秒，监控里 Full GC 次数每隔十几分钟跳一次。我第一反应是堆不够大，把 `-Xmx` 从 2g 加到 4g 重启，结果只是把 Full GC 的间隔从十分钟拉长到二十多分钟，单次停顿反而更长。问题显然不在参数上，得先弄清楚每次回收之后到底还剩多少活对象。

<!-- more -->

## 先看现场：GC 日志能告诉你什么

这个服务用的是 Java 8，启动参数里开着 `-XX:+UseConcMarkSweepGC` 和 `-XX:+PrintGCDetails`、`-XX:+PrintGCDateStamps`。翻日志时我重点看 Full GC 前后的老年代占用：

```text
2019-07-10T15:42:18.771+0800: 18432.115: [Full GC (Allocation Failure) 2019-07-10T15:42:18.771+0800: 18432.115: [CMS: 1791M->1778M(1792M), 3.2145678 secs] 2043M->1778M(2048M), [Metaspace: 82112K->82112K(1132544K)], 3.2150101 secs] [Times: user=3.22 sys=0.01, real=3.22 secs]
```

箭头左边是回收前、右边是回收后。老年代从 1791M 只降到 1778M，几乎没动，说明绝大多数对象都是存活的，靠调大堆只能拖延，不能解决。如果回收后能明显下降、过一会儿又涨满，那更像是对象晋升太快或者短时间大对象分配导致的，处理方向完全不同。

顺手用 `jstat` 看了几轮趋势，老年代占用是一条持续向上的斜线，`FGCT` 也在同步增长：

```bash
jstat -gcutil 21473 2000 5
#   S0     S1     E      O      M     YGC     YGCT    FGC    FGCT     GCT
#  0.00  99.82  78.34  97.15  93.20   4126   68.451     37  121.882  190.333
#  0.00  99.82  91.02  98.40  93.20   4127   68.473     37  121.882  190.355
#  0.00  99.82  12.67  99.12  93.20   4128   68.495     38  125.097  193.592
```

`O` 接近 99%，`FGC` 持续增加，同时 `M`（Metaspace）并没有异常，先排除动态生成类导致的元空间问题。

## 找到持有者：histo 与堆转储

线上高峰期不适合直接导堆，我先在低峰期用 `jmap -histo:live` 看存活对象排行。注意这个命令会先触发一次 Full GC，等于人为制造一次停顿，白天别随便敲。直方图里 `byte[]` 和业务 DTO 排得很高，但这只是症状，真正要回答的问题是“谁还引用着它们”。

于是用 `jmap -dump:format=b,file=/tmp/export.hprof 21473` 导了一份堆快照，丢进 MAT 看支配树（Dominator Tree）和 Leak Suspects。很快定位到一个名为 `ReportCache` 的静态 `ConcurrentHashMap`：导出任务按“租户 + 账期”把查询结果对象整个缓存起来，只 put 不 remove，连过期时间都没有。服务刚启动时看着正常，跑上几天后不同租户的账期组合越积越多，最后把老年代堆满。原代码大致是这样：

```java
private static final Map<String, ReportData> CACHE = new ConcurrentHashMap<>();

public ReportData load(String tenantId, String period) {
    String key = tenantId + ":" + period;
    return CACHE.computeIfAbsent(key, k -> queryFromDb(tenantId, period));
}
```

报表数据单条不大，但组合是无限增长的，本质上就是内存泄漏。导出本身是低频操作，只需要短时间防重或给前端轮询结果用，根本不需要永久驻留。改法是用 Guava 的有界本地缓存，限制条数和写入后的存活时间，并把大结果集改成流式写 Excel，避免一次性在堆里拼出一个十几兆的对象：

```java
private static final LoadingCache<String, byte[]> EXPORT_CACHE = CacheBuilder.newBuilder()
        .maximumSize(200)
        .expireAfterWrite(10, TimeUnit.MINUTES)
        .build(new CacheLoader<String, byte[]>() {
            @Override
            public byte[] load(String key) {
                return buildExportFile(key); // 生成后落临时文件也可以
            }
        });
```

上线后老年代锯齿状回落，Full GC 基本消失。顺带还发现另一个隐患：导出接口没有分页上限，有人在页面选择了一年数据，`SELECT` 出来的行全部塞进 `List`，这类“大对象”不会慢慢泄漏，但单次分配就能把新生代打穿，直接晋升老年代。

## 调参与排查顺序

这次踩坑让我把顺序固定下来：先确认现象和回收原因，再找对象持有者，修代码，最后才是调参数。GC 日志里的触发原因也很有用，`Allocation Failure` 是新生代空间不足，`Promotion Failed` 是对象升老年代失败，`Concurrent Mode Failure` 是 CMS 并发标记还没做完老年代就满了，后者往往要配合 `-XX:CMSInitiatingOccupancyFraction` 提前触发，但单独设置这个比例只对最初的几次 CMS 周期有意义，JVM 之后会自行调整阈值，想固定使用必须同时加 `-XX:+UseCMSInitiatingOccupancyOnly`。

参数上只保留了几条明确有用的：

```bash
java -Xms2g -Xmx2g -XX:MetaspaceSize=128m -XX:MaxMetaspaceSize=256m \
     -XX:+UseConcMarkSweepGC \
     -XX:+PrintGCDetails -XX:+PrintGCDateStamps -Xloggc:/opt/logs/export-gc.log \
     -XX:+HeapDumpOnOutOfMemoryError -XX:HeapDumpPath=/opt/logs/ \
     -jar export.jar
```

几个常见误区值得记下来。`-Xms` 和 `-Xmx` 设成一样，避免运行期扩缩容带来的抖动；`-Xmn` 不要随手调大，新生代太大会挤压老年代，CMS 更容易发生并发模式失败；`-XX:+HeapDumpOnOutOfMemoryError` 建议常开，但磁盘要留够空间，否则真出事时 dump 写到一半把磁盘打满更麻烦。线上如果条件允许，用 G1 会比 CMS 少一些碎片化的烦恼，但 Java 8 上它不是默认回收器，小堆、低延迟场景是否值得切换，最好先用同样的日志和压测对比，而不是看别人说 G1 好就换。

最后留一条排查清单：看 `jstat` 和老年代回收后的水位区分泄漏与峰值；用 MAT 的支配树找 retained heap 最大的对象，再沿着 GC Roots 引用链确认持有者；确认是业务代码问题后加容量边界；最后才动堆和收集器参数。顺序反了，很容易像我最开始那样，把一次内存泄漏调成了“更慢的 Full GC”。
