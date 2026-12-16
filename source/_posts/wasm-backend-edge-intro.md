---
title: "Wasm 入门：后端与边缘计算的新载体"
date: 2023-11-16 12:23:00
description: "从栈式虚拟机、线性内存和 WASI 讲清 WebAssembly 的运行机制，结合 Rust 边缘函数与 Go 嵌入示例，分析插件系统与边缘计算的适用边界。"
categories:
  - 云原生
tags:
  - Wasm
  - 边缘计算
cover: /img/covers/wasm-backend-edge-intro.svg
---

给设备接入服务做可插拔的协议解析时，常见方案有三种：脚本引擎、动态库和嵌入式虚拟机。脚本引擎性能和类型安全通常不够；动态库与主进程共享地址空间，一个野指针就能把服务带崩；WebAssembly（Wasm）提供了一条中间路线：模块在严格沙箱中执行，由运行时编译成本地代码，能用 Rust、C、Go 等多种语言编写，也能在浏览器之外运行。

到 2023 年，Wasm 早已不限于浏览器：边缘函数平台用它执行租户代码，Envoy 用它写过滤器，数据库和流处理引擎用它做 UDF。真正动手前需要弄清三件事：虚拟机如何执行、内存为什么安全、WASI 能提供哪些系统能力。

<!-- more -->

## 核心机制：栈式虚拟机与线性内存

Wasm 模块是二进制格式，不是给 CPU 直接执行的机器码。运行时拿到模块后先做校验：类型检查、栈深度、控制流完整性，任何不合规的模块直接拒绝加载。校验通过后，运行时会把字节码编译成宿主架构的本地代码，主流运行时有两种策略：基线编译器尽快出代码（V8 的 Liftoff），优化编译器在后台生成更快的代码（TurboFan、Cranelift）。所以“Wasm 冷启动快”是有前提的：模块要先经过验证和编译，实例化本身很轻。

Wasm 是栈式虚拟机，指令从操作数栈上取值再压回结果；模块里可以定义函数、全局变量、内存、表（table）和导入导出。它没有可直接寻址的指针，guest 看到的是一段线性内存，本质上是连续的字节数组，所有读写都做边界检查。宿主可以把这段内存映射进自己的地址空间，但 guest 拿不到宿主地址，也不能发起系统调用，只能调用显式导入的函数。这就是沙箱的根基：能力全部来自 import。

表（table）用来存放函数引用，`call_indirect` 通过下标做间接调用，动态分发的虚函数表和回调靠它实现。运行时可以检查下标范围和函数签名，这既解决了动态调用问题，也是控制流完整性保护的一部分。线性内存只能增长不能收缩（`memory.grow`），32 位寻址下上限 4GB，单实例内存相互隔离，同一模块可以实例化多份。

## WASI：把系统能力收窄成接口

纯 Wasm 只能计算，读写文件、看时间、访问网络都得宿主给。WASI（WebAssembly System Interface）就是一套标准化的系统调用接口，用能力模型（capability-based）替代传统的全局权限：guest 只能访问宿主显式传入的文件描述符、预打开目录、命令行参数和环境变量。`preview1` 是当时稳定可用的版本，覆盖文件、时钟、随机数、参数、环境变量和部分轮询，socket 相关调用很有限，完整的网络接口和组件模型（component model）都还在推进中。这个现状决定了 2023 年 Wasm 的真实定位：适合无状态、短时、计算型的任务，还不适合把普通 HTTP 服务原样编译过去。

要在边缘平台跑，平台通常会提供自己的宿主接口，例如 KV 存储、对象存储、DNS 解析、队列发布，guest 代码通过这些 import 使用平台能力。好处是启动快、隔离强、不用管容器镜像；代价是接口被平台定义，换平台要改代码。下面用一个最朴素的 WASI 程序走通“Rust 编译、wasmtime 运行”：

```rust
// main.rs：只用 std，不依赖任何平台 SDK
use std::env;

fn main() {
    let args: Vec<String> = env::args().collect();
    let name = args.get(1).map(String::as_str).unwrap_or("world");
    // 模拟一段纯计算：计算名字的 FNV-1a 校验和
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in name.bytes() {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    println!("hello, {name}, fingerprint={hash:016x}");
}
```

编译与运行只需要几条命令（2023 年 Rust 的 WASI target 叫 `wasm32-wasi`）：

```bash
rustup target add wasm32-wasi
cargo build --release --target wasm32-wasi
wasmtime run target/wasm32-wasi/release/demo.wasm edward
```

