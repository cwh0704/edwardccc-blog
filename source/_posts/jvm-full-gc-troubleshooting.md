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

## 先看 GC 日志：识别退化与存活基线

这个示例导出服务跑在 Java 8 上，启动参数开着 `-XX:+UseConcMarkSweepGC`、`-XX:+PrintGCDetails` 和 `-XX:+PrintGCDateStamps`，堆大小固定为 2g（新生代 512m，老年代 1536m）。为了复现问题，在本地压测环境模拟持续多租户导出请求，很快就能在日志里看到典型的退化链路。

### CMS 并发失败到 Serial Old 退化日志

在老年代水位逼近阈值后，日志连续出现了 Young GC 晋升、CMS 并发标记启动以及最终的 `concurrent mode failure`：

```text
2019-07-10T15:41:52.104+0800: 18405.448: [GC (Allocation Failure) 2019-07-10T15:41:52.104+0800: 18405.448: [ParNew: 441280K->52416K(471872K), 0.0412830 secs] 1698412K->1392184K(2044736K), 0.0414102 secs] [Times: user=0.14 sys=0.01, real=0.04 secs]
2019-07-10T15:42:04.319+0800: 18417.663: [GC (CMS Initial Mark) [1 CMS-initial-mark: 1418920K(1572864K)] 1560214K(2044736K), 0.0384115 secs] [Times: user=0.11 sys=0.00, real=0.04 secs]
2019-07-10T15:42:04.358+0800: 18417.702: [CMS-concurrent-mark-start]
2019-07-10T15:42:08.912+0800: 18422.256: [GC (Allocation Failure) 2019-07-10T15:42:08.912+0800: 18422.256: [ParNew (promotion failed): 469504K->469504K(471872K), 0.0681294 secs][CMS2019-07-10T15:42:09.104+0800: 18422.448: [CMS-concurrent-mark: 4.682/4.746 secs] [Times: user=8.92 sys=0.18, real=4.75 secs]
 (concurrent mode failure): 1561088K->1539412K(1572864K), 3.2145678 secs] 2030592K->1539412K(2044736K), [Metaspace: 82112K->82112K(1132544K)], 3.2830101 secs] [Times: user=3.29 sys=0.02, real=3.28 secs]
```

拆开这几行就能看出全貌。第一行 `ParNew` 回收后，整堆占用从 1698M 降到 1392M，但减去新生代剩下的 52M，老年代已经从 1257M 涨到了 1339M，单次 Young GC 就有超过 80M 对象晋升老年代。几秒后老年代越过阈值触发 `CMS Initial Mark`，并发标记还没来得及走完，下一次 `ParNew` 就遇到 `promotion failed`，紧接着爆发 `concurrent mode failure`。

CMS 并发周期被迫中断，退化为单线程的 Serial Old 收集器执行压缩式 Full GC，耗时 3.28 秒。更扎眼的数字在箭头右侧：老年代从 1561088K 只降到 1539412K，回收掉的空间还不到 22M。几乎所有对象都是存活状态，单纯扩堆只会让单次压缩停顿变得更长。

### 用 jstat 观察连续水位趋势

用 `jstat -gcutil` 按两秒间隔连续采样，可以直观确认老年代基线是不是一路单调上涨：

```bash
jstat -gcutil 21473 2000 6
#   S0     S1     E      O      M     CCS    YGC     YGCT    FGC    FGCT     GCT
#  0.00  98.14  41.20  90.24  93.20  91.44   4124   68.382     36  118.610  186.992
#  0.00  99.45  86.71  93.88  93.20  91.44   4125   68.421     36  118.610  187.031
# 99.60   0.00  24.18  96.15  93.20  91.44   4126   68.462     37  118.649  187.111
#  0.00  99.82  78.34  98.40  93.20  91.44   4127   68.504     37  118.649  187.153
#  0.00  99.82  99.51  99.25  93.20  91.44   4128   68.572     38  121.932  190.504
#  0.00   0.00  11.04  97.87  93.20  91.44   4128   68.572     38  121.932  190.504
```

`S0`/`S1` 频繁打满到 99% 以上，Survivor 区装不下存活对象，大量短命对象在达到年龄阈值前就通过动态年龄判定或担保机制提前进了老年代。`O` 从 90.24% 涨到 99.25%，第 38 次 `FGC` 发生后 `FGCT` 暴涨 3.28 秒，而回收后的 `O` 依然停在 97.87%。`M`（Metaspace）和 `CCS`（压缩类空间）纹丝不动，可以直接排除动态代理类或类加载器泄漏。

