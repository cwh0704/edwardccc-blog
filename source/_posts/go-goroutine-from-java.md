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

## 线程与 Goroutine 的成本差异

Java 线程基本一对一映射到操作系统内核线程，由操作系统调度器负责切换。64 位 HotSpot 默认为每个线程预留 1MB 栈空间，创建几千个线程光虚拟内存就会占到数 GB，每次上下文切换还要陷入内核保存寄存器和刷新缓存，耗时在微秒量级。Java 服务普遍用线程池限制并发度，核心意图就是复用昂贵的内核线程，把多余任务放进阻塞队列，队列满时触发拒绝策略。

Goroutine 由 Go 运行时在用户态管理，初始栈只有 2KB，运行期间按需成倍扩容或收缩，一次创建的内存开销只有几千字节。调度切换大部分在用户态完成，只需保存少量寄存器与程序计数器，耗时落在百纳秒级。单个 Go 进程里同时挂着几十万个处于等待状态的 Goroutine 很常见，运行时通过 M:N 模型把它们复用到少量操作系统线程上，不再把并发度和 OS 线程数绑死。

## GMP 调度器、网络轮询与 Channel 内部机制

### GMP 调度与异步抢占

调度器由三个对象协同工作：G（Goroutine）保存执行栈、指令指针和当前状态；M（Machine）是真正执行指令的操作系统线程；P（Processor）代表调度上下文，持有本地可运行队列和线程本地内存缓存（`mcache`）。P 的数量由 `GOMAXPROCS` 决定，默认等于机器逻辑 CPU 核数，控制同一时刻真正在并行执行 Go 代码的线程上限。

每个 P 维护一个 256 槽位的本地环形队列（LRQ）和一个单槽 `runnext` 缓存。本地队列放不下时，运行时会把本地队列的一半连同新创建的 G 一起搬进全局队列（GRQ）；本地队列空了，P 会按顺序查全局队列、查网络轮询器，最后随机挑选其他 P 偷取一半任务（work stealing）。这套分层队列既降低了全局锁竞争，也让多核负载趋于均衡。

当某个 G 发起文件读写等阻塞系统调用时，M 会和当前的 P 解绑，运行时把 P 移交给休眠池里另一个空闲 M（或新建一个 M）继续消费本地队列，避免整颗核被单个慢系统调用拖死。

如果某个 G 陷入纯计算死循环，早期的 Go 只能靠后台监控线程 `sysmon` 在函数调用入口的栈检查点打上抢占标记，时间片为 10ms；2020 年初发布的 Go 1.14 引入了基于信号的异步抢占（Linux 上用 `SIGURG`），哪怕循环里没有任何函数调用也能被打断重新调度。排查抢占或信号干扰问题时，可以用 `GODEBUG=asyncpreemptoff=1` 临时关闭异步抢占做对照验证。

### 网络轮询器如何化解阻塞 I/O

Java 里写同步阻塞 Socket，一个连接就会卡住一整条内核线程，想撑高并发往往要切到 Netty 这类异步回调模型。Go 让开发者继续写同步风格的 `conn.Read`，底层却悄悄走了非阻塞多路复用：运行时内置了 netpoller（Linux 上封装 `epoll`，macOS 上封装 `kqueue`），所有网络连接默认设为非阻塞模式并注册进轮询器。

当 G 调用 `Read` 发现内核缓冲区暂无数据时，底层不会卡死当前线程，而是调用 `gopark` 把该 G 的状态改为 `_Gwaiting`，将其从 M 上剥离并挂到对应的 `pollDesc` 等待队列，M 立刻转去执行 P 本地队列里的下一个可运行 G。等内核通过 `epoll_wait` 返回可读事件，netpoller 调用 `goready` 把该 G 改回 `_Grunnable` 并放回 P 的本地队列等待调度。

### hchan 结构与唤醒机制

Goroutine 之间通信常用 Channel，底层结构体 `hchan` 内部用一把 `mutex` 保护循环数组与两个双向等待队列：

```text
                +------------------- hchan -------------------+
                |  lock (mutex)   closed (uint32)             |
                |  qcount / dataqsiz / elemtype               |
                |  buf --> [ slot0 | slot1 | slot2 | slot3 ]  |
                |             ^recvx          ^sendx          |
                |  sendq --> sudog(G3) <-> sudog(G4)          |
                |  recvq --> sudog(G7)                        |
                +---------------------------------------------+

   [网络 I/O 阻塞]  G --Read() 无数据--> gopark() --> netpoller (epoll)
                                                          |
                    P 本地队列 <-- goready() <-- epoll_wait 就绪事件
```

有缓冲 Channel 在缓冲区未满时，发送方直接把元素拷入 `buf[sendx]` 并递增索引；缓冲区已满或遇到无缓冲 Channel 且 `recvq` 为空时，发送方会把自己封装成 `sudog` 挂入 `sendq` 并调用 `gopark` 让出 M。如果对端已有等待者，运行时会绕过缓冲区直接把数据从发送方栈拷到接收方栈，省去一次内存拷贝。

