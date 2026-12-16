---
title: "Java 虚拟线程实战：Tomcat 与 Spring Boot 适配"
date: 2024-01-08 20:19:00
description: "讲清虚拟线程的调度模型与 pinning 问题，演示 Spring Boot 3.2 与 Tomcat 的开启方式，分析连接池、并发控制与 CPU 密集场景的实践边界。"
categories:
  - 后端开发
tags:
  - Java
  - 虚拟线程
cover: /img/covers/java-virtual-threads-spring-boot.svg
---

把服务升到 Spring Boot 3.2 后，我做的第一件事是在配置里加了一行 spring.threads.virtual.enabled: true，然后直接压测。结果有点意外：在模拟慢下游调用的场景下吞吐涨了不少，但在真实链路里 QPS 只涨了一点，P99 反而抖得厉害。排查下来，虚拟线程本身没问题，问题在于线程不再是瓶颈之后，瓶颈转移到了数据库连接池和几处 synchronized 块上。

要用好这项特性，得先理解它到底改变了什么、没改变什么。

<!-- more -->

## 调度模型：载体线程与挂载

虚拟线程是 JDK 21 转正的特性（JEP 444）。它仍然是一个 java.lang.Thread，用起来和普通线程几乎一样，但不再一一对应操作系统线程。运行时维护一个小的载体线程池（carrier threads），本质上是 ForkJoinPool，默认并行度等于 CPU 核数，可以通过系统属性调整。虚拟线程在载体线程上运行；当它执行阻塞操作时，例如 Socket 读写、Thread.sleep、锁等待，JVM 会把它的执行栈从载体线程上卸下（unmount），把栈帧存到堆里，载体线程则去跑其他虚拟线程，等阻塞结束再挂载回来。

这就是虚拟线程能撑起大量并发等待的关键：栈存放在堆上，创建成本低，不像平台线程那样预占一大块栈内存。但它只对「阻塞等待 IO 或定时」有效。如果虚拟线程在跑纯 CPU 循环，它不会让出载体线程，并发度超过 CPU 核数只会增加上下文切换。

使用上有几条和平台线程不同的约定：第一，不要池化虚拟线程，用 Executors.newVirtualThreadPerTaskExecutor() 为每个任务新建即可，池化反而会限制并发并带来复用污染；第二，虚拟线程默认是守护线程，优先级设置无效；第三，ThreadLocal 仍然可用，但每个虚拟线程都会持有一份，数量大时要注意内存，别在里面放很大的缓冲对象；第四，依赖阻塞语义的框架代码需要确认兼容性，尤其是老版本库。

## Spring Boot 3.2 与 Tomcat 适配

Spring Boot 3.2 提供了开关，让内嵌 Tomcat 的请求处理 executor 和应用的异步任务执行器改用虚拟线程：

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

需要注意，打开开关之后 server.tomcat.threads.max 不再限制并发请求数，Tomcat 会为每个请求创建一个虚拟线程。如果不做限制，瞬间涌入大量请求会一起涌向连接池、下游服务，把对方打垮，自己也会在连接获取上排队到超时。正确的做法是在资源入口做并发控制，而不是限制虚拟线程数量：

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
            // HttpClient 的同步 send 在 JDK 21 中对虚拟线程友好
            return http.send(req, HttpResponse.BodyHandlers.ofString()).body();
        } finally {
            permits.release();
        }
    }
}
```

JDBC 仍然是同步 API，配合虚拟线程是可行的，但连接池大小要按数据库承载能力来配，例如按 CPU 和磁盘并发实测，而不是开几百个连接。另外，数据库驱动和老框架里的同步块可能触发 pinning，见下一节。

## Pinning、连接池与排查

在 JDK 21 上，虚拟线程在一个 synchronized 块或方法内部阻塞时，无法卸下载体线程，而是把载体线程一起卡住，这被称为 pinning。如果所有载体线程都被 pin 住，其他虚拟线程就没法被调度，表现为请求大量堆积甚至假死。下面这段代码就会在 JDK 21 上 pin 住载体线程一百毫秒：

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

排查 pinning 可以加 JVM 参数 -Djdk.tracePinnedThreads=full，发生 pinning 时会在日志打印调用栈；更精细的方式是用 JFR 的 jdk.VirtualThreadPinned 事件，或者用 async-profiler 看载体线程都在等什么。常见的 pinning 来源包括 synchronized 里的 JDBC、JNI 调用、一些老的时间格式化工具类，以及类加载时的锁竞争。改造原则是：临界区里不要做阻塞 IO；确实需要互斥时用 ReentrantLock。

另外几个容易踩的点：一是 CPU 密集任务不适合用虚拟线程池，计算类工作还是用固定大小的平台线程池；二是监控面板上线程数不会暴涨，因为 Micrometer 和 JVM 线程指标主要统计平台线程，要观察虚拟线程数量和延迟分布；三是线程转储变了，jcmd 的 Thread.dump_to_file 可以把虚拟线程导出为 JSON 分析；四是下游连接池（数据库、Redis、HTTP 客户端）的 acquire timeout 要缩短并显式处理失败，否则请求会安静地排很久。

## 我的落地判断

虚拟线程最适合的场景是大量并发、每个请求中阻塞等待占比高、且瓶颈可以被水平扩展的服务，比如聚合调用多个下游的 BFF、网关类接口。对以 CPU 计算为主或数据库本身已经饱和的服务，它的收益非常有限。落地顺序建议是：升级到 JDK 21 和 Spring Boot 3.2，先选一个服务打开开关，压测前后对比吞吐和 P99，同时开启 pinning 日志，逐个修掉 synchronized 阻塞和连接池超时，再考虑扩大范围。
