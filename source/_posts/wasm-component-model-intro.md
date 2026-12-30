---
title: "Wasm Component Model 入门"
date: 2025-08-24 16:16:00
description: "从 WIT 接口、组件模型与 WASI Preview 2 讲起，演示用 Rust 编写 Wasm 组件并在 wasmtime 中调用的流程，分析沙箱边界与使用限制。"
categories:
  - 云原生
tags:
  - Wasm
  - Component Model
cover: /img/covers/wasm-component-model-intro.svg
---

插件需要跨语言传递字符串、结果和资源句柄，核心 Wasm 模块的函数与线性内存约定不够直接。组件模型把这些约定提升为可检查的接口，宿主仍需提供能力、资源限额和错误处理。这里固定一组工具版本，完成无 WASI 导入的过滤组件与宿主调用。

<!-- more -->

## WIT 表达接口，canonical ABI 负责边界转换

核心模块和组件是不同二进制形态。核心模块提供函数、内存与表等基础机制，组件在其上描述更丰富的类型与组合。文件都可以叫 `.wasm`，扩展名不能判断产物；用组件加载器打开未经包装的核心模块，会在加载阶段失败。

WIT 的 package 组织命名空间和版本，interface 定义函数及类型，world 声明宿主必须提供的导入与组件提供的导出。它能检查两端是否理解同一份类型，却不会表达金额范围、时间顺序或授权策略，这些仍属于业务契约。

字符串、列表和结果通过 canonical ABI 在高级类型与核心模块表示之间转换。宿主参数可能需要编码、分配和复制到线性内存，返回值也需要读取并清理。一次高级函数调用包含多步边界工作，不能用进程内函数调用成本直接估算吞吐。

### 资源句柄不是任意指针

WIT resource 表达由一端拥有、另一端借用或持有的资源句柄，支持明确的释放关系。它不能把宿主地址直接暴露给组件，也不自动保证句柄背后的对象具有正确业务权限。连接、文件和租户上下文应通过受限接口关联，不应让插件猜测内部标识。

跨边界返回字符串时，还存在调用后的清理阶段。生成绑定会处理相应的 post-return 协议，手写低层调用则必须遵守顺序。忽略清理可能累积内存，过早释放可能破坏返回值；类型安全不等于省去生命周期责任。

```mermaid
flowchart LR
  A[WIT world 与接口] --> B[生成 guest 绑定]
  B --> C[编译核心模块]
  C --> D[包装成组件]
  A --> E[生成 host 绑定]
  D --> F[组件加载与实例化]
  E --> F
  F --> G[类型检查后的调用]
```

## 构建链路只采用一种产物路线

实验固定 Rust 1.89.0、wit-bindgen 0.41.0、wasm-tools 1.225.0 与 Wasmtime 31.0.0。选择 `wasm32-unknown-unknown` 编译核心模块，再由 `wasm-tools component new` 包装；不把这个目标的直接产物当成组件，也不把两种构建路线交叉拼接。

guest 使用拥有的 `String` 接收参数，长度按 UTF-8 字节计算。去掉首尾空白并转小写后再次检查输出长度，避免大小写转换扩大结果。输入、输出与错误都写入 WIT 类型，普通业务拒绝和执行 trap 分开处理。

代码只进行字符串处理，没有文件、时钟或网络导入，因此宿主可以使用空 Linker。编译时出现额外导入，应先查看产物并解释来源，不能为了实例化成功盲目注册全部系统接口。依赖增加也可能改变导入集合，需要纳入产物检查。

### 完整 guest、host 与构建命令

预备 rustup、Cargo、C 编译器及本机链接工具。独立目录包含一份共享 WIT 与两个 Cargo 项目，首次构建需要访问依赖仓库。指令会新建 `component-lab`，应在没有同名目录的位置执行，生成后保存各项目的锁文件。