调用 `close(ch)` 时，运行时把 `closed` 置为 1，再把 `recvq` 和 `sendq` 里的所有等待者一次性全部唤醒：`recvq` 中的接收方拿到元素零值与 `ok=false`，`sendq` 中的发送方恢复后会立刻触发 panic。正是这个广播唤醒特性，让关闭一个只读通知 Channel 成为向成百上千个 Worker 同时发送退出信号的标准写法。

## Context 取消传播与防泄漏并发示例

把固定数量的 Worker、超时 Context 和显式关闭 Channel 组合起来，就能写出既控并发又防泄漏的抓取程序。相比只把 `ctx` 传给 HTTP 请求，更关键的是让每一处可能阻塞的 Channel 发送都监听 `ctx.Done()`，避免下游提前返回时生产者或 Worker 永久挂死：

```go
type fetchResult struct {
	url string
	err error
}

func fetchAll(parent context.Context, urls []string, workers int) []error {
	// 从上游派生带超时的子 Context，任一层取消都会向下广播
	ctx, cancel := context.WithTimeout(parent, 3*time.Second)
	defer cancel()

	jobs := make(chan string)
	results := make(chan fetchResult, len(urls)) // 带足够缓冲，避免 Worker 写结果时阻塞

	client := &http.Client{Timeout: 2 * time.Second}
	var wg sync.WaitGroup

	for i := 0; i < workers; i++ {
		wg.Add(1) // 必须在 go 语句之前登记，避免主协程提前 Wait 返回
		go func() {
			defer wg.Done()
			for {
				select {
				case <-ctx.Done():
					return
				case u, ok := <-jobs:
					if !ok {
						return
					}
					err := fetchOne(ctx, client, u)
					select {
					case results <- fetchResult{url: u, err: err}:
					case <-ctx.Done():
						return
					}
				}
			}
		}()
	}

	go func() {
		defer close(jobs)
		for _, u := range urls {
			select {
			case jobs <- u:
			case <-ctx.Done():
				return
			}
		}
	}()

	wg.Wait()
	close(results)

	var errs []error
	for r := range results {
		if r.err != nil {
			errs = append(errs, r.err)
		}
	}
	return errs
}

func fetchOne(ctx context.Context, client *http.Client, url string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	// 读尽响应体再关闭，底层 TCP 连接才能归还 Keep-Alive 连接池
	_, _ = io.Copy(ioutil.Discard, resp.Body)
	return resp.Body.Close()
}
```

和 Java 的 `ExecutorService` 加 `Future` 相比，这里没有线程池实例，并发度直接由启动的 Worker 数量决定。任务派发与退出靠 `jobs` Channel 的阻塞和 `close` 驱动，`parent` 到子 `ctx` 则构成一条自上而下的取消传播链。

只要上层请求断开或超过 3 秒，生产者停止派发、在途 HTTP 请求被中断、空闲 Worker 通过 `<-ctx.Done()` 立刻退出。结果通道 `results` 按任务总数预留了缓冲，即使外层异常提前停止消费，Worker 也不会卡在发送语句上。需要注意 `errs` 的顺序取决于调度，要求保序时应当按 URL 下标写入预分配切片。

## 从 Java 视角对比内存模型与常见误用

### Go 内存模型与 Java JMM 的核心差异

从 Java 转写 Go 时，最容易把 JMM 的直觉直接套过来，比如误以为给普通布尔标志赋值就能跨协程立刻可见。两者都围绕 happens-before 偏序关系定义可见性，但在语言原语的设计上差异明显：

| 对比维度 | Java JMM | Go Memory Model（Go 1.14） |
| --- | --- | --- |
| 轻量可见性关键字 | `volatile` 保证读可见写并禁止重排 | 无 `volatile` 关键字，禁止裸读裸写共享变量 |
| 互斥锁同步 | `synchronized` / `ReentrantLock` 释放 happens-before 获取 | `sync.Mutex` 第 n 次 `Unlock` happens-before 第 m 次 `Lock`（n < m） |
| 消息传递同步 | 无语言内置通道，靠并发容器实现 | 无缓冲/有缓冲 Channel 的发送、接收与 `close` 均自带 happens-before |
| 一次性初始化 | `static` 类初始化或双检锁加 `volatile` | `sync.Once.Do(f)` 的单次返回 happens-before 任意调用返回 |
| 原子操作规范 | `java.util.concurrent.atomic` 明确具备 volatile 语义 | `sync/atomic` 在内存模型文档中未形式化约定，共享复杂状态优先用锁或 Channel |
| 未捕获异常影响 | 单个线程抛出未捕获异常仅终止该线程 | 任意 Goroutine 触发未恢复 `panic` 会直接终止整个进程 |

理解这张表之后，很多 Go 里的编码习惯就顺理成章了：想通知另一个协程停止，不要立一个普通 `stopped bool` 变量去轮询，而是直接 `close(done)` 或传递 `context.Context`；调用不可信逻辑时，必须在对应 Goroutine 内部用 `defer recover()` 兜底，因为外层协程拦不住子协程里的 `panic`。

