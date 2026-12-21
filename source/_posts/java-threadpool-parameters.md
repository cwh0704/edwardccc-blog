---
title: "线程池核心参数与拒绝策略"
date: 2018-06-17 10:32:00
description: "从 ThreadPoolExecutor 的任务提交与线程创建流程出发，讲清核心线程数、队列、最大线程数和拒绝策略的配合关系，分析无界队列导致 OOM、任务异常丢失等问题并给出可执行的配置与监控方案。"
categories:
  - 后端开发
tags:
  - Java
  - 并发
cover: /img/covers/java-threadpool-parameters.svg
---

批量导入这类接口在低并发压测下往往表现正常，流量上来后却可能先超时、再内存持续上涨直到 OOM。常见原因之一是线程池用了 `Executors.newFixedThreadPool`：核心线程数固定，任务队列却是无界的 `LinkedBlockingQueue`，请求全堆在队列里，任务对象和结果一起占着内存。线程池不是填一个“大概十个线程”就够，参数之间的配合决定了它是缓冲还是埋雷。

<!-- more -->

## 任务提交后线程池做了什么

`ThreadPoolExecutor` 的构造方法有七个参数：核心线程数 `corePoolSize`、最大线程数 `maximumPoolSize`、空闲线程存活时间 `keepAliveTime` 及其单位、任务队列 `workQueue`、线程工厂 `threadFactory` 和拒绝策略 `handler`。任务通过 `execute` 提交后，判断顺序非常关键：

1. 当前线程数小于核心线程数，直接新建核心线程执行任务，即使有其他空闲线程；
2. 否则尝试把任务放入队列，入队成功就等待线程取走；
3. 队列满了且线程数小于最大线程数，才新建非核心线程执行；
4. 队列满且线程数达到最大值，执行拒绝策略。

从第 2、3 步的顺序可以看出，只有在**队列满**之后才会用到 `maximumPoolSize`。如果使用无界队列，队列永远不会满，最大线程数形同虚设，任务无限堆积。`newFixedThreadPool` 和 `newSingleThreadExecutor` 正是无界队列；`newCachedThreadPool` 用 `SynchronousQueue` 作为队列、最大线程数是 `Integer.MAX_VALUE`，高峰时可能不断创建新线程直到耗尽资源；`newScheduledThreadPool` 内部是延迟队列，同样没有容量上限。这些工厂方法在简单示例里方便，在业务代码里通常需要自己构造有界线程池。

非核心线程空闲超过 `keepAliveTime` 会退出，核心线程默认不会，除非调用 `allowCoreThreadTimeOut(true)`（要求存活时间大于 0）。每个工作线程循环从队列取任务，取到后先调用空的 `beforeExecute`，再执行任务，随后调用 `afterExecute`，退出时还有 `terminated` 钩子。这几个方法适合做耗时统计、上下文清理和异常记录。默认情况下核心线程也是按需创建的，调用 `prestartAllCoreThreads()` 可以提前启动避免初始请求的创建延迟。

## 线程数、队列与拒绝策略的配合

先把队列换成有界的，再根据任务特性和下游承受能力设置线程上限。手写线程池虽然啰嗦，但每个参数都能解释得清：

