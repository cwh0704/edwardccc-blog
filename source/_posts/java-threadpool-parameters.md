---
title: "线程池核心参数与拒绝策略"
date: 2018-06-17 10:32:00
description: "从 ThreadPoolExecutor 的任务提交与线程创建流程出发，讲清核心线程数、队列、最大线程数和拒绝策略的配合关系，分析无界队列导致 OOM、任务异常丢失等问题并给出可落地的配置与监控方案。"
categories:
  - 后端开发
tags:
  - Java
  - 并发
cover: /img/covers/java-threadpool-parameters.svg
---

一个批量导入接口在本地压测时表现正常，任务量上来后偶发超时，随后进程内存持续上涨直到 OOM。看线程栈和堆快照才明白：线程池用的是 `Executors.newFixedThreadPool`，核心线程只有几个，任务队列却是无界的 `LinkedBlockingQueue`，请求全堆在队列里，同时大量任务对象占着内存。线程池并不是填个“大概十个线程”就完事，参数之间怎么配合，决定了它是帮忙还是埋雷。

<!-- more -->

## 任务提交后线程池做了什么

`ThreadPoolExecutor` 的构造方法有七个参数：核心线程数 `corePoolSize`、最大线程数 `maximumPoolSize`、空闲线程存活时间 `keepAliveTime` 及其单位、任务队列 `workQueue`、线程工厂 `threadFactory` 和拒绝策略 `handler`。任务通过 `execute` 提交后，判断顺序非常关键：

1. 当前线程数小于核心线程数，直接新建核心线程执行任务，即使有其他空闲线程；
2. 否则尝试把任务放入队列，入队成功就等待线程取走；
3. 队列满了且线程数小于最大线程数，才新建非核心线程执行；
4. 队列满且线程数达到最大值，执行拒绝策略。

第二和第三步的顺序说明，只有在**队列满**之后才会用到 `maximumPoolSize`。如果用的是无界队列，队列永远不会满，最大线程数就形同虚设，任务无限堆积。`newFixedThreadPool` 和 `newSingleThreadExecutor` 正是无界队列；`newCachedThreadPool` 用 `SynchronousQueue` 当队列、最大线程数是整型最大值，高峰时可能不断创建新线程，两者都不适合直接当业务线程池。

非核心线程空闲超过 `keepAliveTime` 会退出，核心线程默认不会，除非调用 `allowCoreThreadTimeOut(true)`。每个工作线程循环从队列取任务，取到后执行；`beforeExecute` 和 `afterExecute` 是空的钩子方法，可以重写来做耗时统计、上下文清理或者异常记录。

## 参数怎么定：队列、线程数和拒绝策略

先把队列换成有界的，再根据任务特性和下游承受能力设置线程上限。手写线程池虽然啰嗦，但每个参数都能解释得清：

```java
ThreadPoolExecutor executor = new ThreadPoolExecutor(
    8,                                   // corePoolSize：常规并发
    32,                                  // maximumPoolSize：突发时的上限
    60, TimeUnit.SECONDS,                // 非核心线程空闲回收时间
    new ArrayBlockingQueue<>(200),       // 有界队列，容量按可接受的排队量估算
    new ThreadFactory() {
        private final AtomicInteger seq = new AtomicInteger(1);
        @Override
        public Thread newThread(Runnable r) {
            return new Thread(r, "import-worker-" + seq.getAndIncrement());
        }
    },
    new ThreadPoolExecutor.CallerRunsPolicy() // 满了以后由提交线程执行，形成背压
);
```

线程数没有万能公式。CPU 密集型任务一般取 CPU 核数加一，多出来的一个用于个别线程偶发缺页时顶上；I/O 密集型可以用“核数 × (1 + 等待时间 / 计算时间)”估算，比如大部分时间在等数据库或远程接口，可以开到核数的数倍。但这个公式只是起点，真正上线前必须结合压测和下游容量调整：数据库连接池只有二十个，线程开两百个只是让两百个线程一起等连接，不如把队列排在应用层；线程数过多还会带来上下文切换和每个线程栈内存的开销。核心线程可以先调小，突发靠队列和扩容，用 `prestartAllCoreThreads()` 预热可以避免启动瞬间逐个创建线程的延迟。

四种内置拒绝策略的语义差别很大。`AbortPolicy` 是默认策略，直接抛出 `RejectedExecutionException`，调用方需要处理；`DiscardPolicy` 静默丢弃新任务，最容易淹没问题；`DiscardOldestPolicy` 丢掉队列里最老的再重试提交，可能丢的是重要任务；`CallerRunsPolicy` 让提交任务的线程自己执行，这样能自动降低生产速度形成背压，但部署在 Web 容器里时意味着工作线程被占住，要评估接口的可接受延迟。很多业务更适合自定义拒绝策略：记录日志和监控、把任务落盘或转投消息队列稍后补偿，或者快速失败返回降级结果。

## 异常、监控与常见坑

`execute` 和 `submit` 在异常上的表现不同，是很容易忽略的一点。`execute` 提交的任务抛异常时，工作线程会因未捕获异常终止并由线程池补一个新线程，异常交给线程的 `UncaughtExceptionHandler`，默认打印到标准错误。`submit` 会把任务包装成 `FutureTask`，异常被存进 Future，不调用 `get()` 就看不到任何报错，日志里也查不到；返回的 Future 如果直接丢掉，任务失败就被无声吞掉了。需要异步任务结果时记得 `get()`，或者用 `CompletableFuture.exceptionally` 之类做兜底；想统一记录异常就重写 `afterExecute` 检查异常，或者自定义线程工厂设置异常处理器。

```java
ExecutorService pool = Executors.newFixedThreadPool(4);
pool.execute(() -> {
    throw new RuntimeException("execute 异常可见");  // 线程退出，异常处理器输出
});
Future<?> future = pool.submit(() -> {
    throw new RuntimeException("submit 异常默认不可见");
});
// 不调用 future.get()，上面这个异常不会出现在日志里
```

监控方面至少关注活跃线程数、队列长度、已完成任务数和拒绝次数。队列持续增长说明消费能力不足，是雪崩前的信号；可以用 `getActiveCount()`、`getQueue().size()` 定时上报，或者把 ThreadPoolExecutor 相关指标交给 JMX。线程池也应按业务隔离：慢请求和快请求混在同一个池里，慢任务会把池占满，快任务只能排队，这就是舱壁隔离的思路。所有任务都往一个池里递归提交还要特别小心，父任务占着线程等子任务，而子任务在队列里排不到线程，池越大也照样死锁。最后，线程池里的线程会被复用，任务里设置的 ThreadLocal 值如果不在 `finally` 里清理，会被下一个任务读到，还可能持有大对象造成泄漏；应用关闭时调用 `shutdown()` 平滑退出并给 `awaitTermination` 设置超时，紧急情况再 `shutdownNow()` 中断线程。
