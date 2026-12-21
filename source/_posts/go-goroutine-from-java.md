---
title: "Go 语言入门：从 Java 视角看 Goroutine"
date: 2020-03-13 22:53:00
description: "从 Java 线程池模型切入理解 Go 的 Goroutine 与 GMP 调度，结合 Channel、WaitGroup 和 Context 写一个并发抓取示例，并整理循环变量捕获、goroutine 泄漏与数据竞争等常见问题。"
categories:
  - 后端开发
tags:
  - Go
  - 并发
cover: /img/covers/go-goroutine-from-java.svg
---

习惯了 Java 线程池的人，第一次看到 Go 代码里随处都是 `go func() { ... }()`，通常会担心线程数量控制不住。Java 线程栈默认按 1MB 预留，上下文切换还要陷入内核，所以开线程必须通过线程池限制并发度。Go 把执行单元的创建和调度都放进了运行时，成本降下来之后，并发写法和心智模型也跟着变了。

<!-- more -->

## 线程与 Goroutine 的成本差在哪

Java 线程基本一对一映射到操作系统线程，由内核调度。64 位 HotSpot 默认线程栈 1MB，几千个线程仅虚拟内存就要上 GB，一次线程切换在微秒级。所以 Java 的标准做法是线程池：并发度固定在线程数上，任务排队，满了就拒绝，避免无限创建线程。

Goroutine 由 Go 运行时管理，初始栈只有 2KB，按需增长和收缩，创建和切换大部分在用户态完成。单个进程里同时存在几十万个 Goroutine 并不罕见。更关键的是，Go 调度器把大量 Goroutine 复用到少量操作系统线程上，形成 M:N 调度模型，线程和 Goroutine 之间不再是一一对应。

## GMP 调度模型与抢占

调度器里有三个角色：G（Goroutine）保存执行栈和状态；M（Machine）是真正执行代码的操作系统线程；P（Processor）是调度上下文，持有本地可运行队列和内存分配缓存，数量由 `GOMAXPROCS` 决定，默认等于 CPU 核数，也可以在运行时调整。

每个 P 的本地队列是一个 256 槽位的环形数组。队列满时，运行时会把本地队列的一半连同新创建的 G 一起挪到全局队列；本地队列空了，P 先查全局队列，再去随机偷别的 P 的一半任务，这套机制叫 work stealing。这样既减少了全局锁竞争，也保证了负载均衡。

Goroutine 发起阻塞系统调用时，M 会和 P 解绑，P 交给另一个 M 继续执行本地队列里的任务，避免整个 P 被卡住。如果某个 G 死循环不让出，早期版本只能等后台监控线程 `sysmon` 在函数入口的栈检查或栈增长时打上抢占标记，时间片是 10ms；Go 1.14 加入了基于信号的异步抢占，纯循环也能被打断重新调度。所以 Go 里写死循环虽然仍然糟糕，但不会再像早期版本那样把调度器或 GC 卡死。排查抢占相关问题时，可以用 `GODEBUG=asyncpreemptoff=1` 临时关闭异步抢占做对比。

Goroutine 之间传递消息用 Channel，底层 `hchan` 用锁维护环形缓冲区和发送、接收等待队列：带缓冲 Channel 在缓冲未满或非空时可直接读写；无缓冲 Channel 要求收发双方同时就绪，否则发送方会把自己的 G 挂到接收等待队列并让出。同步原语还有 `sync.Mutex`、`sync.RWMutex`、`sync.WaitGroup`、`sync.Once`，跨调用传递取消和超时则统一用 `context.Context`。

## 并发抓取示例

