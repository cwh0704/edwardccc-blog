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

批量导入接口在低并发下正常，流量上来后却可能先超时，再因任务积压耗尽堆内存。`Executors.newFixedThreadPool` 限制了工作线程数量，却没有限制等待队列。参数配置需要回答两个问题：下游能同时承受多少任务，以及超出容量的任务由谁承担失败。

<!-- more -->

## 任务提交与线程创建的顺序

`ThreadPoolExecutor` 的七个构造参数分别控制核心线程数、最大线程数、空闲存活时间及单位、任务队列、线程工厂和拒绝处理器。`execute` 会先尝试创建核心线程，达到核心数量后尝试入队；队列装不下时才尝试扩到最大数量，扩容也失败才交给拒绝策略。

```mermaid
graph TD
    A[提交任务] --> B{线程数小于核心数量}
    B -->|是| C[创建核心工作线程]
    B -->|否| D{队列接受任务}
    D -->|是| E[复查运行状态与工作线程]
    D -->|否| F{还能创建非核心线程}
    F -->|是| G[新线程直接执行任务]
    F -->|否| H[调用拒绝处理器]
```

入队成功后还要复查状态。若此时池已关闭，会尝试移除任务并拒绝；若队列里有任务但工作线程数量为零，会补建线程。提交与关闭并发发生时，不能仅凭“队列曾经接受任务”判断最终结果。池大小限制的是工作线程数量，不是队列长度，也不是所有执行任务的线程数量。

核心线程默认按需创建，尚未达到核心数量时，即使已有线程空闲，也可能创建新的核心线程。`prestartAllCoreThreads` 可以预启动。非核心线程空闲超过存活时间后退出；核心线程默认保留，启用 `allowCoreThreadTimeOut(true)` 后也可退出，存活时间必须大于零。

## 队列容量决定扩容是否发生

### 线程上限与排队预算

无界队列一直可以接受任务，最大线程数就不会成为常规扩容目标。任务对象不仅保存参数，还可能捕获请求上下文、大数组和结果回调，几千个等待任务的内存成本不能只按一个 Runnable 计算。设置有界队列后，过载才能转化为明确拒绝。

| 队列 | 容量特征 | 扩容与失败行为 |
| --- | --- | --- |
| ArrayBlockingQueue | 固定容量 | 队列满后尝试扩容，再拒绝 |
| 有容量的 LinkedBlockingQueue | 显式上限 | 节点额外分配，仍需容量预算 |
| 无参 LinkedBlockingQueue | 近似无界 | 最大线程数通常无效，积压占内存 |
| SynchronousQueue | 不保存任务 | 无线程接手时立即尝试扩容 |

`newCachedThreadPool` 使用直接交接队列和极大的线程上限，过载会表现为线程增长。`newScheduledThreadPool` 的延迟队列没有容量上限，取消的任务也要考虑何时移除。工厂方法适合简单用途，业务入口应明确总容量和关闭语义。

CPU 密集任务可从可用核数附近试起；等待较多的任务可以用核数乘以“一加等待时间与计算时间之比”估算，但这只是初始值。数据库只有二十个连接时，几百个执行线程大多在等连接，增加线程并没有增加吞吐，还增加线程栈与调度成本。

队列容量要对应允许的等待时间和任务占用。稳定吞吐乘以排队时间可作为数量估算，突发和长尾还需压测校正。队列不是增加吞吐的办法，只能吸收有限突发。任务已经超过调用方截止时间时，应在真正执行前检查有效性，避免继续向下游发送过期工作。

### 用闩锁复现四次提交

保存为 `PoolProbe.java`。核心数量一、最大数量二、队列容量一：第一个任务占核心线程，第二个入队，第三个占扩容线程，第四个被拒绝。闩锁让两个执行任务保持阻塞，避免用任意睡眠猜测调度顺序。

```java
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

public class PoolProbe {
    public static void main(String[] args) throws Exception {
        CountDownLatch running = new CountDownLatch(2);
        CountDownLatch release = new CountDownLatch(1);
        ThreadPoolExecutor pool = new ThreadPoolExecutor(
                1, 2, 30, TimeUnit.SECONDS, new ArrayBlockingQueue<Runnable>(1));
        Runnable blocked = () -> {
            running.countDown();
            try {
                release.await();
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        };
        try {
            pool.execute(blocked);
            pool.execute(blocked);
            pool.execute(blocked);
            if (!running.await(5, TimeUnit.SECONDS)) throw new AssertionError("start timeout");
            System.out.println("workers=" + pool.getPoolSize() + " queued=" + pool.getQueue().size());
            try {
                pool.execute(blocked);
                throw new AssertionError("fourth task should be rejected");
            } catch (java.util.concurrent.RejectedExecutionException expected) {
                System.out.println("fourth=rejected");
            }
        } finally {
            release.countDown();
            pool.shutdown();
            if (!pool.awaitTermination(5, TimeUnit.SECONDS)) pool.shutdownNow();
        }
        ThreadPoolExecutor probe = new ThreadPoolExecutor(
                1, 1, 0, TimeUnit.SECONDS, new ArrayBlockingQueue<Runnable>(1));
        try {
            Future<?> result = probe.submit(() -> { throw new IllegalStateException("probe"); });
            try {
                result.get();
                throw new AssertionError("future should fail");
            } catch (ExecutionException expected) {
                System.out.println("future=" + expected.getCause().getClass().getSimpleName());
            }
        } finally {
            probe.shutdownNow();
        }
    }
}
```