```bash
mkdir component-lab
cd component-lab
mkdir -p wit guest/src host/src
cat > wit/filter.wit <<'WIT'
package demo:filter@0.1.0;
interface filter {
  clean: func(input: string) -> result<string, string>;
}
world filter-plugin {
  export filter;
}
WIT
cat > guest/Cargo.toml <<'TOML'
[package]
name = "filter-guest"
version = "0.1.0"
edition = "2021"
[lib]
crate-type = ["cdylib"]
[dependencies]
wit-bindgen = "=0.41.0"
[profile.release]
panic = "abort"
TOML
cat > guest/src/lib.rs <<'RUST'
wit_bindgen::generate!({ path: "../wit", world: "filter-plugin" });
struct Filter;
impl exports::demo::filter::filter::Guest for Filter {
    fn clean(input: String) -> Result<String, String> {
        if input.len() > 1024 { return Err("input too large".into()); }
        let output = input.trim().to_lowercase();
        if output.len() > 1024 { return Err("output too large".into()); }
        Ok(output)
    }
}
export!(Filter);
RUST
cat > host/Cargo.toml <<'TOML'
[package]
name = "filter-host"
version = "0.1.0"
edition = "2021"
[dependencies]
anyhow = "=1.0.98"
wasmtime = { version = "=31.0.0", default-features = false, features = ["component-model", "cranelift", "runtime", "std", "gc", "gc-null"] }
TOML
cat > host/src/main.rs <<'RUST'
use wasmtime::component::{Component, Linker};
use wasmtime::{Config, Engine, Store, StoreLimits, StoreLimitsBuilder};
wasmtime::component::bindgen!({ path: "../wit", world: "filter-plugin" });
struct Host { limits: StoreLimits }
fn main() -> anyhow::Result<()> {
    let mut config = Config::new();
    config.wasm_component_model(true).consume_fuel(true);
    let engine = Engine::new(&config)?;
    let component = Component::from_file(&engine, "filter.component.wasm")?;
    let limits = StoreLimitsBuilder::new().memory_size(16 * 1024 * 1024)
        .instances(4).memories(2).tables(2).build();
    let mut store = Store::new(&engine, Host { limits });
    store.limiter(|s| &mut s.limits);
    store.set_fuel(1_000_000)?;
    let linker = Linker::new(&engine);
    let instance = FilterPlugin::instantiate(&mut store, &component, &linker)?;
    let filter = instance.demo_filter_filter();
    let ok = filter.call_clean(&mut store, "  Hello WASM  ")?;
    assert_eq!(ok, Ok("hello wasm".to_string()));
    let large = "x".repeat(1025);
    let rejected = filter.call_clean(&mut store, &large)?;
    assert_eq!(rejected, Err("input too large".to_string()));
    store.set_fuel(0)?;
    let trapped = filter.call_clean(&mut store, "hello").is_err();
    assert!(trapped);
    println!("OK={ok:?}");
    println!("REJECT={rejected:?}");
    println!("FUEL_ZERO_TRAP={trapped}");
    Ok(())
}
RUST
rustup toolchain install 1.89.0 --profile minimal
rustup target add wasm32-unknown-unknown --toolchain 1.89.0
cargo +1.89.0 install --locked wasm-tools --version 1.225.0
cargo +1.89.0 build --release --manifest-path guest/Cargo.toml \
  --target wasm32-unknown-unknown
wasm-tools component new \
  guest/target/wasm32-unknown-unknown/release/filter_guest.wasm \
  -o filter.component.wasm
wasm-tools validate filter.component.wasm
wasm-tools component wit filter.component.wasm
cargo +1.89.0 run --manifest-path host/Cargo.toml
```

核心模块中的组件类型元数据由 guest 绑定生成，包装工具据此构造组件导出。这条路线没有 Preview 1 导入，不需要 Preview 1 adapter；若换成带系统调用的目标，必须重新检查导入与适配步骤，不能继续照抄空 Linker。

本地 Rust 1.89.0 已成功编译 guest，wasm-tools 1.225.0 完成包装与校验。`component wit` 的实测输出保留导出接口与函数签名，打印的外层 world 名称来自产物，不影响按导出接口链接。

```wit
package root:component;
world root {
  export demo:filter/filter@0.1.0;
}
package demo:filter@0.1.0 {
  interface filter {
    clean: func(input: string) -> result<string, string>;
  }
}
```

WIT 打印用于检查接口元数据，`validate` 用于检查二进制结构。host 的链接、实例化与调用仍需独立验证；此处 host 尚未编译运行，后续调用输出为预期值，构建与运行状态分别记录。

## 宿主区分业务错误与执行失败