产物通常在几百 KB 到几 MB 之间，取决于依赖和是否去掉符号。如果只是实时判断规则、做协议解析或校验签名，这个体积完全可以接受；发布前配合 `strip`、`opt-level = "s"` 和 `wasm-opt` 压缩，能省下不少传输和编译时间。

## 嵌入宿主：Go + wazero 的插件执行

边缘函数之外，更常见的后端场景是在主进程里跑不可信的插件或用户脚本。Go 没有官方 Wasm 运行时，wazero 是纯 Go 实现，不依赖 CGO，部署省心。下面示例演示怎么限制内存页、给执行加超时，并把 stdout 接到标准输出：

```go
package main

import (
	"context"
	"fmt"
	"os"
	"time"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/imports/wasi_snapshot_preview1"
)

func runPlugin(ctx context.Context, wasmPath string) error {
	wasm, err := os.ReadFile(wasmPath)
	if err != nil {
		return fmt.Errorf("read plugin: %w", err)
	}

	runCtx, cancel := context.WithTimeout(ctx, 200*time.Millisecond)
	defer cancel()

	// 限制线性内存最多 256 页（每页 64KB，即 16MB），超时后终止 guest
	cfg := wazero.NewRuntimeConfig().
		WithMemoryLimitPages(256).
		WithCloseOnContextDone(true)
	r := wazero.NewRuntimeWithConfig(runCtx, cfg)
	defer r.Close(context.Background())

	wasi_snapshot_preview1.MustInstantiate(runCtx, r)
	_, err = r.InstantiateWithConfig(runCtx, wasm,
		wazero.NewModuleConfig().
			WithStdout(os.Stdout).
			WithArgs("plugin", "demo"))
	if err != nil {
		return fmt.Errorf("run plugin: %w", err)
	}
	return nil
}
```

这里有三个容易忽略的点。`WithMemoryLimitPages` 限制的是 guest 的线性内存，不包含宿主开销；`WithCloseOnContextDone` 会周期性检查上下文，能中断长时间运行的 guest 并关闭模块，但会带来一点性能开销，也不能保证在任意指令处立即停下。生产环境如果反复执行同一个插件，应该先用 `CompileModule` 编译一次，再按请求 `InstantiateModule`，每个实例用独立配置并在结束后关闭；宿主函数通过 `NewHostModuleBuilder` 显式暴露，任何传给 guest 的缓冲区都要拷贝和校验，同时限制并发实例数和 CPU 时间。

## 边界与坑点：别把它当万能容器

冷启动优势会被依赖体积吃掉。一个带重型依赖的 Rust 模块编译后可能几十 MB，边缘平台拉取和编译的时间并不短；优化要配合 `strip`、`opt-level = "s"` 和 `wasm-opt`，尽量裁剪依赖，有条件的运行时还会缓存 AOT 编译产物。

内存不能释放回宿主。长生命周期实例如果反复处理大对象，线性内存会只涨不缩，通常要靠实例回收或定期重建解决，前面用 `WithMemoryLimitPages` 设上限也是在兜这个底。

线程模型不完整。Wasm threads 需要 shared memory 和原子指令，工具链和运行时支持参差不齐，WASI 侧的标准线程支持当时并不成熟，Rust async 运行时能做并发，但网络 I/O 仍受宿主接口限制。

可观测性弱。异常栈要看带 DWARF 调试信息的模块，profiling 工具也远不如 JVM 成熟，线上排障往往要额外保留符号表并准备好不带优化的调试构建。

安全边界也要说清。Wasm 隔离的是 guest 与宿主内存，同进程内的侧信道、资源耗尽和宿主接口设计缺陷不在沙箱的默认保护范围内。WASI 的能力模型只约束宿主给了什么，如果宿主函数把整块文件系统或任意 HTTP 代理暴露出去，沙箱的收益会大打折扣。

比较合适的落点是插件系统、边缘轻函数、数据库或流引擎的 UDF；长连接网关、依赖大量原生库的重 IO 服务，继续用容器更省力。先用一个小插件验证工具链、宿主接口和内存上限，再决定要不要扩大范围。

## 参考文档

- [MDN — WebAssembly concepts](https://developer.mozilla.org/en-US/docs/WebAssembly/Guides/Concepts)
- [WASI preview1 ABI documentation](https://github.com/WebAssembly/WASI/blob/wasi-0.1/preview1/docs.md)
- [wazero Go package documentation](https://pkg.go.dev/github.com/tetratelabs/wazero)
- [Eli Bendersky — FAAS in Go with WASM, WASI and Rust](https://eli.thegreenplace.net/2023/faas-in-go-with-wasm-wasi-and-rust)
- [Wasmtime — Using the Wasmtime CLI](https://docs.wasmtime.dev/cli.html)
