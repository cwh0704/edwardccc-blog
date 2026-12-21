---
title: "Rust 异步运行时：Tokio 任务与取消"
date: 2024-07-16 18:27:00
description: "讲清异步任务模型与协作式取消：丢弃句柄不会停止任务，select 会取消其余分支，以及阻塞任务和任务泄漏的排查方法。"
categories:
  - 后端开发
tags:
  - Rust
  - Tokio
cover: /img/covers/rust-tokio-task-cancellation.svg
---

写 Rust 异步服务时，最反直觉的一点是：把 `JoinHandle` 丢掉并不会取消任务，而给任务套一个 `timeout` 也不一定能停掉它。常见的情况是循环里 `spawn` 了一批请求，外面包一层超时以为万事大吉，超时返回后后台任务继续跑、连接池被打满、日志还在持续输出。理解了 Tokio 的协作式取消模型，这些现象才解释得通。

<!-- more -->

## Future 是状态机，任务才是执行单位

`async fn` 调用后返回的是一个惰性的 Future，不 poll 就不会执行任何代码。`.await` 会把当前 Future 挂起，把控制权交还给执行器；Tokio 的运行时负责轮询这些 Future，并在它们就绪后继续推进。多线程运行时用工作窃取调度器把任务分到多个工作线程，`current_thread` 运行时只在当前线程轮询。`#[tokio::main]` 默认是多线程，`#[tokio::test]` 默认是单线程，需要多线程测试时要写 `#[tokio::test(flavor = "multi_thread", worker_threads = 4)]`，测试里能跑通不代表多线程下没并发问题。

`tokio::spawn` 把一个 Future 变成独立的任务交给运行时，要求 `Send + 'static`：任务可能被移到任意工作线程，而且生命周期必须脱离当前栈帧。非 `Send` 的 Future 只能用 `spawn_local` 配合 `LocalSet` 在当前线程跑。任务本身不会自动绑定到创建它的请求上，连接断开、请求取消、函数返回都不会让它停下，这正是后面所有取消问题的根源。

## JoinHandle、abort 与 JoinSet

`spawn` 返回 `JoinHandle<T>`，`.await` 它得到 `Result<T, JoinError>`。如果在任务 panic 时有人 await 这个句柄，panic 会被运行时抓住并包装成 `JoinError` 返回，可以用 `is_panic()` 和 `into_panic()` 拿到载荷；如果句柄已经被丢弃，panic 虽然仍可能被 panic hook 打印，但返回值彻底丢失。更常见的情况是，丢弃 `JoinHandle` 只是解除“等待关系”，任务会继续在后台运行，也就是常说的 detach。

要取消任务得调用 `handle.abort()`。但 abort 不是抢占式的：它只是把任务标记为待取消，任务得运行到下一个 `.await` 点、被运行时 poll 时才会真正 drop 对应的 Future。一段只做计算的同步循环，哪怕 loop 里一次 await 都没有，abort 也拿它没办法；阻塞线程池里的 `spawn_blocking` 一旦开始执行，abort 完全无效，如果任务还没开始跑则可能被拦下。await 一个被 abort 的句柄通常会得到 `Err(JoinError)`，用 `is_cancelled()` 判断；如果任务在取消生效前已经正常跑完，也可能返回 `Ok`。在同一任务里调用 `abort` 后不会立刻生效，必须让出执行权或等待句柄才能观察到取消完成。

批量任务用 `JoinSet` 比手动收集 `Vec<JoinHandle>` 更省心：它负责管理一组任务，`join_next` 逐个取回结果，返回顺序是完成顺序而不是 spawn 顺序；`JoinSet` 被 drop 时会 abort 所有尚未完成的任务，不会像散落的 `JoinHandle` 那样悄悄泄漏。`join_next` 本身是取消安全的，放进 `select!` 里也不会丢任务。注意 timeout 应该包住 Future 本身或用来等待 `join_next`，不要写成 `timeout(dur, tokio::spawn(fut))`，那样超时只取消了对句柄的等待，里面的任务还在跑。

