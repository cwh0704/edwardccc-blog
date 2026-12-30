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

后端代码经常把字符串、连接和请求上下文交给多个函数。Java、Go 可以先把引用传出去，释放和竞争问题留给运行时；Rust 要在接口上交代谁拥有数据、谁可以修改、引用能活多久。学习成本主要来自这些边界，语法只是表层。

<!-- more -->

## 所有权决定资源由谁释放

一个值只有一个所有者，离开作用域时执行析构。把 `String` 赋给另一个变量，或传给接收 `String` 的函数，会移动所有权；原变量不能继续访问。堆上的字符串通常没有被重新复制，变化的是管理这块内存的责任。整数等实现 `Copy` 的类型可以隐式复制，不能把这个行为推广到连接和缓冲区。

后端接口可以按使用方式区分：只检查请求内容，接收 `&str`；需要修改调用者的缓冲区，接收 `&mut String`；把请求放进队列长期保存，接收 `String`。所有权转移能让队列不依赖请求栈的寿命，但上游也失去了继续使用该值的权利。

| 接口形式 | 数据责任 | 适合的边界 | 需要付出的代价 |
| --- | --- | --- | --- |
| `&str` | 调用者持有 | 解析、校验、查找 | 结果不能任意延长引用寿命 |
| `&mut T` | 调用者持有，临时独占 | 原地更新 | 其他访问必须结束 |
| `T` | 被调用方接管 | 消息、任务、缓存 | 调用者不能继续使用原值 |
| `Arc<T>` | 引用计数共享 | 多任务只读配置 | 计数操作与最后一次释放 |

没有 GC 不代表每次分配都便宜。频繁 `clone()` 会产生实际复制，`Arc` 也不会自动把内部对象变成可变共享状态。先把模块边界建成单向流动，通常比给每个字段套共享指针更容易维护。外部文件句柄会随所有者释放，但数据库写入能否回滚仍由事务协议决定。

析构时机也影响资源峰值。把大缓冲区放进长寿命缓存，即使没有泄漏，内存也会持续占用；让多个任务持有同一个共享对象，最后一个任务退出前都不会释放。资源可预测来自清楚的存活范围，不能仅凭没有垃圾回收就推导内存稳定。

锁守卫同样是有所有者的值，离开作用域才解锁。通过小作用域把计算结果取出来，再做网络请求，可以把锁的持有期和请求耗时分开。借用检查器负责排除不合法引用，锁内是否有过重计算、多个锁的获取顺序是否一致，仍需要设计与测试。

## 借用与生命周期约束接口

### 引用关系不等于存活时间

同一份数据可以同时存在多个只读借用，也可以存在一个独占的可变借用。借用检查器会按引用实际使用范围判断冲突，短暂只读查看结束后仍可修改原值；把引用存进结构体或返回给调用者时，关系就需要延伸到接口。

生命周期标注不会延长数据寿命。`fn parse<'a>(line: &'a str) -> &'a str` 表达返回的切片依赖输入字符串，调用者必须保留输入。若函数内部先创建临时 `String`，再返回它的切片，给签名增加标注也无法让局部变量逃出作用域。

借用适合短期视图，拥有值适合跨模块保存。解析网络报文时可以借用缓冲区中的字段，进入异步队列前再转换成拥有的字符串。这样能把复制位置固定在边界，避免某个下游任务意外延长整个大缓冲区的存活时间。

返回引用时还要检查引用依赖的输入集合。若函数可以从两个字符串中选择一个返回，返回值的有效范围受两者共同约束；即使本次运行碰巧选了长寿命对象，调用者也不能依赖这个偶然分支。需要脱离输入保存结果时，应在接口上返回拥有值。

修改容器可能使其中元素移动。持有元素引用时再追加元素，可能触发重新分配，所以编译器会阻止冲突的可变借用。把元素下标记录下来，完成容器修改后重新取引用，通常比试图保留旧地址更清楚；下标越界则仍属于需要处理的运行期问题。

自引用结构、链表和图容易让引用关系复杂化。用数组索引或稳定 ID 表示关系，可以把对象的存活与访问路径分开。`Rc<RefCell<T>>` 适合单线程共享，但 `RefCell` 把借用违规推迟到运行期并可能 panic，不能把它当成绕过所有权约束的通用方案。

## Result 把失败与提交分开

`Option` 描述可能缺失，`Result` 描述操作失败。`?` 会在遇到错误时提前返回，调用者可以继续选择重试、拒绝或补偿。错误枚举适合稳定的领域接口，入口层再增加日志上下文；把存储错误原样暴露给请求方，会把内部依赖耦合进业务协议。

状态修改要放在校验之后。先解析金额、检查范围、计算新值，全部成功后才替换旧值，能使一个本地操作具有明确的失败边界。已经发送网络请求或写入外部系统的副作用不会因为 `?` 自动撤销，重试还需要业务幂等键和持久化记录。

`unwrap()` 会把可恢复错误升级成 panic。默认的栈展开会析构局部资源，却无法保证其他任务没有观察到半成品。需要事务的操作应显式提交；释放锁和关闭连接只是资源清理，不能替代业务回滚。选择 `panic = "abort"` 后连栈展开也没有，进程恢复责任交给监督程序。

## Send、Sync 与任务的存活范围