查看 `jstat` 时要注意一个统计细节：在 CMS 模式下，`FGC` 会把每个 CMS 周期里的 Initial Mark 和 Final Remark 两次 STW 也计入计数，一个完整的正常 CMS 周期会让 `FGC` 加 2。判断到底发生了多少次退化 Full GC，必须和 GC 日志里的 `[Full GC` 或 `concurrent mode failure` 交叉核对，也可以用 `jstat -gccause` 查看最近一次 GC 的触发原因。

### 分清三类 Full GC 诱因：泄漏、晋升与碎片

动手导堆之前，光靠连续的 GC 日志就能把 CMS 下的 Full GC 归成三类典型形态，避免把排查方向走反。

内存泄漏型 Full GC 的特征最明显：每次回收之后老年代存活水位几乎不降，或呈阶梯状单调抬升，最终卡在 95% 以上反复触发压缩回收。本案例里的导出服务就属于这种形态。

对象晋升过快或大对象突刺的表现则截然不同：Full GC 后老年代占用能大幅回落（比如从 92% 跌回 30%），但十几分钟后又迅速涨满。常见原因是 Survivor 空间过小导致存活对象提前晋升，或业务代码单次分配了几十兆的集合数组，可以临时加上 `-XX:+PrintTenuringDistribution` 观察各年龄段字节数和动态晋升阈值变化。

老年代内存碎片化更容易被误判。CMS 采用标记-清除算法，并发回收阶段不会整理移动对象。运行数天甚至数周后，即使老年代总占用率只有 60% 左右，新晋升的大对象依然可能找不到足够大的连续空闲块，直接触发 `promotion failed` 并退化为 Serial Old 压缩，此时可开启 `-XX:PrintFLSStatistics=1` 查看空闲链表中最大连续块的尺寸。

## 定位对象持有者：histo 与 MAT 引用链

确认存活基线失控后，下一步是找出到底是哪类对象占住了老年代、又是谁在死死引用它们。

### 存活对象直方图采样

在本地压测或低峰期节点上，可以先用 `jmap -histo:live` 拉取存活对象分布。命令带 `:live` 参数会先触发一次 Full GC，线上高峰期不要随意执行，避免人为拉长接口抖动。

```bash
jmap -histo:live 21473 | head -n 14
#  num     #instances         #bytes  class name
# ----------------------------------------------
#    1:         31842     1284921600  [B
#    2:        482910      118422144  [C
#    3:        479105       11498520  java.lang.String
#    4:        196400        9427200  com.example.export.ExportRow
#    5:         32104        2568320  com.example.export.ReportData
#    6:         31890        1020480  java.util.concurrent.ConcurrentHashMap$Node
#    7:         24112         964480  java.util.ArrayList
#    8:          4120         684320  [Ljava.lang.Object;
#    9:          8920         428160  java.util.HashMap$Node
#   10:          1024         262144  [Ljava.util.concurrent.ConcurrentHashMap$Node;
```

排在第一的 `[B`（`byte[]`）独占了 1.28 GB，实例数 31,842 个，与第 5 行的 `ReportData`（32,104 个）和第 6 行的 `ConcurrentHashMap$Node`（31,890 个）数量级几乎一一对应。直方图只能给出症状，要坐实引用关系仍需导出堆快照：

```bash
# 不带 :live 会包含未回收垃圾，文件略大但少一次 Full GC 停顿
jmap -dump:format=b,file=/tmp/export.hprof 21473
# 同样可以用 jcmd 触发
jcmd 21473 GC.heap_dump /tmp/export.hprof
```

### MAT Dominator Tree 与 GC Roots 回溯

把 `export.hprof` 导入 Eclipse MAT，打开 Dominator Tree 按 Retained Heap 倒序排列，头号支配节点就是 `ConcurrentHashMap`，其下聚合了 1.38 GB 的深堆内存。右键执行 `Path To GC Roots -> exclude all phantom/weak/soft etc. references`，可以清晰还原强引用链：