```rust
use tokio::task::JoinSet;
use tokio::time::{sleep, timeout, Duration};

async fn fetch_page(id: u64) -> Result<String, String> {
    sleep(Duration::from_millis(100)).await; // 模拟网络 I/O
    if id == 3 {
        return Err("request failed".to_string());
    }
    Ok(format!("page-{id}"))
}

#[tokio::main]
async fn main() {
    let mut set = JoinSet::new();
    for id in 0..5 {
        set.spawn(fetch_page(id));
    }

    let collect = async {
        while let Some(res) = set.join_next().await {
            match res {
                Ok(Ok(body)) => println!("ok: {body}"),
                Ok(Err(e)) => println!("failed: {e}"),
                Err(e) if e.is_panic() => println!("task panicked"),
                Err(_) => println!("task cancelled"),
            }
        }
    };

    let result = timeout(Duration::from_millis(500), collect).await;
    if result.is_err() {
        set.abort_all(); // 只设置取消标记，任务在下一次 .await 才真正退出
        while set.join_next().await.is_some() {}
        println!("batch timed out");
    }
}
```

上面最后两行也可以直接写成 `set.shutdown().await`，它等价于 `abort_all()` 后再把 `join_next` 循环到空；保留手写写法是为了看清 abort 和等待取消完成是两件事。

## select! 与取消安全

`tokio::select!` 同时轮询多个分支，哪个先就绪就执行哪个分支，其余分支对应的 Future 会在 select 结束时被 drop。协程里的“取消”落到实现上就是丢弃 Future，所以 select 天然是一个取消点：你必须在每个分支上保证，Future 在任意 await 点被丢掉时不会丢失已经发生的状态。这种性质叫作取消安全（cancel safety）。

一般来说，只做一次 poll、未就绪就没有副作用的 Future 是取消安全的，例如 `mpsc::Receiver::recv()`、`tokio::time::sleep`、`watch::Receiver::changed()`、`TcpListener::accept()`，以及单次 `AsyncReadExt::read()` 和 `AsyncWriteExt::write()`。而 `read_exact`、`read_to_end`、`BufReader::read_line`、`write_all` 这类需要多次 poll 才完成的 Future 不是取消安全的：取消时已经读走或写出的那部分数据不会回滚。在 select 里放 `read_line`，另一分支触发后可能吞掉半行数据，下一次读就从半截开始。

```rust
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::watch;

async fn proxy(
    mut client: TcpStream,
    mut upstream: TcpStream,
    mut shutdown: watch::Receiver<bool>,
) -> std::io::Result<()> {
    let (mut cr, mut cw) = client.split();
    let (_up_r, mut uw) = upstream.split(); // 示例只展示客户端到上游的转发方向
    let mut buf = [0u8; 8192];

    loop {
        tokio::select! {
            // 单次 read 是取消安全的：未就绪被丢弃时不会丢数据
            n = cr.read(&mut buf) => {
                let n = n?;
                if n == 0 { break; }
                uw.write_all(&buf[..n]).await?;
            }
            _ = shutdown.changed() => break,
        }
    }

    // 注意：write_all 不是取消安全的；如果整个 proxy 被外层 timeout 丢弃，
    // 可能只写出部分字节，协议层要能处理半包、重连或幂等重试
    let _ = cw.shutdown().await;
    let _ = uw.shutdown().await;
    Ok(())
}
```

即使 select 的分支都取消安全，也要考虑外层调用者可能随时 drop 整个 `proxy` Future，包括执行到分支体里 `write_all(...).await` 的那一刻。关键写入如果中途被取消会留下半截状态，要么把写入放进独立任务并在外层用取消信号优雅退出，要么保证协议允许重试或连接断开后对端能自愈。`select!` 默认随机选择就绪分支以避免饥饿，需要固定优先级时加 `biased;`，但要注意排在前面的分支可能让后面的分支长期得不到执行。也可以在分支上加 `if` 条件做禁用，配合 `else` 分支处理所有分支都不可用的情况。

