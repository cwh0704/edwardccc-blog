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

CLI、代理与采集器都需要把资源生命周期控制在明确边界内。短命工具关心退出码和可分发性，长期进程还要处理背压、取消和排空。Rust 的所有权可以帮助表达这些责任，可靠性仍取决于协议、容量与恢复方式，不能由语言单独提供。

<!-- more -->

## CLI 先建立可检查的失败边界

一个目录扫描工具应区分参数错误、目录不可读和内容处理失败，并把错误转成非零退出码。只打印错误后继续返回成功，会让调用脚本误判。处理多个文件时还要决定部分成功是否可以接受，输出是否需要按稳定顺序排列。

单个二进制不等于静态链接。默认 Linux 目标可能依赖 glibc，目标机器的版本仍影响启动；musl 目标可以减少这类依赖，但 DNS、TLS 和本地库必须单独验证。发布前应在干净的目标环境检查动态依赖，不能只在构建机执行一次。

路径也属于输入边界。符号链接可能指向目录之外，文件类型检查与实际打开之间仍有竞态。示例只枚举普通日志文件，不把“扩展名是 log”理解成内容安全。批量删除、覆盖等操作需要额外限制根目录和确认目标，不能直接复用扫描逻辑。

### 短期借用与拥有值的分工

解析参数可以借用字符串，任务进入线程或队列后应拥有必要的数据。把整个目录内容一次性读进内存，虽然省去了生命周期标注，却扩大了峰值；把每个文件的处理限定在局部作用域，通常更容易解释句柄和缓冲区何时释放。

| 组件 | 资源边界 | 失败后的动作 | 不能省掉的约束 |
| --- | --- | --- | --- |
| CLI | 文件与一次执行 | 非零退出、保留可重试输入 | 路径校验与稳定输出 |
| 代理 | 请求、连接、响应体 | 超时、中断或返回错误 | 连接池、体积与排空预算 |
| 采集器 | 行、批次、队列 | 停止接收或持久化重试 | 队列、字节与提交记录 |

## 代理的 runtime 与请求体生命周期

异步函数返回的 future 需要执行器轮询才推进。暂停点之间的变量成为 future 的状态，跨 `.await` 保留大缓冲区、锁守卫或连接，会让资源寿命延伸到下一次恢复。代码看起来只有几行，实际可能持有大量在途资源。

Tokio 的工作线程需要持续轮询许多任务。同步文件读取、阻塞解析或重计算放在异步路径上，会拖慢同线程其他请求；应该移出执行线程或使用合适的异步操作。更换为多线程运行时也不能消除阻塞，只能暂时扩大可被占用的线程数量。

锁的选择取决于临界区是否跨异步等待。没有等待时，短作用域的普通互斥锁可能更直接；需要等待时，异步锁能避免阻塞工作线程，却仍可能串行化所有请求。共享配置尽量使用不可变快照，避免给每次转发增加一个全局锁。

请求体应按块转发，才能把下游读取速度反馈给上游。先收完整上传体再转发，会把并发连接数乘上请求体积；流式处理也需要限制最大输入、最大输出和同时在途请求。共享字节切片能减少复制，但保留一个小切片仍可能维持整块底层缓冲区。

连接超时、首字节超时和整体期限回答不同问题。连接成功后永远不返回响应，不能靠连接超时处理；允许长连接的接口也不能直接使用普通短请求预算。客户端取消时要终止不再需要的上游工作，已经发出的非幂等请求则不能随意重试。

## 有界队列与提交记录控制采集器

有界通道满后发送端等待，能把压力传回读取端。容量按消息条数计，不会自动限制每条消息字节数；队列之外还有读取缓冲区、正在编码的批次和正在发送的请求。内存预算应把这些位置一起计算，不能只看通道容量。

批次可以按条数、字节数和时间触发。只按条数处理，在低流量时会一直等待；只按时间处理，高流量又可能积累大批次。示例用有限输入和 EOF 触发尾批，适合验证提交顺序，长期运行的采集器还需要定时刷新与可取消的读取操作。

写入返回成功的含义取决于 sink。写到操作系统缓冲区、远端服务确认收到、持久化并提交，是不同阶段。重试应保留批次标识和确认位点；本地文件的 `flush` 不等于掉电持久化，也不能据此宣称日志恰好投递一次。

下游失败后，接收端关闭会使发送端得到错误，但正在等待 stdin 的线程不一定立即停止。优雅退出要先停止接收新任务，再给在途批次排空期限，最后处理未确认数据。无法取消的阻塞读取应单独隔离，不能无限等待线程退出。

## 本地验证通道满与关闭行为

### 标准库通道探针与尾批检查

使用 Rust 1.89.0 与 Cargo，不依赖第三方 crate。`probe` 先填满容量为二的通道，验证第三次非阻塞发送返回满；随后关闭接收端，验证发送失败。采集模式把 stdin 按两行一批写入文件，有限输入结束后提交尾批。

```toml
[package]
name = "infra-lab"
version = "0.1.0"
edition = "2021"

[dependencies]

[profile.release]
opt-level = "z"
lto = "thin"
codegen-units = 1
panic = "abort"
strip = true
```

