---
title: "Rust 入门：后端工程师值得了解的几件事"
date: 2022-12-11 15:27:00
description: "从所有权、借用与生命周期、Result 错误处理和 Send/Sync 并发约束入手，对照 Java 与 Go 说明 Rust 的思维差异、常见卡点与适用边界。"
categories:
  - 后端开发
tags:
  - Rust
  - 后端
cover: /img/covers/rust-for-backend-engineers.svg
---

对写 Java 或 Go 的后端来说，Rust 最先撞上的往往不是语法，而是所有权规则：变量传进函数就发生 move，借个引用要标生命周期，编译器会把传统语言里运行期才暴露的问题提前拦下。理解这些报错背后的约束之后，再看 Rust 的错误处理、并发模型和生态取舍会顺很多。

<!-- more -->

## 所有权、借用与生命周期

Rust 不用 GC 也不用手动 free：每个值有唯一的所有者，所有者离开作用域时值被释放；赋值或传参默认是移动（实现了 Copy 的类型除外）；需要多处访问时使用借用，`&T` 是只读借用，`&mut T` 是可变借用，同一时刻要么存在多个只读借用，要么只有一个可变借用。这套规则让悬垂引用和数据竞争在编译期就无法表达。

生命周期标注 `'a` 不会延长值的寿命，它只是告诉编译器“返回的引用和哪个输入活得一样久”，用来校验引用不会比它指向的数据活得更长。大部分函数能靠省略规则自动推断，只有在返回引用或结构体保存引用时才需要显式写出来。

```rust
// 'a 表示返回值与两个入参中较短的那个生命周期绑定，不会比它们活得更久
fn longest<'a>(x: &'a str, y: &'a str) -> &'a str {
    if x.len() >= y.len() { x } else { y }
}

fn main() {
    let a = String::from("hello");
    let b = String::from("world!");
    let r = longest(&a, &b);
    println!("{r}");
    // r 的存活范围不能超过 a 和 b 中较短的那个，提前释放任一方都会被编译器拒绝
}
```

和 Java、Go 对比，GC 语言把“什么时候释放”交给运行时，把“多个线程能不能改同一块数据”交给锁和开发者自觉；Rust 则把“谁拥有、谁能改、活多久”写进类型系统。代价是建模成本：链表、图、自引用结构需要 `Box`、`Rc`、`RefCell` 甚至 arena，新手最容易在这里卡住。`String` 拥有数据、`&str` 借用数据，`Clone` 必须显式调用，这类区分也会强迫你重新审视数据的所有权边界。

异步代码里跨 `.await` 持有借用也经常和借用检查器打架，这时候通常先改数据结构，比如用索引或 ID 代替互相引用的指针、把数据 clone 成 owned 值或拆成独立任务，比硬怼生命周期省事得多。Rust 编译器的错误提示很具体，先读完第一条错误通常就能找到根源。

## Result、Option 与错误处理

Rust 没有异常，也没有 null。可能失败的操作返回 `Result<T, E>`，可能缺失的值用 `Option<T>`。`?` 运算符在遇到 Err 时提前返回，并通过 `From` trait 做错误类型转换，所以调用链看起来很干净。后端项目里常见分层是：领域层和库定义具体错误枚举，用 thiserror 生成错误信息与转换；应用入口层用 anyhow 汇总上下文。请求处理路径上随手 `unwrap()` 或 `expect()` 等于把可恢复的业务错误变成 panic，是线上事故的常见来源。panic 默认 unwind，可以捕获，但不应该当作业务控制流；对确定性和体积敏感的场景也可以在 release 配置里用 abort 模式。

```rust
use thiserror::Error;

#[derive(sqlx::FromRow)]
pub struct Order {
    pub id: String,
    pub status: String,
}

#[derive(Debug, Error)]
pub enum OrderError {
    #[error("订单不存在: {0}")]
    NotFound(String),
    #[error("订单状态不允许取消: {0}")]
    InvalidState(String),
    #[error("访问存储失败")]
    Storage(#[from] sqlx::Error),
}

pub async fn cancel_order(pool: &sqlx::PgPool, id: &str) -> Result<(), OrderError> {
    let mut tx = pool.begin().await?;
    let order = sqlx::query_as::<_, Order>(
        "SELECT id, status FROM orders WHERE id = $1 FOR UPDATE",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| OrderError::NotFound(id.to_string()))?;

    if order.status != "CREATED" {
        return Err(OrderError::InvalidState(order.status));
    }
    sqlx::query("UPDATE orders SET status = 'CANCELLED' WHERE id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}
```