优雅退出常用 `tokio_util::sync::CancellationToken`：给每个工作协程 clone 一份，主循环收到退出信号后调用 `cancel()`，所有 `cancelled().await` 同时被唤醒，然后等待 `JoinSet` 收尾并给一个总超时作为兜底。子任务还可以用 `child_token()` 派生自己的取消域，父令牌取消时整棵子树一起退出。

## 阻塞工作线程与任务泄漏

异步运行时最怕阻塞工作线程。文件读写、同步驱动调用、CPU 密集计算都应该放进 `spawn_blocking` 或交给 Rayon；在 `async fn` 里直接做几秒钟的同步计算，多线程运行时的工作线程会被逐个占满，所有请求延迟一起升高，单线程运行时则直接卡死整个进程。`spawn_blocking` 的线程池默认最多 512 个线程（`max_blocking_threads`），任务是排队执行的，并发打满时等待时间会变长，重要路径最好配合信号量限流。多线程运行时里也可以用 `block_in_place` 把当前工作线程转成阻塞线程，让运行时补一个工作线程顶上，但单线程运行时不能这么用，而且滥用同样会拖慢调度，CPU 密集任务仍应优先交给 `spawn_blocking`。另外运行时关闭时会等待已开始的阻塞任务结束，必要时用 `shutdown_timeout` 限制等待时间，但这不会强制中断已经跑起来的阻塞代码，所以关键任务本身要能尽快返回。

不要跨 `.await` 持有 `std::sync::Mutex` 的守卫，轻则 Future 不满足 `Send` 编译不过，重则在单线程运行时或锁竞争下死锁；确实需要跨 await 持锁再用 `tokio::sync::Mutex`，它更慢，不要滥用。对于只读共享数据，`Arc` + 不可变结构或 `RwLock` 往往比到处加锁更清楚。

任务泄漏通常长这样：连接处理函数里 `spawn` 一个后台循环但从不检查关闭信号；channel 的一端已经关闭，另一端还在 `loop { send().await }` 里重试；为了“不阻塞主流程”把 `JoinHandle` 丢进一个只增不减的 Map。表现出来是任务数、内存和文件描述符缓慢上涨。排查时我会先用 `console-subscriber` 接入 `tokio-console`，观察任务列表里长时间处于运行态或 poll 次数异常的任务，注意启用它需要给项目加上 `--cfg tokio_unstable`，并且不适合直接在线上全量开；线上则结合运行时指标里的存活任务数、阻塞线程数、运行时队列长度和连接数看趋势，部分指标需要打开 unstable 才能拿到，先查所用版本的文档。定位到可疑任务后，再检查它的 join、abort 和 drop 路径是否完整。

几个实践原则：每个请求派生的后台任务要有明确的归属，请求结束或客户端断开时通过取消信号通知它；整批并发用 `JoinSet`、`Semaphore` 或 `buffer_unordered` 限流，不要无上限 spawn；关键写入不要放在可能被取消的 await 点上；运行时退出前主动等待关键任务，别指望 drop 帮你善后，因为阻塞线程池里的任务无法被强制取消，可能拖住进程退出。

## 把取消语义落到设计约束

Tokio 的取消只做两件事：不再 poll，然后 drop Future，它不会中断线程。把这条和前面几节对起来看，`Drop` 不取消、`abort` 要等 await 点、`select!` 会丢弃其余分支、`read_line` 不取消安全，都是同一个机制在起作用。落到代码上，就是任务归属要清楚，取消点要设计，阻塞代码要隔离，泄漏要有手段发现。

## 参考文档

- [Tokio 1.38 — JoinHandle](https://docs.rs/tokio/1.38.0/tokio/task/struct.JoinHandle.html)
- [Tokio 1.38 — JoinSet](https://docs.rs/tokio/1.38.0/tokio/task/struct.JoinSet.html)
- [Tokio 1.38 — select! macro](https://docs.rs/tokio/1.38.0/tokio/macro.select.html)
- [Tokio 1.38 — spawn_blocking](https://docs.rs/tokio/1.38.0/tokio/task/fn.spawn_blocking.html)
- [Cybernetist — Rust tokio task cancellation patterns](https://cybernetist.com/2024/04/19/rust-tokio-task-cancellation-patterns/)
