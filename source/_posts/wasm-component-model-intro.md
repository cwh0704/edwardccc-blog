---
title: "Wasm Component Model 入门"
date: 2025-08-24 16:16:00
description: "从 WIT 接口、组件模型与 WASI Preview 2 讲起，演示用 Rust 编写 Wasm 组件并在 wasmtime 中调用的流程，分析沙箱边界与落地限制。"
categories:
  - 云原生
tags:
  - Wasm
  - Component Model
cover: /img/covers/wasm-component-model-intro.svg
---

想做可插拔的沙箱扩展时，常见方案无非几种：在主流程里加各种 `if`，每来个定制需求就改一次代码；上容器做插件，启动太慢、单次调用隔离又太重；嵌入脚本引擎，对多语言团队不够友好。Wasm 以前主要被当作浏览器里的东西，但这几年服务端生态变化很大，组件模型加上 WASI Preview 2 让“带强类型接口的沙箱插件”变得可行。

<!-- more -->

## 核心模块、组件与 WIT

早期的核心 Wasm 模块只能导出带数值类型（`i32`、`i64`、`f32`、`f64`）的函数，传字符串、结构体、错误结果全靠调用双方约定线性内存布局，跨语言复用非常痛苦。组件模型（Component Model）在核心模块之上加了一层标准化的类型系统和组合规则：一个组件可以导入、导出具有高级类型（字符串、列表、记录、变体、结果、资源句柄）的接口，接口用 WIT（WebAssembly Interface Types）描述。

WIT 文件按包、接口、世界（world）组织。接口声明函数签名，world 声明一个组件需要从宿主导入什么、向宿主导出什么。组件之间的连接、类型适配由规范定义的 canonical ABI 完成，宿主和客人可以用不同语言编写，只要都实现同一份 WIT。WASI Preview 2（WASI 0.2）就是在组件模型之上定义的一组标准接口，包括时钟、随机数、文件系统、套接字等，并且把能力收窄成显式导入：组件要读文件，宿主必须通过 WASI 上下文把某个目录授权给它，否则实例化时就会因为缺少导入而失败。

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

这里生成的 trait 路径由 WIT 包名、接口名和命名空间决定，导出类型统一放在 `exports` 模块下，`export!` 宏负责生成 ABI 胶水代码。`input.len()` 返回的是字节数而不是字符数，如果长度限制按字符算要改用 `chars().count()`，否则中文或多字节字符会被提前拒绝；`to_lowercase()` 在某些语言下还会改变字节长度，如果下游按长度做限制要留意。

构建产物是一个 `.wasm` 组件。可以用 `cargo component build --release`，也可以用 Rust 的 `wasm32-wasip2` 目标配合 `wit-bindgen` 编译，不同工具链对 WIT 依赖和 WASI 版本的支持略有差异，CI 里要固定工具链版本。这里要注意，guest 里的 `std` 并非完整操作系统，线程、文件、网络等能力取决于目标环境和导入的 WASI 接口。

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
    // 组件模型在 wasmtime 默认编译特性下已启用，这里显式声明更清楚
    config.wasm_component_model(true);
    config.consume_fuel(true);
    let engine = Engine::new(&config)?;

    let component = Component::from_file(&engine, "filter.wasm")?;
    let mut linker = Linker::new(&engine);
    let mut store = Store::new(&engine, ());
    store.set_fuel(1_000_000)?;

    let instance = FilterPlugin::instantiate(&mut store, &component, &linker)?;
    let filter = instance.demo_filter_filter();
    let result = filter.call_clean(&mut store, "  Hello Wasm  ")?;
    println!("result = {result:?}");
    Ok(())
}
```

生成的方法名由 WIT 的包名、接口名和函数名决定，写代码时可以看宏展开或生成的文档；`instantiate` 返回绑定后的 world 实例，再通过接口访问器拿到导出对象。燃料用完会触发 trap，但 fuel 按指令计数，不直接对应墙上时间，而且会给执行带来额外开销，需要限制真实耗时可以配合 epoch interruption，在宿主线程里推进 epoch。如果组件导入了 WASI 接口，还要在 `Linker` 里用 `wasmtime-wasi` 注册相应接口，并在 `Store` 状态里提供 WASI 上下文，只预打开必要的目录、只提供必要的环境变量；同时记得用 `StoreLimitsBuilder` 给线性内存、实例数等设上限，否则插件仍然可以靠大量分配拖垮宿主。这一步决定了插件的能力边界，也是部署前安全检查的重点。

## 适合什么场景，有哪些边界

比较合适的落点是“多租户、小粒度、不可信逻辑”：数据清洗规则、Webhook 转换、策略判断、边缘网关的过滤器。这类逻辑吞吐要求可控，调用是短小的函数式操作，沙箱隔离和跨语言接口能直接带来价值，冷启动和资源密度也比容器有优势。

它的限制也很现实。跨边界的字符串和列表会发生拷贝，单次调用开销不算高但远大于进程内函数调用，接口设计要尽量粗粒度，别把高频循环拆成逐条跨边界调用。WASI Preview 2 目前还没有把线程模型纳入标准，异步能力主要依赖组件模型的异步提案和后续演进的 WASI 0.3 方向，涉及阻塞 IO、长连接、线程池或依赖原生动态库的服务，短期内仍然应该用容器承载。生态成熟度也不一致：Rust 支持最好，C/C++ 需要工具链适配，Go（TinyGo）和 Python 编译到组件的语言特性限制和体积都要实测，调试器、性能剖析工具也不如原生语言顺手。安全上，Wasm 沙箱防的是越权内存访问和系统调用，插件返回错误数据、消耗过多资源、放大输出体积这些问题依然需要宿主用 fuel、epoch、内存限额、超时和业务校验兜底。借鉴 Preview 1 到 Preview 2 的迁移经验，接入前应把 WIT 包固定版本并纳入兼容性测试，接口演进尽量只增不改，比推翻重来省事得多。

## 参考文档

- [An Overview of WIT — The WebAssembly Component Model](https://component-model.bytecodealliance.org/design/wit.html)
- [Building a simple component (Rust) — The WebAssembly Component Model](https://component-model.bytecodealliance.org/language-support/building-a-simple-component/rust.html)
- [Wasmtime — The WebAssembly Component Model](https://component-model.bytecodealliance.org/running-components/wasmtime.html)
- [Component Struct — Wasmtime API Documentation](https://docs.wasmtime.dev/api/wasmtime/component/struct.Component.html)
- [WASI 0.2 Launched — Bytecode Alliance](https://bytecodealliance.org/articles/WASI-0.2)