上面这段同时说明了为什么 Rust 后端代码里错误类型定义往往比 Java 啰嗦：每个失败原因都要显式建模，好处是调用方从类型就能看出可能出现哪些错误，不会像受检异常那样被 `throws` 污染，也不会像非受检异常那样完全隐形。对外公开的库错误枚举可以加 `#[non_exhaustive]`，这样以后增加错误分支不会破坏调用方。基础设施错误（数据库、序列化、网络）应该在边界处转换成业务能理解的错误，不要把 `sqlx::Error` 直接透给 API 使用方；同时错误类型要尽量满足 `Send + Sync + 'static`，否则跨 `tokio::spawn` 任务返回时会编译失败，`anyhow::Error` 默认就满足这一点。

## Send、Sync 与并发模型

Rust 把并发安全也编码进了 trait：`Send` 表示类型可以安全地跨线程转移所有权，`Sync` 表示类型可以被多个线程共享引用。`thread::spawn` 要求闭包和返回值满足 `Send + 'static`；跨线程共享可变状态通常用 `Arc<Mutex<T>>`，单线程内部共享则用 `Rc<RefCell<T>>`。`Rc` 和 `RefCell` 不是线程安全的，编译器会拒绝把它们跨线程传递；`RefCell` 把借用检查推迟到运行期，违规时会 panic。线程之间传递消息可以用标准库的 channel，思路上接近 Go 的 channel，但所有权转移同样要过编译器的检查。

异步编程是另一道门槛。2022 年做 Rust 服务端基本绕不开 Tokio：`async fn` 返回的 future 是惰性的，必须被 executor 轮询才推进；`tokio::spawn` 的任务要求 `Send + 'static`，所以在 `.await` 期间不能长期持有非 Send 的锁守卫。标准库的 `MutexGuard` 不是 `Send`，如果它在 `.await` 之后还要用，整个 future 就不是 `Send`，编译器会直接拦下。需要跨 await 持锁时使用 `tokio::sync::Mutex`，它的锁是异步等待的；但如果临界区里没有 await，优先用 `std::sync::Mutex`，Tokio 的异步锁更贵，不要为了消除编译错误把所有锁都换掉。阻塞 I/O 或 CPU 密集任务要用 `spawn_blocking` 挪出运行时线程。另外，2022 年 trait 里的原生 `async fn` 还没稳定，异步 trait 通常依赖 `async-trait` 宏，这也是生态和 Java、Go 不同的地方。

## 与 Java/Go 的差异和适用场景

从后端视角看，三者的差异可以粗略归纳为：

- 内存与延迟：Rust 没有 GC，尾延迟更可控，内存占用可预测；Java 的 GC 成熟但需要调优，Go 简单但有垃圾回收带来的抖动。Rust 的代价是编译期思考和较慢的编译速度。
- 错误模型：Rust 的 Result 显式传播，适合库、协议和边界代码；Java 异常灵活但容易吞；Go 的显式检查直白但冗长。
- 生态与人才：Cargo 的工具链体验很好，单个二进制部署方便；到 2022 年，axum、actix-web、sqlx、tonic 等 Web、数据库和 gRPC 库已经可用，但业务组件丰富度和招聘池仍不如 Java、Go。

选型上不必为了趋势把常规 CRUD 业务重写成 Rust。它更适合边界清晰、对性能或安全敏感的部分：网关与代理、数据管道、CLI 工具、日志采集、加解密组件，或者作为 sidecar、FFI 模块和现有服务配合。想入门的话，先写一个能跑的小服务，把 `cargo fmt`、`cargo clippy`、`cargo test` 和错误处理用熟，比一上来啃编译器源码现实得多。学 Rust 的收获也不一定在于以后用它写业务，它逼着你重新思考 Java 里的对象共享和 Go 里的并发通信，理解所有权和 Send/Sync 之后再看其他语言，很多设计取舍会清楚不少。

## 参考文档

- [The Rust Programming Language — What Is Ownership?](https://doc.rust-lang.org/book/ch04-01-what-is-ownership.html)
- [The Rust Programming Language — Validating References with Lifetimes](https://doc.rust-lang.org/book/ch10-03-lifetime-syntax.html)
- [The Rust Programming Language — Recoverable Errors with Result](https://doc.rust-lang.org/book/ch09-02-recoverable-errors-with-result.html)
- [The Rust Programming Language — Extensible Concurrency with Send and Sync](https://doc.rust-lang.org/book/ch16-04-extensible-concurrency-sync-and-send.html)
- [Tokio Tutorial — Shared State](https://tokio.rs/tokio/tutorial/shared-state)