```text
GC Root: System Class (com.example.export.ReportCacheManager)
  └─ static field CACHE : java.util.concurrent.ConcurrentHashMap   [Retained: 1.38 GB]
       └─ table : ConcurrentHashMap$Node[] (length = 65536)
            └─ [i] : ConcurrentHashMap$Node (key = "t_10482:2019-06")
                 └─ val : com.example.export.ReportData
                      ├─ payload : byte[] (~40 KB ~ 120 KB / entry)
                      └─ rows    : ArrayList<ExportRow>

次级热点 GC Root: Thread (http-nio-8080-exec-19, 正在执行年度导出)
  └─ stack local : java.util.ArrayList<ExportRow> (size = 185,000) [Retained: 94 MB]
       └─ elementData : Object[] -> ExportRow -> String (char[])
```

顺着两条 GC Root 链路对照源码，两处代码隐患一目了然。第一处是静态 `ConcurrentHashMap` 按“租户 + 账期”缓存整份报表，只放不删也没有过期淘汰：

```java
private static final Map<String, ReportData> CACHE = new ConcurrentHashMap<>();

public ReportData load(String tenantId, String period) {
    String key = tenantId + ":" + period;
    return CACHE.computeIfAbsent(key, k -> queryFromDb(tenantId, period));
}
```

单份报表几十 KB 看起来不起眼，租户和账期组合持续累加后就会把老年代慢慢填死。第二处隐患是导出接口未限制查询跨度，一次性把十几万行 `ExportRow` 装进 `ArrayList`，这种单次大对象分配瞬间打穿新生代并直接晋升老年代，在缓存已占满九成老年代的背景下成为压垮 CMS 的最后一根稻草。

### 读懂 Shallow Heap、Retained Heap 与安全采样

初次使用 MAT 时，很容易只盯 `Shallow Heap`（对象自身占用的浅堆字节数）。像 `ConcurrentHashMap` 这类容器外壳本身浅堆只有几十字节，真正吃内存的是它背后独占引用的数组、节点和载荷，这笔总量反映在 `Retained Heap`（回收该对象后能释放的深堆字节数）里。支配树默认按 Retained Heap 排序，可以直接揪出真正的内存大户。

线上环境做堆转储也要严守操作纪律。`jmap -dump` 会全程暂停应用线程，堆越大停顿越久，4g 堆落盘往往伴随十秒以上的无响应，甚至引起注册中心摘除或健康检查重启。稳妥做法是先从负载均衡摘除一台待排查节点的流量，确认磁盘剩余空间大于堆容量两倍后再执行转储；如果问题能在本地压测环境稳定复现，尽量把全量 dump 留在测试机上完成。

## 代码修复与前后压测对照

导出属于低频任务，缓存的目的只是短时间防重或承接前端轮询，完全不需要常驻堆内。修复时分两步处理：用 Guava `LoadingCache` 按字节权重限制内存上限并设置写入过期；同时把导出查询改成按主键游标分页读取、边查边写临时文件或流式输出响应，避免在堆内拼装完整结果集。

```java
private static final LoadingCache<String, byte[]> EXPORT_CACHE = CacheBuilder.newBuilder()
        .maximumWeight(64 * 1024 * 1024)              // 按字节权重限制，避免单条过大击穿内存
        .weigher((String k, byte[] v) -> v.length)
        .expireAfterWrite(10, TimeUnit.MINUTES)
        .build(new CacheLoader<String, byte[]>() {
            @Override
            public byte[] load(String key) {
                return buildExportFile(key); // 大文件建议落临时磁盘，缓存仅存路径
            }
        });
```

单靠 `maximumSize` 限制条数在值体积差异很大时并不可靠，1,000 条 10 KB 的数据和 1,000 条 2 MB 的数据占用天差地别，按字节权重控制上限更稳妥。

### 本地压测改造前后对照

在相同的本地压测环境（2g 堆、同样租户与账期导出流量、持续运行 1 小时）下重新采集 GC 日志，老年代水位和停顿变化非常直观。

修复后的正常 CMS 周期日志片段：

```text
2019-07-11T10:18:11.204+0800: 3214.088: [GC (Allocation Failure) [ParNew: 419520K->14812K(471872K), 0.0118420 secs] 612480K->207772K(2044736K), 0.0119510 secs]
2019-07-11T10:25:44.612+0800: 3667.496: [GC (CMS Initial Mark) [1 CMS-initial-mark: 1102416K(1572864K)] 1148902K(2044736K), 0.0091240 secs]
2019-07-11T10:25:46.108+0800: 3668.992: [CMS-concurrent-sweep: 0.412/0.418 secs]
```

