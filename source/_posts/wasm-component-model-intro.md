---
title: "Wasm Component Model 入门"
date: 2025-08-24 16:16:00
description: "从 WIT 接口定义、组件模型与 WASI Preview 2 讲起，演示用 Rust 编写 Wasm 组件并在 wasmtime 宿主中调用的完整流程，并分析沙箱能力边界、跨边界开销与工程落地限制。"
categories:
  - 云原生
tags:
  - Wasm
  - Component Model
cover: /img/covers/wasm-component-model-intro.svg
---

给一个数据处理平台做租户自定义规则时，最初的方案是在主流程里加各种 `if`，每来一个定制需求就改一次代码；后来想做插件机制，容器启动太慢、资源隔离又重，嵌入脚本引擎则对多语言团队不够友好。Wasm 以前主要被当作浏览器里的东西，但这几年服务端生态变化很大，组件模型加上 WASI Preview 2 让“带强类型接口的沙箱插件”变得可行。我在本地用 Rust 和一个 wasmtime 宿主跑通了一个小例子，记录一下关键概念。

<!-- more -->

## 核心模块、组件与 WIT

早期的核心 Wasm 模块只能导出带数值类型（`i32`、`i64`、`f32`、`f64`）的函数，传字符串、结构体、错误结果全靠调用双方约定线性内存布局，跨语言复用非常痛苦。组件模型（Component Model）在核心模块之上加了一层标准化的类型系统和组合规则：一个组件可以导入、导出具有高级类型（字符串、列表、记录、变体、结果、资源句柄）的接口，接口用 WIT（WebAssembly Interface Types）描述。

WIT 文件按包、接口、世界（world）组织。接口声明函数签名，world 声明一个组件需要从宿主导入什么、向宿主导出什么。组件之间的连接、类型适配由规范定义的 canonical ABI 完成，宿主和客人可以用不同语言编写，只要都实现同一份 WIT。WASI Preview 2（WASI 0.2）就是在组件模型之上定义的一组标准接口，包括时钟、随机数、文件系统、网络等，并且把能力收窄成显式导入：组件要读文件，宿主必须通过 WASI 上下文把某个目录授权给它，否则实例化时就会因为缺少导入而失败。

```wit
package demo:filter@0.1.0;

interface filter {
  clean: func(input: string) -> result<string, string>;
}

world filter-plugin {
  export filter;
}
```

## 写一个 Rust 组件

客人侧可以直接用 `wit-bindgen` 根据 WIT 生成 Rust 绑定，把 world 里的接口实现成 trait，再把实现类型导出。下面的组件把输入字符串去掉首尾空白并转小写，超过长度限制时返回错误：

```rust
wit_bindgen::generate!({
    path: "wit",
    world: "filter-plugin",
});

struct Filter;

impl exports::demo::filter::filter::Guest for Filter {
    fn clean(input: String) -> Result<String, String> {
        if input.len() > 1024 {
            return Err("input too large".to_string());
        }
        Ok(input.trim().to_lowercase())
    }
}

export!(Filter);
```

构建产物是一个 `.wasm` 组件。可以用 `cargo component build --release`，也可以用 Rust 的 `wasm32-wasip2` 目标配合 `wit-bindgen` 编译。这里要注意，guest 里的 `std` 并非完整操作系统，线程、文件等能力取决于目标环境和导入的 WASI 接口。

## 在 wasmtime 宿主中调用

宿主侧同样用宏从 WIT 生成强类型绑定，加载组件、实例化并调用导出的函数。下面是一个最小例子，用 fuel 机制限制执行步数，防止插件里的死循环拖死宿主：

```rust
use wasmtime::component::{Component, Linker};
use wasmtime::{Config, Engine, Store};

wasmtime::component::bindgen!({
    path: "wit",
    world: "filter-plugin",
});

fn main() -> anyhow::Result<()> {
    let mut config = Config::new();
    config.wasm_component_model(true);
    config.consume_fuel(true);
    let engine = Engine::new(&config)?;

    let component = Component::from_file(&engine, "filter.wasm")?;
    let linker = Linker::new(&engine);
    let mut store = Store::new(&engine, ());
    store.set_fuel(1_000_000)?;

    let instance = FilterPlugin::instantiate(&mut store, &component, &linker)?;
    let filter = instance.demo_filter_filter();
    let result = filter.call_clean(&mut store, "  Hello Wasm  ")?;
    println!("result = {result:?}");
    Ok(())
}
```

生成的方法名由 WIT 的包名、接口名和函数名决定，写代码时可以看宏展开或文档。如果组件导入了 WASI 接口，还需要在 `Linker` 里注册 `wasmtime-wasi` 提供的上下文，并且只预打开必要的目录、只提供必要的环境变量。这一步决定了插件的能力边界，也是部署前安全检查的重点。

## 适合什么场景，有哪些边界

我最看好的落点是“多租户、小粒度、不可信逻辑”：数据清洗规则、Webhook 转换、策略判断、边缘网关的过滤器。这类逻辑吞吐要求可控，调用是短小的函数式操作，沙箱隔离和跨语言接口能直接带来价值。

它的限制也很现实。第一，跨边界的字符串和列表会发生拷贝，单次调用开销不算高但远大于进程内函数调用，接口设计要尽量粗粒度，别把高频循环拆成逐条跨边界调用。第二，WASI Preview 2 在 2025 年还没有覆盖线程和完整的异步模型，涉及阻塞 IO、长连接、线程池或依赖原生动态库的服务，仍然应该用容器承载。第三，生态成熟度不一致，Rust 支持最好，C/C++ 需要工具链适配，Go、Python 编译到组件的限制和体积都要实测；调试器、性能剖析工具也不如原生语言顺手。第四，运行时本身的保护不能代替业务校验：Wasm 沙箱防的是越权内存访问和系统调用，插件返回错误数据、消耗过多内存（还需要用 store limiter 限制内存上限）依然需要宿主兜底。借鉴 Preview 1 到 Preview 2 的迁移经验，接入前应把 WIT 包固定版本并纳入兼容性测试，接口演进只增不改比推翻重来省事得多。
