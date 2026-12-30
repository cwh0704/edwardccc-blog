---
title: "Java 17/21 新特性：Record、Sealed Class 与虚拟线程"
date: 2023-10-07 21:10:00
description: "梳理 Java 17 到 21 的 Record、Sealed Class、模式匹配和虚拟线程，讲清版本边界、载体线程固定原因与排查方式，以及升级迁移中的依赖坑。"
categories:
  - 后端开发
tags:
  - Java
  - 新特性
cover: /img/covers/java-17-21-record-sealed-virtual-threads.svg
---

把服务从 Java 11 或 17 迁到 21，能明显改变代码写法的通常只有两类特性：一是 sealed 类型加 switch 模式匹配，把分支穷尽检查交回编译期；二是虚拟线程，让大量同步阻塞代码不改写成响应式也能拿到并发度。两者都有版本门槛和运行边界：switch 模式匹配到 21 才转正，虚拟线程在 `synchronized` 里阻塞时仍会固定载体线程。

Java 17 是 LTS，Java 21 在 2023 年 9 月发布并成为下一个 LTS。按语言特性、虚拟线程机制、pinning 排查和升级路径分开整理，重点放在版本门槛和线上会碰到的限制。

<!-- more -->

## Record 与 Sealed Class：把数据形状写进类型

Record 用一行声明替代 getter、`equals`、`hashCode`、`toString` 的样板代码，适合做不可变的值对象、DTO 和查询结果。所有字段隐式 `private final`，类本身是 `final`，不能继承其他类，但可以实现接口、定义实例方法。紧凑构造器用来做参数校验和归一化：

```java
import java.math.BigDecimal;
import java.util.Objects;

public record OrderLine(String sku, int quantity, BigDecimal unitPrice) {
    public OrderLine {
        Objects.requireNonNull(sku, "sku");
        if (quantity <= 0) {
            throw new IllegalArgumentException("quantity must be positive");
        }
        unitPrice = unitPrice == null ? BigDecimal.ZERO : unitPrice;
    }

    public BigDecimal subtotal() {
        return unitPrice.multiply(BigDecimal.valueOf(quantity));
    }
}
```

Record 的不可变是浅层的：如果组件里放了 `List` 或数组，调用方仍然可以修改它，需要拷贝或使用 `List.copyOf`。紧凑构造器里可以直接给参数重新赋值，编译器会把赋值写回到字段。

Sealed Class 和 Sealed Interface 用来声明闭集合：`permits` 列出允许的子类型，这些子类型必须在同一模块（或同一包）里，并且自己声明为 `final`、`sealed` 或 `non-sealed`；record 隐式是 `final`，所以可以直接作为 permitted 子类。它和 switch 模式匹配配套使用，编译器知道所有子类型后就能检查 switch 是否穷尽：

```java
sealed interface PaymentResult permits Paid, Declined, Pending {}

record Paid(String transactionId, long amount) implements PaymentResult {}
record Declined(String code, String reason) implements PaymentResult {}
record Pending(Instant retryAt) implements PaymentResult {}

final class PaymentDescriber {
    static String describe(PaymentResult result) {
        return switch (result) {
            case Paid p -> "paid " + p.transactionId() + ": " + p.amount();
            case Declined d -> "declined " + d.code() + ": " + d.reason();
            case Pending(var retryAt) -> "pending until " + retryAt;
        };
    }
}
```

示例最后一行用到 Java 21 转正的记录模式（Record Pattern），可以直接解构 record 组件；switch 模式匹配在 17 到 20 一直是预览特性，每个版本的语法细节都调整过，例如空值处理、守卫条件和 case 顺序。17 上要打开预览开关才能写，生产项目一般不会把预览语法带进主干。`instanceof` 模式匹配在 Java 16 已经转正，项目如果停在 17，这也是当时唯一不用预览开关就能用的模式匹配形式。

使用边界比较清楚：Record 适合 Controller 出入参、领域事件、查询结果这类短生命周期对象，不适合需要 JPA 实体代理或可变状态的场景；Sealed 适合状态机、结果类型、表达式树这类实现数量稳定的闭集合，不适合要给外部扩展的 SPI，否则每加一个实现都要改声明方并重新编译。

## 虚拟线程：便宜的线程，不等于无限并发

JEP 444 的虚拟线程在 Java 21 正式落地（19、20 为预览）。虚拟线程由 JVM 调度到少量载体线程（carrier thread）上执行，默认调度器是一个并行度等于可用 CPU 核数的 ForkJoinPool，也可以用 `jdk.virtualThreadScheduler.parallelism` 和 `jdk.virtualThreadScheduler.maxPoolSize` 调整。

当虚拟线程调用阻塞式 I/O、`Thread.sleep` 或等待 `java.util.concurrent` 的锁时，JVM 会把它从载体线程卸载，载体线程转去执行其他虚拟线程，所以单条请求开一个虚拟线程的成本很低。

```java
List<OrderView> loadAll(List<Long> orderIds) throws Exception {
    try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
        List<Future<OrderView>> futures = orderIds.stream()
                .map(id -> executor.submit(() -> orderService.load(id)))
                .toList();

        List<OrderView> views = new ArrayList<>();
        for (Future<OrderView> f : futures) {
            views.add(f.get());
        }
        return views;
    }
}
```