改造前后的核心指标对比（本地 1 小时压测复现数据）：

| 观测指标 | 修复前（无界 Map + 全量加载） | 修复后（64MB 权重缓存 + 分页流式） |
| :--- | :--- | :--- |
| 回收后老年代存活水位 | 持续爬升至 97%~98% | 稳定回落至 18%~25% |
| 1 小时退化 Full GC 次数 | 4 次（全部触发 concurrent mode failure） | 0 次 |
| Young GC 单次耗时 | 40 ms ~ 70 ms（频繁晋升） | 10 ms ~ 15 ms |
| 接口 P99 响应时间 | 3,420 ms | 185 ms |

## 先修代码，再调参数

JVM 性能排障把顺序固定下来能省下大量试错时间：先读 GC 日志和 `jstat` 判断存活水位与触发原因，再借直方图与堆转储找准持有者并改代码，最后才结合压测微调收集器参数。顺序颠倒，只调堆大小和比例，往往只是把内存泄漏伪装成间隔更长、停顿更猛的 Full GC。

GC 日志括号里的触发原因各有指向：`Allocation Failure` 表示分配空间不足；`Promotion Failed` 说明老年代放不下新生代晋升的对象，常见于空间见底或 CMS 碎片化；`Concurrent Mode Failure` 表示并发清理跑不过业务分配速度，被迫退化为单线程全量压缩。

针对并发模式失败，可以用 `-XX:CMSInitiatingOccupancyFraction=70` 让 CMS 提前介入。单独配这一个参数仅对启动后的首次周期有效，后续 JVM 会按运行时统计自行调整触发比例，必须成对加上 `-XX:+UseCMSInitiatingOccupancyOnly` 才能把阈值固定住。

如果怀疑停顿来自安全点等待或大量弱/软引用清理，可以追加 `-XX:+PrintGCApplicationStoppedTime` 与 `-XX:+PrintReferenceGC` 做交叉定位。日常基线启动参数保持精简清晰即可：

```bash
java -Xms2g -Xmx2g -XX:MetaspaceSize=128m -XX:MaxMetaspaceSize=256m \
     -XX:+UseConcMarkSweepGC \
     -XX:CMSInitiatingOccupancyFraction=70 -XX:+UseCMSInitiatingOccupancyOnly \
     -XX:+PrintGCDetails -XX:+PrintGCDateStamps \
     -Xloggc:/opt/logs/export-gc.log \
     -XX:+HeapDumpOnOutOfMemoryError -XX:HeapDumpPath=/opt/logs/ \
     -jar export.jar
```

`-Xms` 与 `-Xmx` 设为相等能避免运行期堆扩缩容引入额外 Full GC；`-Xmn` 不宜盲目调大，新生代过宽会挤压老年代可用空间，反而更容易触发并发模式失败；`-XX:+HeapDumpOnOutOfMemoryError` 建议常开，同时确保 dump 目录剩余磁盘大于最大堆容量。在 Java 8 上，堆超过 4g 且碎片问题突出时，可以评估切换到 G1，但切换前后要用同样的压测流量对照 GC 日志中的停顿分位，确认收益后再上生产。

## 参考文档

- [Java 8 Garbage Collection Tuning Guide — Concurrent Mark Sweep (CMS) Collector](https://docs.oracle.com/javase/8/docs/technotes/guides/vm/gctuning/cms.html)
- [Java 8 Garbage Collection Tuning Guide — Garbage-First Garbage Collector](https://docs.oracle.com/javase/8/docs/technotes/guides/vm/gctuning/g1_gc.html)
- [Java 8 Garbage Collection Tuning Guide — Sizing the Generations](https://docs.oracle.com/javase/8/docs/technotes/guides/vm/gctuning/sizing.html)
- [Collecting and reading G1 garbage collector logs - part 2](https://www.redhat.com/en/blog/collecting-and-reading-g1-garbage-collector-logs-part-2)
- [GC forensics by example: multi-second pauses and allocation pressure](https://varoa.net/gc/jvm/java/garbage-collection/latency/gc-pause/2018/04/28/gc-analysis-by-example.html)