`Send` 表示值可以安全转移到另一个线程，`Sync` 表示共享引用可以安全跨线程使用。两者回答不同问题。`Arc` 可以共享所有权，内部需要修改时仍须配锁；`Rc` 的计数没有线程同步，不能进入要求 `Send` 的任务。

`thread::spawn` 要求闭包与返回值满足 `Send + 'static`。这里的 `'static` 约束表示任务不借用随调用栈消失的数据，并不要求对象永远不释放。把拥有的字符串移动进线程，再等待 `join()`，任务结束后仍会正常析构。

异步任务还要保留暂停点之间的状态。跨 `.await` 持有非 `Send` 的锁守卫，会让整个 future 不满足跨线程调度要求。临界区没有异步操作时先缩短锁作用域；确实需要异步等待再选择异步锁。阻塞 I/O 和重计算也不能直接占住运行时的工作线程。

线程安全不覆盖所有业务错误。两次独立加锁之间的检查与修改仍可能竞争，死锁也不会被类型系统消除。测试应包含锁内状态不变量、任务退出与错误传播，不能只确认代码通过编译。

取消任务也需要资源协议。任务停止后，本地拥有值可以释放，但已发送的消息可能仍在队列中，远端操作也可能已经完成。调用者应区分取消计算与撤销业务效果，为重试保存操作标识；单纯丢弃任务句柄不能表达完整的补偿责任。

## 可复现的解析、失败与跨线程实验

### 把语言保证和业务保证分别验证

使用 Rust 1.63.0 与 Cargo，只依赖标准库。建立 `ownership-lab/src/main.rs`，以借用解析输入，在提交前验证金额，再把结果移动到线程。此实验验证语言规则与本地状态更新，不连接数据库，也不宣称验证了分布式事务。

```toml
[package]
name = "ownership-lab"
version = "0.1.0"
edition = "2021"

[dependencies]
```

```rust
use std::thread;

fn parse<'a>(line: &'a str) -> Result<(&'a str, u64), String> {
    let (name, value) = line.split_once(',').ok_or("missing comma")?;
    if name.is_empty() {
        return Err("empty name".to_owned());
    }
    let amount = value.parse::<u64>().map_err(|_| "invalid amount")?;
    Ok((name, amount))
}

fn apply(balance: &mut u64, line: &str) -> Result<(), String> {
    let (_, amount) = parse(line)?;
    let next = balance.checked_add(amount).ok_or("overflow")?;
    *balance = next;
    Ok(())
}

fn main() -> Result<(), String> {
    let input = String::from("alice,7");
    let (name, amount) = parse(&input)?;
    println!("borrowed={name} amount={amount}");
    let mut balance = 10;
    apply(&mut balance, &input)?;
    println!("committed={balance}");
    let rejected = apply(&mut balance, "alice,bad");
    assert!(rejected.is_err());
    assert_eq!(balance, 17);
    println!("rejected={} unchanged={balance}", rejected.is_err());
    let message = format!("{name}:{balance}");
    let result = thread::spawn(move || message)
        .join().map_err(|_| "worker panic")?;
    println!("worker={result}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_without_mutation() {
        let mut value = u64::MAX;
        assert!(apply(&mut value, "alice,1").is_err());
        assert_eq!(value, u64::MAX);
        assert!(parse("alice").is_err());
        assert!(parse(",1").is_err());
    }
}
```

本地使用独立安装的 Rust 1.63.0 执行 `cargo test` 和 `cargo run`，一个错误路径测试通过。容器命令提供同版本的复现方式，目录只包含该示例源码；原始输出没有随机值，编译耗时不用于比较。

```bash
cargo test --manifest-path ownership-lab/Cargo.toml
cargo run --quiet --manifest-path ownership-lab/Cargo.toml
# 可选的同版本容器复现
docker run --rm -v "$PWD/ownership-lab:/lab" -w /lab \
  rust:1.63.0-slim-bullseye sh -c 'cargo test && cargo run --quiet'
```

本地 Rust 1.63.0 工具链实测输出是：

```text
borrowed=alice amount=7
committed=17
rejected=true unchanged=17
worker=alice:17
```

错误输入未改变余额，只能证明这段代码先校验后提交。若把加法移动到解析之前，这个不变量就会被破坏；若在提交前调用支付接口，本地检查也无法回收已经发生的外部效果。实验的断言应随接口边界一起保留。

常规 CRUD 服务不必整体重写。边界清楚的解析器、CLI、代理组件更容易发挥 Rust 的资源控制与类型约束优势。引入前要同时接受编译时间、依赖治理和调试成本；出现所有权冲突时优先重新划分数据流，再考虑复制或共享。

## 参考文档

- [The Rust Programming Language — What Is Ownership?](https://doc.rust-lang.org/book/ch04-01-what-is-ownership.html)
- [The Rust Programming Language — Validating References with Lifetimes](https://doc.rust-lang.org/book/ch10-03-lifetime-syntax.html)
- [The Rust Programming Language — Recoverable Errors with Result](https://doc.rust-lang.org/book/ch09-02-recoverable-errors-with-result.html)
- [The Rust Programming Language — Extensible Concurrency with Send and Sync](https://doc.rust-lang.org/book/ch16-04-extensible-concurrency-sync-and-send.html)
- [Tokio Tutorial — Shared State](https://tokio.rs/tokio/tutorial/shared-state)
- [Why Discord is switching from Go to Rust — Discord Engineering](https://discord.com/blog/why-discord-is-switching-from-go-to-rust)
