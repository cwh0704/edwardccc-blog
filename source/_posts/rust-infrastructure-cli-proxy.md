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

团队去年决定把几个运维小工具重写成 Rust，起因很朴素：一个日志清理工具用脚本维护，分发到几十台机器上还要挑 Python 版本；另一个旁路代理是 Go 写的，单实例内存不大，但机器上一跑多副本，内存占用就上去了。选 Rust 之前我们评估了两周，最后没有动核心业务服务，而是从 CLI 和边车组件切入，这个过程里踩到的坑比预想的多，收益也比单纯“快”更具体。

<!-- more -->

## 从 CLI 切入：最小成本的验证

CLI 是引入 Rust 风险最低的场景：没有长连接和异步运行时，逻辑边界清晰，最终产出单个静态二进制，拷到目标机器即可运行，不再依赖目标机的运行时环境。参数解析用 `clap` 的 derive 模式，应用层错误用 `anyhow` 带上上下文，库或可复用模块再用 `thiserror` 定义明确错误类型。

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

这类工具通常几十行到几百行就能写完，编译速度和运行速度都让人满意。需要注意的是默认发布产物会带调试信息和符号，体积动辄几 MB 到十几 MB，对分发体验有要求时要在 `Cargo.toml` 里做裁剪，并在 CI 里交叉编译到 `x86_64-unknown-linux-musl` 之类的静态目标，避免目标机 glibc 版本不一致导致启动失败。

## 代理与采集器：异步模型和背压

真正体现 Rust 价值的是长期运行的基础设施组件，比如反向代理、边车和日志采集器。它们的特点是并发连接多、消息吞吐大、对尾延迟和内存曲线敏感。Rust 没有 GC 停顿，配合 `tokio` 的多线程运行时和 `hyper` 这类基于 `Bytes` 零拷贝切片的网络库，比较容易做到稳定的内存占用。但异步代码有几个典型陷阱：在 async 函数里调用阻塞 API 会卡住整个工作线程，必须用 `spawn_blocking` 或对应的异步库；跨 `.await` 持锁时要用 `tokio::sync::Mutex` 而不是 `std::sync::Mutex`；通道不要用无界的，否则下游变慢时上游会一直往里灌数据，直到进程 OOM。

下面是一个采集链路里的批处理骨架，用有界通道把背压传回读取端：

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

代理场景还有两个实践点：一是请求体一定要流式转发，不能先读进内存再发，否则大文件上传或长轮询很快把内存打满；二是超时要分层设置，连接超时、首字节超时和整体超时分开配置，优雅退出时给在途请求留出排空时间。我们当初为了省事在调试时把 `panic = "abort"` 打开，结果一个未处理的 `unwrap` 直接把整个进程带崩，虽然被 systemd 拉起来了，但所有长连接都断了，后来在请求路径上统一禁止 `unwrap`，通过类型和显式错误处理兜底。

## 二进制体积与构建代价

基础设施组件近几年很流行把发布产物做小，Rust 的 release profile 调优空间很大：

```toml
[profile.release]
opt-level = "z"
lto = "thin"
codegen-units = 1
panic = "abort"
strip = true
```

`opt-level = "z"` 偏向体积，性能敏感的热点模块可以单独开高优化级别；`lto` 和 `codegen-units = 1` 能显著减小体积，但编译时间会明显上升，我们后面靠 CI 缓存和 `sccache` 才把流水线拉回可接受的范围。`panic = "abort"` 省掉 unwind 表和运行时开销，同时意味着任何 panic 都会终止进程，必须在代码审查里严格控制。还有一点经常被忽略：裁剪掉符号后线上 core dump 很难定位，CI 里要单独保存未裁剪的二进制或调试符号，和发布版本建立对应关系。

## 团队引入成本与我的建议

技术选型不能只看基准测试。Rust 的学习曲线主要卡在所有权、生命周期和异步 future 的抽象上，团队里没人踩过的话，第一个项目的时间会明显超出预期；出错处理的惯例、`unsafe` 的使用边界、依赖许可与漏洞检查（比如用 `cargo audit`、`cargo deny`）都需要提前定好规范。我的建议是按组件引入：优先选择边界清晰、能独立部署、无复杂业务逻辑的 CLI、代理、采集器或网关插件；先把接口、监控和发布流程跑顺，再考虑扩大范围。不要因为“性能好”就把 CRUD 业务服务整体重写，那种场景下 Go 或 JVM 生态的成熟度往往更划算。