看一段并发抓取代码。固定数量的 Worker 从任务 Channel 取 URL，配合超时 Context 和显式关闭 Channel，是 Go 里最基础的生产者消费者写法。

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
		wg.Add(1) // 必须在启动 goroutine 之前 Add，否则 Wait 可能提前返回
		go func() {
			defer wg.Done()
			for u := range jobs {
				req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
				if err != nil {
					mu.Lock()
					errs = append(errs, err)
					mu.Unlock()
					continue
				}
				resp, err := client.Do(req)
				if err != nil {
					mu.Lock()
					errs = append(errs, err)
					mu.Unlock()
					continue
				}
				// 把响应体读完再关闭，连接才能回到复用池
				_, _ = io.Copy(ioutil.Discard, resp.Body)
				resp.Body.Close()
			}
		}()
	}

	go func() {
		defer close(jobs) // 生产者结束才关闭，消费者 range 才能退出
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

Java 的 `ExecutorService` 加 `CountDownLatch` 也能写出同样的结构，但 Go 版本里没有线程池对象，并发度就是启动了几个 Goroutine，任务派发靠 Channel 阻塞完成；退出靠关闭 Channel 让 `range` 结束，超时取消靠 Context 向下传递。注意 `errs` 的追加顺序取决于调度，结果是不稳定的，需要顺序时应该按 URL 下标写入切片。另外请求体要读完再关闭，否则底层连接无法复用，大批量抓取时会表现成端口耗尽或超时。

## 从 Java 思维带过来的误用

循环变量捕获最容易中招。在当时的 Go 版本里，闭包共享的是同一个循环变量，循环结束时所有 Goroutine 看到的大概率都是最后一个值。正确做法是通过参数把当次迭代的值传进去，或者循环体内用 `u := u` 声明一份副本：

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

这个问题在有代码审查时容易发现，但自己写脚本时经常忽略。

Goroutine 泄漏通常和 Channel 阻塞绑在一起：向无缓冲 Channel 发送数据前接收方已经退出，发送方会永久阻塞；接收方等一个永远不会来的消息也一样。每个可能长期阻塞的 Goroutine 都应该能响应 `ctx.Done()`，或者给 Channel 操作加超时，用 `select` 同时监听取消信号。怀疑泄漏时可以用 `runtime.NumGoroutine()` 观察数量是否持续上涨，再通过 `/debug/pprof/goroutine` 看堆栈定位阻塞点。

panic 和错误处理的差异也很大。Java 线程里未捕获的异常只结束那个线程，主线程不一定受影响；Go 里任意一个 Goroutine 发生未恢复的 panic，整个进程都会退出，`recover` 只有在同一 Goroutine 的 `defer` 函数里调用才有效。如果 Worker 里调用的是不可信的第三方逻辑，要在边界加 `defer recover()` 并记录堆栈。错误则必须显式通过返回值或 Channel 收集，不能像 Future 那样等到 `get()` 才抛出，否则很容易被静默忽略。

数据竞争同样是重点。并发读写普通 map 不会抛普通异常，而是直接触发 fatal error 结束进程；共享状态要么加 `sync.Mutex`，要么通过 Channel 串行化访问，简单计数可以用 `sync/atomic`。本地验证时跑一遍 `go test -race`，竞态检测器会在运行时把冲突的两处读写堆栈打出来。`wg.Add` 放在 `go` 语句之后也是竞态：主协程可能已经 `Wait` 返回，Worker 还没登记，计数器归零就被提前结束。

从 Java 转过来，我一般建议先抓住三件事：所有可能阻塞的操作都能被 Context 取消，共享状态集中管理，每个 `go` 语句都想清楚谁负责回收。不要照搬线程池思维用信号量硬限制 Goroutine 数量，除非下游有明确的连接池或数据库连接上限；像抓取、批量调用这类场景，固定 Worker 加 Channel 的任务池仍然是最直观的限流方式。

## 参考文档

- [Effective Go: Concurrency](https://go.dev/doc/effective_go#concurrency)
- [Go Language Specification: Go statements](https://go.dev/ref/spec#Go_statements)
- [Go sync package: WaitGroup](https://pkg.go.dev/sync#WaitGroup)
- [Go Blog: Go Concurrency Patterns: Pipelines and cancellation](https://go.dev/blog/pipelines)
- [Ardan Labs: Scheduling In Go Part II - Go Scheduler](https://www.ardanlabs.com/blog/2018/08/scheduling-in-go-part2.html)
