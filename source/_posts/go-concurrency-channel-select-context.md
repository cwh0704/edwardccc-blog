---
title: "Go 并发：Channel、Select 与 Context"
date: 2021-07-07 21:46:00
description: "从 Channel 的内部阻塞机制讲起，梳理缓冲队列、select 多路复用与 Context 取消传播的配合，并分析生产者退出时协程泄漏的典型形态和修复方式。"
categories:
  - 后端开发
tags:
  - Go
  - 并发
cover: /img/covers/go-concurrency-channel-select-context.svg
---

线上常驻进程里，goroutine 数量只增不减是很常见的问题。日志采集一类的进程跑上几天，goroutine 从几十涨到上万，内存和 CPU 看起来都很平稳，但 pprof 里几乎全是卡在 `chan send` 上的协程。根因往往并不复杂：消费者收到退出信号后不再读取 channel，生产者却还在无缓冲 channel 上发送，没有第二个接收者，它就永远停在了那里。Go 的并发原语写起来很顺手，但“谁关闭 channel、谁负责退出”没想清楚，泄漏往往只是时间问题。

Channel、select 和 Context 在真实代码里本来就是一套协作机制：Channel 负责传递数据，select 负责在多个等待条件之间做选择，Context 负责把取消信号从入口一路传到最底层的 goroutine。

<!-- more -->

## Channel 的缓冲、阻塞与关闭

每个 channel 背后是一个 `hchan` 结构：环形缓冲区 `buf`、发送和接收下标、已缓冲元素数量和容量、一把互斥锁，以及两个等待队列 `sendq` 和 `recvq`。向无缓冲 channel 发送时，如果没有正在等待的接收者，当前 goroutine 会被包装成 `sudog` 挂到 `sendq` 上并让出执行权，直到某个接收者出现，数据直接从发送方栈拷贝到接收方，完成一次同步握手。有缓冲 channel 在缓冲区未满时只做入队，满了才阻塞；接收侧同理，缓冲区为空时把接收者挂到 `recvq` 等待。

关闭语义是另一组容易记混的规则：只有发送方应该关闭 channel，关闭后接收方会先读完缓冲区里剩余的数据，之后拿到零值和 `ok == false`；向已关闭的 channel 发送、重复关闭，甚至关闭 nil channel，都会直接 panic。`close(ch)` 不是“广播一个消息”，它只是表示不会再有新值。要通知多个协程同时退出，应该再开一个只用于关闭的 `done` channel，并不需要往 channel 里塞若干条特殊值。另外，nil channel 上的收发会永久阻塞，利用这一点可以在 select 里把一个分支“关掉”：

```go
var idleCh <-chan time.Time // 初始为 nil，select 里的这个分支永远不会触发
if cfg.EnableGracefulExit {
    idleCh = time.After(30 * time.Second)
}
select {
case msg := <-in:
    handle(msg)
case <-idleCh: // 只有启用时才会被选中
    return
case <-ctx.Done():
    return
}
```

这里的一次性等待用 `time.After` 没有问题，但在循环里反复创建 `time.After` 要注意：Go 1.16 中定时器触发前不会被回收，长超时的高频循环会不断堆积定时器，循环场景应改用可复用的 `time.NewTimer`。

## select 与 Worker Pool

select 会在所有就绪的 case 中随机选一个，这个随机是刻意设计来避免某些分支被饿死的。带 `default` 的 select 是非阻塞的：没有就绪分支就走 default。常见误用是在 `for` 循环里裸写 `default` 做轮询，CPU 会被空转占满；另一个隐蔽的问题是已关闭的 channel 在 select 中永远就绪，如果接收分支不检查 `ok`，循环会一直空转。正确做法是让没有任务时真正阻塞在 channel 上，并且总是检查 `ok`。另一个在 Go 1.16 里仍然存在的细节是循环变量捕获：`for _, v := range items` 中的 `v` 每轮复用，闭包里直接引用它，启动的 goroutine 很可能全都用到最后一个值，需要显式作为参数传进去，或者在循环体内复制一份 `v := v`。

带取消能力的 Worker Pool 可以这样写，生产者只负责发送并在结束后关闭 `jobs`，worker 由 `ctx` 控制退出，结果 channel 由等待所有 worker 结束的那个 goroutine 关闭：

```go
func startWorkers(ctx context.Context, jobs <-chan Job, workers int) <-chan Result {
    results := make(chan Result, workers*2)
    var wg sync.WaitGroup
    for i := 0; i < workers; i++ {
        wg.Add(1)
        go func() {
            defer wg.Done()
            for {
                if ctx.Err() != nil {
                    return
                }
                select {
                case <-ctx.Done():
                    return
                case job, ok := <-jobs:
                    if !ok {
                        return // 生产者已关闭 jobs，不会再有新任务
                    }
                    res := process(ctx, job)
                    select {
                    case results <- res:
                    case <-ctx.Done():
                        return
                    }
                }
            }
        }()
    }
    go func() {
        wg.Wait()
        close(results) // 所有 worker 退出后再关闭，下游 range 才能正常结束
    }()
    return results
}
```

