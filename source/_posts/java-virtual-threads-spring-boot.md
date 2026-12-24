---
title: "Java 虚拟线程实战：Tomcat 与 Spring Boot 适配"
date: 2024-01-08 20:19:00
description: "讲清虚拟线程的调度模型与 pinning 问题，演示 Java 21 与 Spring Boot 3.2/Tomcat 的开启方式，分析连接池、并发控制与 CPU 密集场景的边界。"
categories:
  - 后端开发
tags:
  - Java
  - 虚拟线程
cover: /img/covers/java-virtual-threads-spring-boot.svg
---

Spring Boot 3.2 用一行配置就能把内嵌 Tomcat 的请求处理切到虚拟线程，但打开开关后常见的情况是：用睡眠模拟慢下游时吞吐提升明显，换成真实链路 QPS 只涨一点，P99 反而抖得厉害。问题通常不在虚拟线程本身，而在瓶颈换了位置：线程不再是限制，数据库连接池、下游限流和被 `synchronized` 卡住的载体线程接管了瓶颈。

要用好这项特性，先得弄清楚它改变了什么、没改变什么。

<!-- more -->

## 调度模型：载体线程与挂载

虚拟线程是 JDK 21 转正的特性（JEP 444）。它仍然是一个 `java.lang.Thread`，用法和普通平台线程几乎一样，但不再一一对应操作系统线程。运行时维护一组载体线程（carrier threads），本质是一个工作窃取的 ForkJoinPool，默认并行度等于可用 CPU 核数，可以用系统属性 `jdk.virtualThreadScheduler.parallelism` 调整。这个池和并行流使用的公共池是分开的，前者工作窃取采取 FIFO，后者是 LIFO。

虚拟线程在载体线程上运行，遇到会挂起的阻塞操作时，例如 Socket 读写、`Thread.sleep`、锁等待，JVM 会把它的栈从载体线程上卸下（unmount），栈帧保存在堆里，载体线程转去执行别的虚拟线程，等阻塞结束再挂载回来。这也是它能支撑大量并发等待的原因：栈在堆上，创建成本低，不需要像平台线程那样预占一大块系统栈。需要留意的是，并非所有阻塞都会让出载体线程。JDK 21 里很多文件系统操作、`Object.wait()` 和原生方法仍然会占住载体线程；JDK 会通过临时扩充载体线程池来兜底，上限由 `jdk.virtualThreadScheduler.maxPoolSize` 控制，默认是 256。真正把并发拉满之后，如果这些兜底线程也被占满，吞吐就会撞墙。

纯 CPU 循环不会让出载体线程，并发度超过 CPU 核数只会增加上下文切换开销。使用约定也和平台线程有几处不同：不要池化虚拟线程，用 `Executors.newVirtualThreadPerTaskExecutor()` 为每个任务新建即可，池化会限制并发并带来状态复用污染；虚拟线程始终是守护线程，优先级设置无效；`ThreadLocal` 仍然可用，但百万级虚拟线程各持一份会迅速吃光内存，不要在里面放大缓冲对象，JDK 21 里 `ScopedValue` 还是预览特性，一时替不了；依赖阻塞语义的老库和 JDBC 驱动需要确认兼容性。

## Spring Boot 3.2 与 Tomcat 适配

虚拟线程的运行前提是 Java 21，Spring Boot 3.2 的基线仍然是 Java 17，只升级框架、没升级运行时的话开关不会生效。满足条件后，设置属性即可让内嵌 Tomcat 和 Jetty 为每个请求创建虚拟线程：

```yaml
spring:
  threads:
    virtual:
      enabled: true
  datasource:
    hikari:
      maximum-pool-size: 10
      connection-timeout: 3000

server:
  tomcat:
    threads:
      max: 200   # 开启虚拟线程后不再作为并发上限
```

这个开关影响的不只是 Web 容器。Boot 3.2 会把 `applicationTaskExecutor` 换成基于虚拟线程的 `SimpleAsyncTaskExecutor`，`@Async` 和 Spring MVC 异步请求都会走到它；不过 WebFlux 的阻塞调度走的是 Reactor 的 `Schedulers.boundedElastic()`，不会随这个开关自动切到虚拟线程，需要单独配置 JVM 参数 `-Dreactor.schedulers.defaultBoundedElasticOnVirtualThreads=true`。`taskScheduler` 也会换成 `SimpleAsyncTaskScheduler`，Kafka 和 RabbitMQ 监听容器、Redis 集群执行器同样会改用虚拟线程执行器。要注意 `spring.task.execution.*` 里那些线程池参数会失效，如果你定义了自定义的 `AsyncTaskExecutor` Bean，自动配置会退让，虚拟线程改造就需要自己接上。另外虚拟线程都是守护线程，如果需要靠非守护线程撑住 JVM，可以设置 `spring.main.keep-alive=true`。

打开开关之后，`server.tomcat.threads.max` 不再限制并发请求数，Tomcat 会为每个请求建一个虚拟线程。不做限制的话，瞬间涌入的大量请求会一起冲向连接池和下游服务，把对方打垮，自己则在获取连接时排到超时。并发控制要做在资源入口，限制虚拟线程数量没有用：

