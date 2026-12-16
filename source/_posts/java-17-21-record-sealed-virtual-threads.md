---
title: "Java 17/21 新特性：Record、Sealed Class 与虚拟线程"
date: 2023-10-07 21:10:00
description: "整理 Java 17 到 21 落地的 Record、Sealed Class 与模式匹配，并用示例演示虚拟线程的用法，重点讨论固定载体线程、池化和上下游限流等实践边界。"
categories:
  - 后端开发
tags:
  - Java
  - 新特性
cover: /img/covers/java-17-21-record-sealed-virtual-threads.svg
---

项目从 Java 11 升到 17，再从 17 升到 21，最初我对新特性的态度是“语法糖而已，不急”。真正改变看法的是两件事：一是用 sealed interface 加 switch 模式匹配重写了支付结果的分支处理，新增一种结果类型时编译器直接把所有没覆盖的 switch 标红；二是把几个 I/O 密集的同步接口换到虚拟线程上跑，代码结构没动，吞吐上升明显，但中间因为 `synchronized` 固定载体线程踩了坑。

Java 17 是 LTS，Java 21 在 2023 年 9 月发布并成为下一个 LTS。这个时间点很适合系统地梳理这些特性：哪些能立刻用，哪些有版本限制，哪些只是预览。

<!-- more -->

## Record 与 Sealed Class：把数据形状写进类型

Record 用一行声明替代了 getter、`equals`、`hashCode`、`toString` 的样板代码，适合作为不可变的值对象和 DTO。它支持紧凑构造器做参数校验，也可以实现接口和定义普通方法，但不能再继承其他类。

```java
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

Sealed Class（密封类）和 Sealed Interface 用来限制“谁能实现这个类型”。`permits` 子句列出允许的子类型，子类型自己必须是 `final`、`sealed` 或 `non-sealed`。它和 switch 模式匹配是配套的：编译器知道所有可能的子类型，于是能检查 switch 是否穷尽，而不需要写默认分支来兜底。

```java
sealed interface PaymentResult permits Paid, Declined, Pending {}

record Paid(String transactionId, long amount) implements PaymentResult {}
record Declined(String code, String reason) implements PaymentResult {}
record Pending(Instant retryAt) implements PaymentResult {}

static String describe(PaymentResult result) {
    return switch (result) {
        case Paid p -> "paid " + p.transactionId() + ": " + p.amount();
        case Declined d -> "declined " + d.code() + ": " + d.reason();
        case Pending(var retryAt) -> "pending until " + retryAt;
    };
}
```

最后一行用到了 Java 21 正式落地的记录模式（Record Pattern），可以直接把 record 的组件解构出来；switch 模式匹配本身在 17 到 20 是预览特性，21 才成为标准语言特性。如果项目还编译在 17 上，只能使用 `instanceof` 模式匹配，switch 里对 sealed 类型的穷尽检查要等到 21 才能无开关使用。生产项目没必要为了尝鲜在 17 上打开预览开关，预览特性在小版本间可能改 API。

我的使用边界是：Record 用在 Controller 出入参、领域事件、查询结果这些短生命周期场景；需要 JPA 实体或可变状态的仍用普通类。Sealed 适合状态机、结果类型、AST 这类闭集合，不适合需要给外部扩展的插件接口，否则每加一个实现都要改声明方。

## 虚拟线程：不要池化，用信号量限流

JEP 444 的虚拟线程在 Java 21 正式转正。它的机制是：大量虚拟线程被调度到少量载体线程（carrier thread）上，载体线程默认是一个并行度等于 CPU 核数的 ForkJoinPool；当虚拟线程执行阻塞式 I/O 或 `sleep` 时，JVM 把它从载体线程卸载，载体线程转去执行其他虚拟线程。因此为每个请求创建一个虚拟线程的成本很低，不必再靠线程池复用线程。

```java
try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
    List<Future<OrderView>> futures = orderIds.stream()
            .map(id -> executor.submit(() -> orderService.load(id)))
            .toList();

    List<OrderView> views = new ArrayList<>();
    for (Future<OrderView> f : futures) {
        views.add(f.get());
    }
}
```

`newVirtualThreadPerTaskExecutor` 每次提交都新建虚拟线程，关闭 executor 会等待任务结束，配合 try-with-resources 用起来很干净。它适合替换传统线程池处理同步 HTTP 调用、数据库查询这类“线程大部分时间在等待”的场景，对 Spring MVC 这种一请求一线程的编程模型尤其友好，不需要为了并发去改写成 WebFlux。

但“无限并发”会直接把下游打垮。一个接口如果一次 fan-out 几千个查询，应用侧线程不贵，数据库连接池却瞬间耗尽。所以必须用 Semaphore 或连接池做背压：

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

另外，不要再用 `Executors.newFixedThreadPool` 去创建虚拟线程工厂并池化它们。虚拟线程本来就是廉价的，池化只会让被阻塞的任务占着池位、降低并发，失去意义。旧代码里很多 `ThreadLocal` 缓存也需要注意：过去线程数固定所以缓存规模可控，虚拟线程数量上去后每个线程一份 ThreadLocal 副本可能迅速吃掉堆内存。

## 固定载体线程：虚拟线程目前最大的坑

在 Java 21 中，如果虚拟线程在 `synchronized` 块内发生阻塞，它无法从载体线程卸载，会“钉住”（pin）载体线程，效果退化回平台线程。大量请求同时进入被 `synchronized` 保护的慢路径时，载体线程被占满，其他虚拟线程全部排队。

排查方式是启动参数加 `-Djdk.tracePinnedThreads=full`，发生 pinning 时打印调用栈。热路径里的 `synchronized` 可以改造成 `ReentrantLock`，它在 Java 21 中已对虚拟线程友好。但问题不止业务代码：一些老版本 JDBC 驱动、加密库、`ZipFile` 内部也用 `synchronized`，升级前要实际压测，不能只看代码里有没有 synchronized。JFR 也能记录虚拟线程的固定事件，适合线上观察。

其他边界：

- **CPU 密集型任务不适合虚拟线程**。它解决的是线程等待的成本，不是算力。纯计算任务用固定数量的平台线程即可。
- **监控和线程名**。虚拟线程默认名称不直观，可通过 `Thread.ofVirtual().name("order-", 0).factory()` 命名，日志和指标里要能区分。
- **依赖库兼容性**。Servlet 容器、连接池、HTTP 客户端要确认原生支持虚拟线程，避免内部用 `ThreadLocal` 或 synchronized 造成退化。

## 升级到 17/21 的现实路径

从 Java 11 升 17 时，语言层面几乎没有阻碍，真正的成本在依赖：Spring Boot 3 把基线抬到 Java 17，同时从 `javax.*` 切到 `jakarta.*`，如果暂时留在 Spring Boot 2.7，Java 17 也可以直接运行，不一定急着上 3。字节码工具链（ASM、ByteBuddy、Mockito、JaCoCo）和 Lombok 要先升级，Lombok 对新版本 Java 的支持受版本影响很大。

构建脚本里用 `--release 17` 或 `--release 21` 而不是 `-source/-target`，可以确保编译时对 JDK API 的检查一致。对虚拟线程的引入，我的建议是先挑一个低风险、I/O 密集的查询接口做灰度，开启 pinning 日志并压测，同时确认数据库连接池、下游限流都配置正确，再逐步推广。新特性本身不难，难的是把旧代码和第三方库的隐式假设找出来。