### 循环变量捕获与数据竞争复现

在当前 Go 版本里，`for range` 的迭代变量在整个循环中复用同一块内存地址，闭包直接捕获循环变量会导致多个 Goroutine 读到同一个最终值。稳妥写法是通过参数传值，或者在循环体首行显式做一份局部拷贝：

```go
// 错误：闭包捕获同一个 u 的地址，执行时大概率全部打印最后一个元素
for _, u := range urls {
	go func() { fmt.Println(u) }()
}

// 正确：把当前迭代的值作为实参传入
for _, u := range urls {
	go func(target string) { fmt.Println(target) }(u)
}
```

并发读写普通 `map` 不会抛出可捕获异常，而是直接触发 `fatal error: concurrent map writes` 令进程退出。即便只是并发读写普通整型或切片，也会产生难以复现的数据错乱。本地单测阶段应当养成跑 `go test -race ./...` 的习惯。在本地示例测试中，把 `count++` 放在两个并发 Goroutine 里且不加锁，竞态检测器会立刻拦截并给出冲突双方的调用栈：

```text
$ go test -race -run TestCounterRace ./pkg/demo
==================
WARNING: DATA RACE
Write at 0x00c0000b4018 by goroutine 8:
  demo.TestCounterRace.func1()
      /workspace/pkg/demo/counter_test.go:19 +0x3c

Previous read at 0x00c0000b4018 by goroutine 7:
  demo.TestCounterRace.func1()
      /workspace/pkg/demo/counter_test.go:19 +0x2a

Goroutine 8 (running) created at:
  demo.TestCounterRace()
      /workspace/pkg/demo/counter_test.go:18 +0x9f
==================
FAIL	demo	0.024s
```

读这份报告只需要盯三块信息：`Write at` 和 `Previous read at` 标出冲突发生的准确地址与源码行号，`Goroutine X created at` 标出协程是在哪里被 `go` 出去的。只要 `-race` 报出警告，就要老老实实用 `sync.Mutex`、`sync/atomic` 或把共享写入收敛到单个 Channel 消费协程里，绝不能指望“在线上应该撞不上”。

### 用 pprof 定位 Goroutine 泄漏

Goroutine 泄漏的根因十有八九是永久阻塞在 Channel 收发或未设超时的网络调用上。比如向无缓冲 Channel 发送结果时，调用方已经因为超时返回，没人再从该 Channel 读取，子协程就会一直挂在 `sendq` 里，连带它引用的栈和堆对象都无法被 GC 回收。

线上或压测环境观察 `runtime.NumGoroutine()` 曲线持续只增不减时，可以引入 `net/http/pprof`，访问 `/debug/pprof/goroutine?debug=2` 抓出完整堆栈。在本地复现一次“上游超时退出但下游仍往无缓冲通道写结果”的泄漏后，抓取到的关键片段类似这样：

```text
$ curl -s 'http://127.0.0.1:6060/debug/pprof/goroutine?debug=2' | head -n 22
goroutine 42 [chan send, 14 minutes]:
demo.fetchWithLeak.func1(0xc00009e060, 0xc0000b2120)
	/workspace/pkg/demo/leak.go:27 +0x89
created by demo.fetchWithLeak
	/workspace/pkg/demo/leak.go:23 +0x5e

goroutine 43 [chan send, 14 minutes]:
demo.fetchWithLeak.func1(0xc00009e060, 0xc0000b2180)
	/workspace/pkg/demo/leak.go:27 +0x89
created by demo.fetchWithLeak
	/workspace/pkg/demo/leak.go:23 +0x5e
```

堆栈首行里的 `[chan send, 14 minutes]` 已经把病灶说透了：大批协程在 `leak.go:27` 处卡在向通道发送数据长达 14 分钟，且都由 `leak.go:23` 创建。把该结果通道改为容量为 1 的缓冲通道，或者把发送放进带 `<-ctx.Done()` 的 `select` 分支，泄漏立刻消失。

从 Java 切到 Go 写并发，抓牢三条底线就能避开大部分故障：写下每一个 `go` 语句之前先想清楚它何时退出、由谁回收；所有可能阻塞的 I/O 与 Channel 操作都要能响应 `ctx.Done()`；共享状态统一收敛并用 `go test -race` 兜底验证。不必照搬 Java 的习惯到处用信号量强行限制 Goroutine 总数，只有面对下游连接池或数据库并发上限时，再用固定 Worker 池配合带界队列把并发度稳稳框住。

## 参考文档

- [Effective Go: Concurrency](https://go.dev/doc/effective_go#concurrency)
- [Go Language Specification: Go statements](https://go.dev/ref/spec#Go_statements)
- [Go sync package: WaitGroup](https://pkg.go.dev/sync#WaitGroup)
- [Go Blog: Go Concurrency Patterns: Pipelines and cancellation](https://go.dev/blog/pipelines)
- [Ardan Labs: Scheduling In Go Part II - Go Scheduler](https://www.ardanlabs.com/blog/2018/08/scheduling-in-go-part2.html)