```bash
javac -encoding UTF-8 PoolProbe.java
java PoolProbe
```

本地 JDK 8 容器实际输出为：

```text
workers=2 queued=1
fourth=rejected
future=IllegalStateException
```

实验验证提交顺序和异常封装，不测线程池吞吐。可以把最大数量改为一重跑，第三次提交就会拒绝；改为无界队列后，第三次任务会排队，启动闩锁只能等到一个线程，程序会以启动超时结束，不能照抄原断言。

## 拒绝策略要给调用方一个结果

默认 `AbortPolicy` 抛异常，入口必须把它转换成可识别的失败，并记录拒绝计数。`DiscardPolicy` 静默丢弃；`DiscardOldestPolicy` 先丢队首再提交，在直接交接队列等组合下也不适合使用。重要任务不能靠日志代替补偿状态。

`CallerRunsPolicy` 在池仍运行时由提交线程执行任务，生产速度会下降，但执行数量可能超过池的工作线程上限。Web 请求线程、事件循环线程和持有业务锁的线程都可能被拖进执行路径；同一个任务也可能读到不同的线程上下文，使用前应检查调用方是否允许阻塞。

池关闭后，调用者执行策略会直接丢弃任务。若通过 `submit` 返回了 Future，静默丢弃可能让 Future 一直没有完成，调用方的无超时 `get` 就会挂住。自定义拒绝处理器应当明确抛错或完成失败状态，不能只增加一个监控数字后返回。

## 任务异常与监控信号

`execute` 的未捕获异常会使工作线程退出，交给线程的未捕获异常处理器；线程池通常补建工作线程。`submit` 把异常放进 Future，忽略返回值就会丢掉失败信号。批任务应保存结果并设置等待上限，失败任务使用稳定业务键进入重试记录。

`afterExecute` 适合做统一收尾，但它收到的异常参数不包含 FutureTask 已经捕获的异常。需要识别已经完成的 Future 并读取结果，同时处理取消和中断。线程工厂中的未捕获异常处理器也无法代替 Future 结果检查。

池大小、活跃数量、队列长度、完成数和拒绝数应一起观察。相关 getter 是近似快照，不适合据此做互斥判断。队列持续增长先检查任务耗时和下游容量，线程数到上限却 CPU 很低时，要看连接等待、锁等待和远程调用。

## 隔离与关闭的边界

慢任务和快任务共用池会互相拖延。同一个池里的父任务等待自己提交的子任务，也可能形成线程饥饿：所有线程被父任务占用，子任务排在队列里永远得不到执行。扩大队列无法解除这个依赖环，应调整任务结构或分离执行资源。

线程会复用，`ThreadLocal` 必须在 `finally` 中清理。关闭时先停止入口提交，再调用 `shutdown` 并限时等待；超时后 `shutdownNow` 只能尝试中断，返回的未开始任务还要记录或补偿。远程写入可能已生效，中断不能回滚外部副作用，重启与重试仍需幂等约束。

有界队列也不保证提交顺序就是完成顺序。第三个任务触发扩容后会直接交给新线程，可能越过仍在队列中的第二个任务。需要同一业务键有序时，应使用专门的串行分区或状态版本校验，不能把先入先出队列当成整个池的顺序承诺。

Future 取消只影响结果状态，并可尝试中断执行线程。任务若忽略中断，仍可能继续访问下游；调用方已经放弃等待，也不会让队列自动了解业务截止时间。取消后的重试要沿用同一业务标识，避免旧任务和新任务同时产生副作用。

紧急关闭返回的未开始任务也不会自动变成成功或失败结果。若任务是 Future，补偿逻辑需要明确取消或记录其状态，等待方仍应设置超时。恢复入口前检查这些任务是否已经投递到其他执行渠道，避免同一批任务再次入队。

容量调整不能只看线程池自身。批量任务同时持有数据库连接和远程调用连接时，任一资源更小都会成为等待点。先按下游允许的并发分配池，再决定突发队列与失败返回，才能让过载停留在可观测的入口。

## 参考文档

- [ThreadPoolExecutor (Java Platform SE 8)](https://docs.oracle.com/javase/8/docs/api/java/util/concurrent/ThreadPoolExecutor.html)
- [Executors (Java Platform SE 8)](https://docs.oracle.com/javase/8/docs/api/java/util/concurrent/Executors.html)
- [RejectedExecutionHandler (Java Platform SE 8)](https://docs.oracle.com/javase/8/docs/api/java/util/concurrent/RejectedExecutionHandler.html)
- [ExecutorService (Java Platform SE 8)](https://docs.oracle.com/javase/8/docs/api/java/util/concurrent/ExecutorService.html)
- [Java ThreadPoolExecutor internals — Deepak Vadgama](https://deepakvadgama.com/blog/java-executor-internals/)
