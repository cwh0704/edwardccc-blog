---
title: "Go 语言入门：从 Java 视角看 Goroutine"
date: 2020-03-13 22:53:00
description: "从 Java 线程模型切入理解 Go 的 Goroutine 与 GMP 调度，结合 Channel、WaitGroup 和 Context 写一个并发抓取示例，并整理循环变量捕获、协程泄漏、数据竞争等常见坑点。"
categories:
  - 后端开发
tags:
  - Go
  - 并发
cover: /img/covers/go-goroutine-from-java.svg
---

写了几年 Java，起线程一定要交给线程池，一个请求里随手 `new Thread` 几个都会被 Code Review 拦下来，因为线程栈默认 1MB、上下文切换也不便宜。刚接触 Go 时看到代码里随处 `go func() { ... }()`，第一反应是这玩意儿不会把机器撑爆吗？后来把调度模型翻了一遍才明白，Go 从语言和运行时层面把并发成本压低之后，写并发的方式和心智模型都跟着变了。

<!-- more -->

## 线程与 Goroutine 的成本差在哪

Java 的线程基本是一对一映射到操作系统线程，由内核调度。默认栈大小在 64 位 JVM 上是 1MB，创建几千个线程就会占掉几 GB 虚拟内存，线程切换还要陷入内核，一次切换在微秒级。所以 Java 的宝库是线程池：把并发度控制在线程数上，任务排队，宁可拒绝也不能无限开线程。

Goroutine 是运行时管理的用户态执行单元，初始栈只有 2KB，按需增长和收缩；创建和切换大部分在用户态完成，不经过内核。数量级上，单进程开几十万 Goroutine 并不罕见。它不是“更轻的线程”这么简单，Go 的调度器把多个 Goroutine 复用到少量操作系统线程上，形成 M:N 模型。

## GMP 调度模型与抢占

Go 调度器的核心是三个角色：G（Goroutine）保存执行栈和状态；M（Machine）是真正执行代码的操作系统线程；P（Processor）是调度上下文，持有本地运行队列，数量由 `GOMAXPROCS` 决定，默认等于 CPU 核数。每个 P 的本地队列最多放 256 个 G，满了就挪一半到全局队列。P 队列空了会先去全局队列拿，再随机从别的 P 那里偷一半，也就是 work stealing。

Goroutine 发起系统调用阻塞时，M 会和 P 解绑，P 交给另一个 M 继续跑队列里的任务，避免整个 P 卡住。如果某个 G 死循环不让出，早期调度器只能靠系统监控线程 `sysmon` 在函数调用或栈增长时抢占；Go 1.14 加入了基于信号的异步抢占，长循环也能被打断重新调度。这解释了为什么 Go 里写 `for {}` 死循环虽然糟糕，但不至于像早期版本那样把整个 P 饿死。

Channel 是 Goroutine 间通信的通道，底层是有锁的环形队列 `hchan`，带缓冲的 Channel 在队列未满或非空时直接写入读出，无缓冲的则要求双方同时就绪，发送方会把 G 挂到接收等待队列上。除此之外还有 `sync.Mutex`、`sync.RWMutex`、`sync.WaitGroup` 和 `sync.Once`；跨调用的取消和超时统一用 `context.Context` 传递。

## 并发抓取示例

下面这段代码用固定数量的 Worker 从任务 Channel 取 URL，配合超时 Context 和手动关闭 Channel，是 Go 里最基础的生产者消费者写法：

```go
func fetchAll(urls []string, workers int) []error {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	jobs := make(chan string)
	var wg sync.WaitGroup
	var mu sync.Mutex
	var errs []error

	client := &http.Client{Timeout: 2 * time.Second}
	for i := 0; i < workers; i++ {
		wg.Add(1) // 必须在启动 goroutine 之前 Add
		go func() {
			defer wg.Done()
			for u := range jobs {
				req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
				if err != nil {
					mu.Lock(); errs = append(errs, err); mu.Unlock()
					continue
				}
				resp, err := client.Do(req)
				if err != nil {
					mu.Lock(); errs = append(errs, err); mu.Unlock()
					continue
				}
				_, _ = io.Copy(ioutil.Discard, resp.Body)
				resp.Body.Close()
			}
		}()
	}

	go func() {
		defer close(jobs) // 生产者结束才关闭，消费者才能退出
		for _, u := range urls {
			select {
			case jobs <- u:
			case <-ctx.Done():
				return
			}
		}
	}()

	wg.Wait()
	return errs
}
```

Java 的 `ExecutorService` 加 `CountDownLatch` 也能实现同样的结构，但 Go 版本里没有线程池对象，并发度直接体现为启动了几个 Goroutine，任务派发靠 Channel 阻塞完成。死循环退出靠关闭 Channel 触发 `range` 结束，而不是靠 `interrupt` 标志位；超时取消靠 Context 向下传递。

## 从 Java 思维带过来的几个坑

第一个是循环变量捕获。闭包共享的是同一个循环变量，循环结束时所有 Goroutine 看到的大概率都是最后一个值。正确做法是通过参数把当次迭代的值传进去，拿到一份副本：

```go
// 错误：所有 Goroutine 共享同一个 u，执行时可能都变成了最后一个值
for _, u := range urls {
	go func() { fmt.Println(u) }()
}

// 正确：通过函数参数传值，每次迭代都有一份独立的副本
for _, u := range urls {
	go func(url string) { fmt.Println(url) }(u)
}
```

这个问题在有代码审查时容易发现，但自己写脚本时经常中招。

第二个是 Goroutine 泄漏。向无缓冲 Channel 发送数据前若接收方已经退出，发送方会永久阻塞；反过来，接收方在等一个永远不会来的消息也一样。每个可能长期阻塞的 Goroutine 都应该能响应 `ctx.Done()` 或给 Channel 操作加超时，用 `select` 监听取消信号。用 `runtime.NumGoroutine()` 观察数量持续上涨，往往就是泄漏。

第三个是 panic 和错误处理。Java 里线程里未捕获的异常只结束那个线程，主线程不一定受影响；Go 里任意一个 Goroutine 发生未恢复的 panic，整个进程都会退出。如果 Worker 里调用的是不可信的第三方逻辑，要在边界加 `defer recover()` 并记录堆栈。错误则必须显式通过返回值或 Channel 收集，不能像 Future 那样等 `get()` 才抛出，否则很容易被静默忽略。

第四个是数据竞争。并发读写普通 `map` 会直接触发 fatal error 导致进程崩溃，不是抛个异常。共享状态要么加 `sync.Mutex`，要么通过 Channel 串行化访问；本地验证时一定要跑 `go test -race`，竞态检测器会在运行时把冲突的读写栈打出来。另外 `wg.Add` 放在 `go` 语句之后是竞态，可能主协程已经 `Wait` 返回了，Worker 还没登记。

整体感觉是，Go 把并发的“启动成本”降得很低，但把正确性的责任更多地交还给了开发者：没有线程池兜底，没有受检异常提醒，泄漏和竞态也不会主动报错。写熟之后反而会倾向于用 Channel 表达数据流，用 Context 表达生命周期，这可能是从 Java 转过来最值得带走的一条习惯。