`newVirtualThreadPerTaskExecutor` 每次提交都新建虚拟线程，`ExecutorService` 实现了 `AutoCloseable`，关闭时会等待已提交任务结束，配合 try-with-resources 不会泄漏。它很适合替换传统线程池处理同步 HTTP 调用、数据库查询这类大部分时间在等待的任务，Spring MVC 这类一请求一线程的模型不需要为了并发改写成 WebFlux。

虚拟线程创建成本低，但下游并发容量没有随之增加。接口一次 fan-out 几千个查询时，数据库连接池仍可能耗尽，需要用 Semaphore 或连接池限制资源入口的并发：

```java
private static final Semaphore DB_PERMITS = new Semaphore(64);

OrderView loadWithLimit(long id) throws InterruptedException {
    DB_PERMITS.acquire();
    try {
        return jdbcTemplate.queryForObject(ORDER_SQL, orderRowMapper, id);
    } finally {
        DB_PERMITS.release();
    }
}
```

两个反模式要避开。用 `newFixedThreadPool` 配虚拟线程工厂把虚拟线程池化没有意义，池位会被阻塞中的任务占住，并发度反而降回线程池大小；需要限流的是稀缺资源（数据库连接、下游配额），不是虚拟线程本身。另一个是 `ThreadLocal` 缓存：过去线程数固定，每个线程一份副本规模可控；虚拟线程按请求创建后，`ThreadLocal` 的生命周期跟着请求走，若在线程上缓存大对象，内存会被大量实例放大。

21 里的 ScopedValue 还是预览特性，迁移期更实际的做法是收敛 `ThreadLocal` 使用范围并在请求结束时清理。

## 载体线程被固定时的表现与排查

Java 21 的虚拟线程在 `synchronized` 块或方法内阻塞时，无法从载体线程卸载，会钉住（pin）载体线程，退化成一个被占住的平台线程。请求集中进入被 `synchronized` 保护的慢路径（例如老式连接池、单例初始化、`synchronized` 的缓存加载）时，载体线程很快被占满，其他虚拟线程即使不抢同一把锁也只能排队。

排查分两步。测试或预发环境启动时加 `-Djdk.tracePinnedThreads=full`，发生 pinning 会打印完整调用栈；线上更稳妥的是用 JFR 的 `jdk.VirtualThreadPinned` 事件采样，配合 `jcmd <pid> Thread.dump_to_file -format=json <file>` 查看虚拟线程栈。

热路径里的 `synchronized` 优先改成 `ReentrantLock`，`java.util.concurrent` 下的锁在 21 里对虚拟线程是友好的。但只改业务代码还不够：老版本 JDBC 驱动、加密库、`ZipFile` 内部也可能用 `synchronized`，上线前要用真实流量压测并观察 JFR 事件。

还有几处边界要一并确认：

- CPU 密集型任务不适合虚拟线程。它节省的是线程等待成本，不增加算力，纯计算任务用固定大小的平台线程池更可控。
- 线程名和监控。虚拟线程默认名字不直观，可以用 `Thread.ofVirtual().name("order-", 0).factory()` 命名，日志和指标里才能区分；普通线程转储工具对虚拟线程的展示方式和平台线程不同，先确认监控系统能识别。
- 第三方库兼容性。Servlet 容器、连接池、HTTP 客户端和日志 MDC 实现都要确认原生支持虚拟线程；例如容器需要能把请求执行器切到虚拟线程，只在业务方法里 `new` 虚拟线程还不够，阻塞点仍可能在容器线程池上。

## 从 11/17 升到 21 的依赖与灰度

从 11 升 17 时语言层面几乎没有阻碍，成本集中在依赖。Spring Boot 3 把基线抬到 Java 17 并切到 `jakarta.*` 命名空间，如果还留在 Spring Boot 2.7，Java 17 也能直接运行，不必为了语言特性强行切 3。字节码工具链（ASM、Byte Buddy、Mockito、JaCoCo）和 Lombok 要优先升级，Lombok 对 JDK 内部 API 的依赖容易在新版本上出问题。

构建脚本用 `--release 17` 或 `--release 21`，而不是分开设置 `-source` 和 `-target`，这样编译期会按目标 JDK 的 API 签名检查，避免误用高版本方法。

虚拟线程的引入适合小步验证：挑一个低风险、以 I/O 等待为主的查询接口灰度，打开 pinning 日志，压测时同时看数据库连接池等待、下游限流和 JFR 固定事件，确认没有隐藏的 `synchronized` 热点再扩大范围。Record 和 sealed 类型可以跟着新代码自然铺开，不必专门做全量重构。迁移时还需检查旧代码和第三方库中“线程数等于并发度”的假设，确认它们是否把线程池大小当作下游并发上限。

## 参考文档

- [JEP 395: Records](https://openjdk.org/jeps/395)
- [JEP 409: Sealed Classes](https://openjdk.org/jeps/409)
- [JEP 441: Pattern Matching for switch](https://openjdk.org/jeps/441)
- [JEP 444: Virtual Threads](https://openjdk.org/jeps/444)
- [Inside Java — Virtual Threads: An Adoption Guide](https://inside.java/2023/09/20/virtual-threads-adoption-guide/)