生成的 host 绑定根据共享 WIT 检查导出名称与类型。导入缺失或签名不匹配会在实例化或类型检查时失败，不应进入业务调用。接口中 `result<string,string>` 的错误属于插件正常返回，调用外层的错误则可能来自 trap、燃料耗尽或其他运行时失败。

本地测试环境预期输出包含一次正常清洗、一次长度拒绝和一次零燃料 trap。尚未实际编译执行的环境不能把它标成实测结果，也不能用这组结果声称做过吞吐或隔离压测。

```text
OK=Ok("hello wasm")
REJECT=Err("input too large")
FUEL_ZERO_TRAP=true
```

普通错误返回之后可以继续调用，trap 之后是否复用实例需要明确策略。插件可能已经修改自己的内存，宿主不能假设调用失败等于状态回滚。测试中的零燃料调用发生在最后，实际服务可以销毁失败实例并从受控初始化状态重建。

宿主也要限制进入 ABI 转换前的参数体积。guest 的检查发生在参数已经传入之后，不能保护 host 免受超大请求分配。输出大小、错误消息长度与日志内容同样需要限制，插件返回正常字符串也可能携带错误业务数据。

## WASI 能力与资源预算互不替代

WASI Preview 2 提供标准化系统接口，但宿主需要显式注册接口并设置上下文。缺少接口可能使实例化失败；接口已注册但没有授权目录时，文件访问通常在调用时受拒绝。不能把“不预打开目录”与“无法链接文件接口”混成同一种错误。

只授予必要目录和网络目标，不继承全部环境变量或宿主权限。自定义导入同样可能绕过能力限制，例如把任意 URL 交给宿主请求、把任意路径交给宿主打开。安全审查应追踪导入函数的实际权限，不只检查组件自己的线性内存。

fuel 控制执行工作量，不直接对应墙上时间，也不覆盖任意宿主函数的耗时。epoch interruption 可以协助限制执行期限，但需要宿主推进 epoch；网络与存储导入还需各自的超时和取消。即使插件无法越界读内存，也可能占满执行线程或返回大量无效结果。

示例的内存限制按每份线性内存计算，数量限制另行设置，不能直接解释成整个宿主进程只有十六兆内存。编译器、组件代码、宿主对象与输入输出缓冲都在额外预算中。并发实例的总量必须在服务层控制，不能只给每个 Store 一个较大的上限。

同步调用适合短小插件逻辑，不适合把长连接和复杂阻塞流程全部塞进一次调用。宿主的异步调度与组件接口本身的异步语义需要分别讨论；本例没有使用异步组件接口，也不依赖未纳入这份固定接口的后续提案。

## 版本演进与失败回退

WIT 包版本、绑定生成器、guest 编译器和 host runtime 应一起锁定。添加字段或改变结果类型会影响双方生成代码，不能只升级 guest 文件。发布前用固定输入做类型与行为兼容测试，再用影子请求验证真实数据分布。

组件缓存需要记录内容摘要与接口版本。宿主升级后，旧的预编译缓存不能无条件复用；缓存失效时仍应能重新编译原始组件。回滚要保留旧 WIT、旧组件与配套 runtime，而非仅把文件名换回去。

适合的边界是短小、受限、可以表达成强类型接口的数据清洗与规则判断。跨边界成本要求适当批量化，但批次过大又增加内存和失败重做范围。需要完整操作系统行为、原生动态库或复杂长期状态时，独立进程或容器通常更容易建立恢复协议。

沙箱负责限制越权访问，业务数据仍由宿主校验。插件边界的验收应覆盖输入上限、返回类型、资源预算、失败实例销毁与版本回退，并检查这些路径在同一套测试中是否可重复执行。

## 参考文档

- [An Overview of WIT — The WebAssembly Component Model](https://component-model.bytecodealliance.org/design/wit.html)
- [Building a simple component (Rust) — The WebAssembly Component Model](https://component-model.bytecodealliance.org/language-support/building-a-simple-component/rust.html)
- [Wasmtime — The WebAssembly Component Model](https://component-model.bytecodealliance.org/running-components/wasmtime.html)
- [Component Struct — Wasmtime 31.0.0 API Documentation](https://docs.rs/wasmtime/31.0.0/wasmtime/component/struct.Component.html)
- [WASI 0.2 Launched — Bytecode Alliance](https://bytecodealliance.org/articles/WASI-0.2)
