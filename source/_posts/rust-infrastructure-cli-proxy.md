---
title: "Rust 在基础设施中的应用：从 CLI 到代理"
date: 2025-08-14 21:29:00
description: "结合 CLI、反向代理和日志采集器三个案例，讨论 Rust 在基础设施中的优势与代价，涵盖二进制体积优化、错误处理、异步模型以及团队引入的实际门槛。"
categories:
  - 后端开发
tags:
  - Rust
  - 基础设施
cover: /img/covers/rust-infrastructure-cli-proxy.svg
---

基础设施组件选型时，Rust 常被拿来和 Go、C/C++ 比较。落到实际场景，CLI、反向代理、日志采集器这类边界清晰、长期运行的组件，往往是引入 Rust 风险较低、收益也比较明确的切入点；把核心 CRUD 业务整体重写通常不是好主意。下面结合这几类组件，聊聊 Rust 的优势、常见的坑和引入成本。

<!-- more -->

## 从 CLI 切入：最小成本的验证

CLI 是引入 Rust 风险最低的场景：没有长连接和复杂异步运行时，逻辑边界清晰，最终产出单个静态二进制，拷到目标机器即可运行，不再依赖目标机的运行时环境。参数解析用 `clap` 的 derive 模式，应用层错误用 `anyhow` 带上上下文，库或可复用模块再用 `thiserror` 定义明确错误类型。

```rust
use anyhow::{Context, Result};
use clap::Parser;
use std::path::PathBuf;

#[derive(Parser)]
#[command(version, about = "批量检查本地日志文件")]
struct Args {
    /// 待检查的日志目录
    #[arg(short, long)]
    dir: PathBuf,
}

fn main() -> Result<()> {
    let args = Args::parse();
    let entries = std::fs::read_dir(&args.dir)
        .with_context(|| format!("无法读取目录 {}", args.dir.display()))?;
    for entry in entries {
        let path = entry?.path();
        if path.extension().and_then(|e| e.to_str()) == Some("log") {
            println!("checking {}", path.display());
        }
    }
    Ok(())
}
```

这类工具通常几十行到几百行就能写完，编译速度和运行速度都让人满意。需要注意的是默认 release 产物仍会保留符号表，对分发体验有要求时要在 `Cargo.toml` 里做裁剪，并在 CI 里交叉编译到 `x86_64-unknown-linux-musl` 之类的静态目标，避免目标机 glibc 版本不一致导致启动失败；如果程序依赖 DNS 解析或 TLS，跨 libc 的差异要单独测试，musl 下的解析行为和 glibc 并不完全一样。错误处理上，`anyhow` 适合顶层应用快速加 context，库接口暴露给别的 crate 时用 `thiserror` 定义结构化错误，避免把字符串错误一路传下去。

## 代理与采集器：异步模型和背压

真正体现 Rust 价值的是长期运行的基础设施组件，比如反向代理、边车和日志采集器。它们的特点是并发连接多、消息吞吐大、对尾延迟和内存曲线敏感。Rust 没有 GC 停顿，配合 `tokio` 的多线程运行时和 `hyper` 这类基于 `Bytes` 零拷贝切片的网络库，比较容易做到稳定的内存占用。Cloudflare 用 Rust 写的代理框架 Pingora 已经开源，Datadog 的日志采集器 Vector 也是 Rust 实现，这类项目看中的主要是内存安全、可预测的延迟和高并发下的资源效率。

但异步代码有几个典型陷阱：在 async 函数里调用阻塞 API 会卡住整个工作线程，必须用 `spawn_blocking` 或对应的异步库；跨 `.await` 持锁时要用 `tokio::sync::Mutex` 或先把锁作用域缩到不跨 await，`std::sync::Mutex` 的守卫跨 await 不仅可能编译不过，还会造成死锁或阻塞运行时；通道不要用无界的，否则下游变慢时上游会一直往里灌数据，直到进程 OOM。下面是一个采集链路里的批处理骨架，用有界通道把背压传回读取端：

```rust
use tokio::io::AsyncBufReadExt;
use tokio::sync::mpsc;

async fn send_batch(batch: &[String]) -> anyhow::Result<()> {
    // 实际项目里这里写入日志上游（HTTP 或消息队列），并检查返回状态
    let payload = batch.join("\n");
    println!("flush {} lines, {} bytes", batch.len(), payload.len());
    Ok(())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let (tx, mut rx) = mpsc::channel::<String>(1024);

    let reader = tokio::spawn(async move {
        let mut lines = tokio::io::BufReader::new(tokio::io::stdin()).lines();
        while let Some(line) = lines.next_line().await? {
            if tx.send(line).await.is_err() {
                break; // 下游已关闭
            }
        }
        Ok::<_, std::io::Error>(())
    });

    let mut batch = Vec::with_capacity(500);
    while let Some(line) = rx.recv().await {
        batch.push(line);
        if batch.len() == 500 {
            send_batch(&batch).await?;
            batch.clear();
        }
    }
    if !batch.is_empty() {
        send_batch(&batch).await?;
    }
    reader.await??;
    Ok(())
}
```