```java
@Service
public class InventoryClient {
    // 下游只承受 50 个并发调用，用信号量做隔离
    private final Semaphore permits = new Semaphore(50);
    private final HttpClient http = HttpClient.newHttpClient();

    public String fetch(String sku) throws Exception {
        permits.acquire();
        try {
            HttpRequest req = HttpRequest.newBuilder()
                    .uri(URI.create("http://inventory.example.com/api/sku/" + sku))
                    .timeout(Duration.ofSeconds(2))
                    .build();
            // 同步 send 等待响应时会挂起虚拟线程，不必改成回调风格
            return http.send(req, HttpResponse.BodyHandlers.ofString()).body();
        } finally {
            permits.release();
        }
    }
}
```

JDBC 仍然是同步 API，配合虚拟线程没问题，但连接池大小要按数据库承载能力来定。常见错误是把虚拟线程当成“无限并发”，顺手把连接池也开到几百，结果只是把排队从 Tomcat 挪到了数据库。连接池的获取超时要设短，失败要显式降级，否则请求会在获取连接上安静地排很久。

## Pinning、连接池与排查

JDK 21 上，虚拟线程在 `synchronized` 块或方法内部阻塞时无法卸下载体线程，载体线程会跟着一起卡住，这被称为 pinning。少量 pinning 只会浪费一点线程，但如果所有载体线程都被 pin 住，其他虚拟线程就无法被调度，表现为请求大量堆积甚至假死。一段代码就能在 JDK 21 上 pin 住载体线程一百毫秒：

```java
// 不推荐：synchronized 包住阻塞调用
synchronized (lock) {
    Thread.sleep(100);          // 或一次 JDBC 查询
}

// 推荐：换成 ReentrantLock，阻塞时虚拟线程可以正常卸载
lock.lock();
try {
    Thread.sleep(100);
} finally {
    lock.unlock();
}
```

原生方法和 JNI 调用也会 pin 住载体线程，类初始化、静态块里的锁竞争同样要留意。JDBC 驱动和老框架是重点排查对象：比较新的 PostgreSQL JDBC 已经减少了热路径上的 `synchronized`，而 MySQL Connector/J 8.2 内部核心通信路径仍存在 `synchronized` 导致的 pinning，上线前必须用 JFR 或 `jdk.tracePinnedThreads` 对真实查询链路实测。改造原则很直接：临界区里不要做阻塞 IO，必须互斥时优先用 `ReentrantLock`，持续升级驱动和工具库，并结合连接池上限与压测评估 pinning 影响。

排查 pinning 可以从三个工具入手。启动时加 `-Djdk.tracePinnedThreads=full`，发生 pinning 时会在日志里打印调用栈，适合在测试环境快速定位；JFR 的 `jdk.VirtualThreadPinned` 事件默认开启，阈值为 20 毫秒，可以录制分析；`jcmd <pid> Thread.dump_to_file -format=json <file>` 能导出包含平台线程和虚拟线程的线程转储，而且不会暂停应用，适合线上抓现场。async-profiler 之类的工具也能看载体线程到底耗在什么调用上。

## 适用场景与启用顺序

虚拟线程适合大量并发、请求时间主要花在等待 IO、且瓶颈可以通过水平扩展解决的服务，比如聚合多个下游接口的 BFF、网关类接口。对以 CPU 计算为主，或者数据库本身已经饱和的服务，收益非常有限。另外，`CompletableFuture.supplyAsync` 不传执行器时用的是公共 ForkJoinPool，`parallelStream` 也仍然是平台线程并行，这些路径不会因为打开了 Boot 开关就自动虚拟线程化，需要显式传入虚拟线程执行器。

比较稳妥的启用顺序是：先升级到 JDK 21 和 Spring Boot 3.2，从一个 IO 密集服务开始打开开关，压测对比吞吐和 P99；同时开启 pinning 追踪和 JFR，逐个修掉 `synchronized` 阻塞与长事务；给每个下游入口补上信号量或限流，给连接池设好获取超时；确认驱动和常见库不再 pin 或者 pin 的影响可控，再扩大范围。把这几步走完，虚拟线程带来的才是可预测的并发能力；跳过它们，只会换来又一轮难以归因的尾延迟抖动。

## 参考文档

- [JEP 444: Virtual Threads](https://openjdk.org/jeps/444)
- [Java SE 21 Core Libraries — Virtual Threads](https://docs.oracle.com/en/java/javase/21/core/virtual-threads.html)
- [Java SE 21 API — Executors](https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/concurrent/Executors.html)
- [Spring Boot 3.2.1 Reference — Virtual Threads](https://docs.spring.io/spring-boot/docs/3.2.1/reference/html/features.html#features.spring-application.virtual-threads)
- [Spring Blog — Embracing Virtual Threads](https://spring.io/blog/2022/10/11/embracing-virtual-threads/)