```rust
use std::error::Error;
use std::fs::{self, File};
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::sync::mpsc::{sync_channel, TrySendError};
use std::thread;

type Result<T> = std::result::Result<T, Box<dyn Error + Send + Sync>>;

fn probe() {
    let (tx, rx) = sync_channel(2);
    tx.send(1).expect("probe receiver exists");
    tx.send(2).expect("probe receiver exists");
    let full = matches!(tx.try_send(3), Err(TrySendError::Full(3)));
    assert!(full);
    drop(rx);
    let closed = tx.send(4).is_err();
    assert!(closed);
    println!("bounded_full={full} receiver_closed={closed}");
}

fn flush(batch: &mut Vec<String>, out: &mut File) -> Result<()> {
    if batch.is_empty() { return Ok(()); }
    let payload = batch.join("\n") + "\n";
    out.write_all(payload.as_bytes())?;
    out.flush()?;
    println!("flush_lines={}", batch.len());
    batch.clear();
    Ok(())
}

fn collect(dir: PathBuf) -> Result<()> {
    fs::create_dir_all(&dir)?;
    let mut out = File::create(dir.join("accepted.log"))?;
    let (tx, rx) = sync_channel::<String>(2);
    let reader = thread::spawn(move || -> Result<()> {
        for line in io::stdin().lock().lines() {
            let line = line?;
            if line.len() > 64 {
                return Err("line exceeds 64 bytes".into());
            }
            if tx.send(line).is_err() { return Err("sink closed".into()); }
        }
        Ok(())
    });
    let mut batch = Vec::with_capacity(2);
    for line in rx {
        batch.push(line);
        if batch.len() == 2 { flush(&mut batch, &mut out)?; }
    }
    flush(&mut batch, &mut out)?;
    reader.join().map_err(|_| "reader panic")??;
    Ok(())
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 3 { return Err("usage: infra-lab scan|collect DIR".into()); }
    probe();
    let dir = PathBuf::from(&args[2]);
    match args[1].as_str() {
        "collect" => collect(dir),
        "scan" => {
            let mut paths = Vec::new();
            for entry in fs::read_dir(dir)? {
                let entry = entry?;
                let path = entry.path();
                if entry.file_type()?.is_file()
                    && path.extension().and_then(|x| x.to_str()) == Some("log") {
                    paths.push(path);
                }
            }
            paths.sort();
            for path in paths { println!("checking {}", path.display()); }
            Ok(())
        }
        _ => Err("unknown mode".into()),
    }
}
```

在独立的 `infra-lab` 目录保存清单和 `src/main.rs`。代码已用本地 Rust 1.89.0 编译并传入三行，通道探针断言与尾批文件检查通过。命令使用本地 Cargo，输出目录仅用于此实验，会覆盖其中的 `accepted.log`。

```bash
cargo test --manifest-path infra-lab/Cargo.toml
printf 'one\ntwo\nthree\n' | cargo run --quiet \
  --manifest-path infra-lab/Cargo.toml -- collect "$PWD/infra-lab/out"
cargo run --quiet --manifest-path infra-lab/Cargo.toml \
  -- scan "$PWD/infra-lab/out"
```

本地 Rust 1.89.0 实测输出验证通道状态、完整批与尾批，不包含吞吐、延迟或体积数据。运行目录为独立临时目录，复现时路径前缀可以不同，文件内容应为三行。

```text
bounded_full=true receiver_closed=true
flush_lines=2
flush_lines=1
bounded_full=true receiver_closed=true
checking /tmp/blog-stream-lab/work/infra-lab/out/accepted.log
```

`probe` 中的断言只用于检查固定的实验前提，请求处理路径不能照搬这些 `expect`。行长检查发生在读入之后，不能限制恶意超长行的瞬时分配；生产应使用有长度上限的增量读取。测试范围限于标准库通道状态与文件尾批提交，网络、超时、崩溃恢复和 Tokio runtime 或 HTTP 代理性能均未测试。

## 发布与回滚要保留可诊断性

体积优化、LTO 与较少代码生成单元可能增加编译时间。`panic = "abort"` 使 panic 直接终止进程，不能再依靠栈展开兜住第三方代码；裁剪符号还会削弱现场定位。应保存与发布产物对应的调试信息和未裁剪产物，再评估是否减少分发体积。

依赖锁文件、工具链版本和目标平台应一起固定。把二进制复制到目标环境后，还要验证文件权限、证书、解析器与动态库；构建成功不能代替部署检查。代理还需验证 TLS、连接池和排空配置，采集器需要验证本地队列格式与恢复位点。

引入顺序可以从 CLI 到独立采集组件，再进入请求转发路径。每一步都设置可以替换的接口和影子验证方式，保留原实现直到错误率、资源上限与恢复流程确认。已经满足要求的 Go 组件不必仅因语言差异重写，内存安全改造也要明确不安全代码与 FFI 边界。

回滚前检查新版本是否改变了批次标识、持久队列格式或输出排序。旧二进制若不理解新格式，直接替换程序会丢失恢复能力；需要兼容读写期或独立转换。语言层面的所有权保证只能减少一类错误，组件可靠性还需要可执行的取消、提交和回退协议。

## 参考文档

- [What Is Ownership? — The Rust Programming Language](https://doc.rust-lang.org/book/ch04-01-what-is-ownership.html)
- [Error Handling — The Rust Programming Language](https://doc.rust-lang.org/book/ch09-00-error-handling.html)
- [Graceful Shutdown — Tokio Tutorial](https://tokio.rs/tokio/topics/shutdown)
- [tracing — Rust Crate Documentation](https://docs.rs/tracing/latest/tracing/)
- [Why Discord is switching from Go to Rust — Discord Blog](https://discord.com/blog/why-discord-is-switching-from-go-to-rust)
- [Rewriting the CLI in Rust: Was It Worth It? — Railway Blog](https://blog.railway.com/p/rust-cli-rewrite)