这段代码里有几个写采集器时容易忽略的细节。`lines()` 按 UTF-8 切行，遇到非 UTF-8 字节会直接返回错误，如果日志可能包含任意字节，用 `read_until(b'\n')` 自己处理更稳妥；`tokio::io::stdin()` 内部依赖阻塞线程池，高吞吐场景要评估它的上限；批处理除了按条数触发，还应该加按时间和字节数的 flush，否则低流量时数据会一直卡在缓冲里；`send_batch` 失败时需要取消后台读取任务并及时退出，避免留下孤儿任务。`reader.await??` 同时处理了任务 panic/cancel 产生的 `JoinError` 和 IO 错误，这点在优雅退出时很有用。

代理场景还有两个实践点：请求体一定要流式转发，不能先读进内存再发，否则大文件上传或长轮询很快把内存打满；超时要分层设置，连接超时、首字节超时和整体超时分开配置，优雅退出时给在途请求留出排空时间。`panic = "abort"` 虽然能省掉一些开销，但一个未处理的 `unwrap` 会直接把整个进程带崩，长连接全部断开，只能靠守护进程拉起，因此请求路径上应统一禁止 `unwrap` 和可能 panic 的切片索引，通过类型和显式错误处理兜底。

## 二进制体积与构建代价

基础设施组件很流行把发布产物做小，Rust 的 release profile 调优空间很大：

```toml
[profile.release]
opt-level = "z"
lto = "thin"
codegen-units = 1
panic = "abort"
strip = true
```

`opt-level = "z"` 偏向体积，`"s"` 在体积和速度之间更均衡，性能敏感的热点模块可以单独开高优化级别；`lto` 和 `codegen-units = 1` 能明显减小体积，但编译时间会上升，需要靠 CI 缓存和 `sccache` 把流水线拉回可接受的范围。`panic = "abort"` 省掉 unwind 表和运行时开销，同时意味着不能再用 `catch_unwind` 兜住第三方库的 panic，团队必须在代码审查里严格控制 panic 入口。还有一点经常被忽略：裁剪掉符号后线上 core dump 很难定位，CI 里要单独保存未裁剪的二进制或调试符号，和发布版本建立对应关系。依赖治理方面，`cargo audit`、`cargo deny` 可以检查漏洞和许可证，固定工具链版本能让构建结果更可复现。

## 团队引入成本与我的建议

技术选型不能只看基准测试。Rust 的学习曲线主要卡在所有权、生命周期和异步 future 的抽象上，团队里没人踩过的话，第一个项目的时间会明显超出预期；错误处理的惯例、`unsafe` 的使用边界、依赖许可与漏洞检查都需要提前定好规范。观测性也要从第一天配好：用 `tracing` 打结构化日志和 span，暴露 Prometheus 指标，异步任务排查可以借助 tokio-console 这类工具，否则线上卡在哪个 `.await` 上很难看清。

我的建议是按组件引入：优先选择边界清晰、能独立部署、无复杂业务逻辑的 CLI、代理、采集器或网关插件；先把接口、监控、超时和发布流程跑顺，再考虑扩大范围。如果团队已经在用 Go，内存和并发模型也满足需求，不必为了“性能好”就切换；如果是 C/C++ 组件需要内存安全改造，或者对尾延迟、内存占用有硬约束，Rust 的收益会明显得多。引入前最好做一个不超过几千行的小工具作为试点，把编译时间、调试体验、发布体积和团队接受度都量化出来，再决定下一步。

## 参考文档

- [What Is Ownership? — The Rust Programming Language](https://doc.rust-lang.org/book/ch04-01-what-is-ownership.html)
- [Error Handling — The Rust Programming Language](https://doc.rust-lang.org/book/ch09-00-error-handling.html)
- [Graceful Shutdown — Tokio Tutorial](https://tokio.rs/tokio/topics/shutdown)
- [tracing — Rust Crate Documentation](https://docs.rs/tracing/latest/tracing/)
- [Why Discord is switching from Go to Rust — Discord Blog](https://discord.com/blog/why-discord-is-switching-from-go-to-rust)
- [Rewriting the CLI in Rust: Was It Worth It? — Railway Blog](https://blog.railway.com/p/rust-cli-rewrite)