这里的要点是每一次阻塞都可能变成永久等待：从 `jobs` 接收、向 `results` 发送，都用 select 同时盯着 `ctx.Done()`。另外要把 `process(ctx, job)` 放到 `select` 之外执行并传入 `ctx`：Go 在进入 `select` 前会先对所有 `case` 表达式求值，把耗时调用直接写在 `case results <- ...` 里无法在执行阶段响应取消，需要显式传 `ctx` 或保证内部有超时；消费者如果提前放弃读取 results，必须 cancel ctx，否则缓冲区写满后 worker 会卡在发送上，结果 channel 永远不关闭。缓冲区大小只是削峰，不解决背压，给 `make(chan Job, 100000)` 再大的容量也只是把延迟问题变成内存问题。请求内需要并发调用多个依赖时，`golang.org/x/sync/errgroup` 的 `errgroup.WithContext` 会更方便，任一任务返回错误就会取消其余任务。

## Context：取消信号如何传播

Context 是一棵树。`context.Background()` 和 `context.TODO()` 是根，`WithCancel`、`WithTimeout`、`WithDeadline` 派生子节点，父节点的取消会沿树向下传播到所有子节点，子节点的取消不会影响父节点。`ctx.Done()` 返回一个只读 channel，取消时被关闭，等待它的 select 立刻醒来；`ctx.Err()` 给出取消原因，是 `Canceled` 还是 `DeadlineExceeded`。

使用时有几条硬规矩。创建 context 的一方必须负责调用 cancel，哪怕函数很快返回，也要 `defer cancel()`，否则 `WithTimeout` 启动的定时器和子节点在父节点里的引用会一直保留到超时，`WithCancel` 则保留到父 context 被取消，短请求高并发时这是实打实的泄漏。只把 Context 作为函数的第一个参数向下传递，不要塞进结构体字段，也不要把它当参数表使用。`WithValue` 只适合放请求级、不可变的元数据，比如 TraceID、认证主体，key 要用自定义类型避免和字符串键冲突；业务参数该走显式参数。

取消是协作式的：`net/http` 的请求 context 会在客户端断开时取消，`database/sql` 的 `QueryContext`、gRPC 调用和 `http.NewRequestWithContext` 都会感知这个信号，但纯计算循环、`time.Sleep` 之类不会自动停下来，需要自己在循环里检查 `ctx.Done()`，或者用定时器配合 select 实现可取消的等待。没有现成上下文可用时，定时器也可以用来实现空闲超时，重用定时器时要注意停表后把可能已经触发的 channel 排空：

```go
timer := time.NewTimer(200 * time.Millisecond)
defer timer.Stop()

for {
    select {
    case msg, ok := <-in:
        if !ok {
            return nil
        }
        handle(msg)
        if !timer.Stop() { // 复用前先停掉，并排空可能已经触发的事件
            select {
            case <-timer.C:
            default:
            }
        }
        timer.Reset(200 * time.Millisecond)
    case <-timer.C:
        return ErrIdleTimeout
    case <-ctx.Done():
        return ctx.Err()
    }
}
```

Go 1.16 中 `time.NewTicker` 同样需要 `Stop()`，不能创建后用完就丢。标准库的网络服务还有几处默认没有超时：`http.Server` 应显式设置 `ReadHeaderTimeout`、`ReadTimeout`、`WriteTimeout` 和 `IdleTimeout`，防止慢连接长期占着 goroutine；`http.Client` 要设置整体 `Timeout` 或在 context 里设截止时间，拿到响应后必须关闭 `Response.Body`，否则连接和读协程都可能挂住。

## 泄漏的几种典型形态

最常见的泄漏是“发送方不知道没人再接了”。示例中的 `produceBad` 在接收方退出后不会结束，修复办法是让发送本身也能被取消，把 channel 改大解决不了问题：

```go
// 有泄漏风险：调用方不再读取 ch 后，goroutine 永久卡在发送上
func produceBad() <-chan int {
    ch := make(chan int)
    go func() {
        for i := 0; ; i++ {
            ch <- i
        }
    }()
    return ch
}

// 修复：发送方监听 ctx，退出时关闭 channel 通知下游
func produce(ctx context.Context) <-chan int {
    ch := make(chan int)
    go func() {
        defer close(ch)
        for i := 0; ; i++ {
            select {
            case ch <- i:
            case <-ctx.Done():
                return
            }
        }
    }()
    return ch
}
```

除此之外，还有几类高频问题：函数提前 return 漏掉 cancel，导致整棵 context 子树和定时器残留；消费循环只在开头检查一次 ctx，之后阻塞在没有取消语义的调用上；在 `for` 循环里不断启动 goroutine 等待同一个无缓冲 channel，而拥有者已经退出；还有带 `default` 的 select 空转，虽然没有挂死，但会持续吃掉 CPU。

排查时先看数量趋势，再抓现场。`runtime.NumGoroutine()` 适合暴露成监控指标看趋势，真正定位还是靠 `pprof` 的 goroutine profile，用 `?debug=2` 能看到每个协程等待在哪个 channel 操作和哪一行代码，同一条栈出现上千次基本就是泄漏源。单元测试里可以用 `go.uber.org/goleak` 检查测试结束后残留的协程，避免泄漏被下次测试运行时掩盖。

写并发代码前，先把三件事说清楚：谁关闭输入 channel、谁通知它退出、退出时谁关闭输出 channel。答不上来就别急着写 `go`，泄漏大多是在这一步埋下的。

## 参考文档

- [Go Concurrency Patterns: Context](https://go.dev/blog/context)
- [Go Concurrency Patterns: Pipelines and cancellation](https://go.dev/blog/pipelines)
- [context package documentation](https://pkg.go.dev/context#Context)
- [The Go Language Specification — Channel types](https://go.dev/ref/spec#Channel_types)
- [Never start a goroutine without knowing how it will stop (Dave Cheney)](https://dave.cheney.net/2016/12/22/never-start-a-goroutine-without-knowing-how-it-will-stop)