```java
ThreadPoolExecutor executor = new ThreadPoolExecutor(
    8,                                   // corePoolSize：常规并发
    32,                                  // maximumPoolSize：突发上限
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

线程数没有万能公式。CPU 密集型任务常取 CPU 核数加一，多出来的一个用于个别线程偶发缺页时顶上；I/O 密集型可以用“核数 × (1 + 等待时间 / 计算时间)”估算，大部分时间在等数据库或远程接口时可以开到核数的数倍。这个公式只是起点，上线前要结合压测和下游容量调整：数据库连接池只有二十个，线程开两百个只是让两百个线程一起等连接，不如把排队放在应用层；线程过多还会带来上下文切换和线程栈内存开销，Linux 64 位下默认每个线程栈大约 1MB，数量上去后不能只盯着堆内存。核心线程可以先调小，突发交给队列和扩容，或者用 `prestartAllCoreThreads()` 预热。

四种内置拒绝策略的语义差别很大。`AbortPolicy` 是默认策略，直接抛出 `RejectedExecutionException`，调用方需要处理；`DiscardPolicy` 静默丢弃新任务，最容易淹没问题；`DiscardOldestPolicy` 丢掉队列里最老的再重试提交，可能丢掉重要任务；`CallerRunsPolicy` 让提交任务的线程自己执行，能自动降低生产速度形成背压，但部署在 Web 容器里时意味着工作线程被占住，要评估接口能接受多少延迟，而且线程池已经关闭时它会直接丢弃任务。很多业务更适合自定义拒绝策略：记录日志和监控指标、把任务落盘或转投消息队列稍后补偿，或者快速失败返回降级结果。

## 任务异常的可见性与运行监控

`execute` 和 `submit` 在异常上的表现不同，是很容易忽略的一点。`execute` 提交的任务抛出未捕获异常时，工作线程会终止，线程池随后补一个新线程，异常交给线程的 `UncaughtExceptionHandler`，默认打印到标准错误。`submit` 会把任务包装成 `FutureTask`，异常被存进 Future，不调用 `get()` 就看不到任何报错，日志里也查不到；返回的 Future 如果直接丢掉，任务失败就被无声吞掉了。需要结果时记得调用 `get()` 并处理 `ExecutionException`，或者用 `CompletableFuture.exceptionally`、`whenComplete` 做兜底。重写 `afterExecute` 想统一记录异常时要注意，它的 `Throwable` 参数只在 `execute` 提交的任务异常终止时非空；`submit` 的异常被 `FutureTask` 捕获，`afterExecute` 收到的是 null，需要先判断 `r instanceof FutureTask` 再调用 `get()`，或者重写 `newTaskFor` 返回自定义 `FutureTask` 并在 `done()` 里记录异常，重写 `submit` 包一层 try/catch 也可以。

```java
ThreadPoolExecutor pool = new ThreadPoolExecutor(
        2, 2, 0L, TimeUnit.SECONDS, new ArrayBlockingQueue<>(10));
pool.execute(() -> {
    throw new RuntimeException("execute 异常可见");  // 线程终止，交给异常处理器
});
Future<?> future = pool.submit(() -> {
    throw new RuntimeException("submit 异常默认不可见");
});
// 不调用 future.get()，这个异常不会出现在日志里
// future.get() 会抛出 ExecutionException，cause 才是原始异常
```

监控方面至少关注活跃线程数、池大小、队列长度、已完成任务数和拒绝次数。队列持续增长说明消费能力不足，是雪崩前的信号；可以用 `getActiveCount()`、`getPoolSize()`、`getQueue().size()`、`getCompletedTaskCount()` 定时上报，或者通过 JMX、指标库采集。`ThreadPoolExecutor` 没有现成的拒绝计数 getter，需要在自定义 `RejectedExecutionHandler` 或重写 `rejectedExecution` 里累加；`getLargestPoolSize()` 能看出历史峰值是否接近上限。线程池也应按业务隔离：慢请求和快请求混在同一个池里，慢任务会把池占满，快任务只能排队，舱壁隔离说的就是这种情况。所有任务都往一个池里递归提交还要特别小心，父任务占着线程等子任务，而子任务在队列里排不到线程，池再大也会死锁。

线程池里的线程会被复用，任务里设置的 `ThreadLocal` 值如果不在 `finally` 里清理，会被下一个任务读到，还可能持有大对象造成泄漏。应用关闭时调用 `shutdown()` 停止接收新任务，配合 `awaitTermination` 等待已提交任务完成并设置超时，紧急情况再 `shutdownNow()`，它会尝试中断工作线程并把队列里未执行的任务作为列表返回，但无法保证响应缓慢或忽略中断的任务立刻停止。

## 参考文档

- [ThreadPoolExecutor (Java Platform SE 8)](https://docs.oracle.com/javase/8/docs/api/java/util/concurrent/ThreadPoolExecutor.html)
- [Executors (Java Platform SE 8)](https://docs.oracle.com/javase/8/docs/api/java/util/concurrent/Executors.html)
- [RejectedExecutionHandler (Java Platform SE 8)](https://docs.oracle.com/javase/8/docs/api/java/util/concurrent/RejectedExecutionHandler.html)
- [ExecutorService (Java Platform SE 8)](https://docs.oracle.com/javase/8/docs/api/java/util/concurrent/ExecutorService.html)
- [Java ThreadPoolExecutor internals — Deepak Vadgama](https://deepakvadgama.com/blog/java-executor-internals/)
