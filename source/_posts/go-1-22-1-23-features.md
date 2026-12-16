---
title: "Go 1.22 与 1.23：路由增强、迭代器与性能"
date: 2024-09-07 20:42:00
description: "整理 Go 1.22 标准库路由增强、整数范围循环与循环变量修复，以及 Go 1.23 迭代器和定时器语义变化，结合示例说明升级时的语言版本与兼容坑点。"
categories:
  - 后端开发
tags:
  - Go
  - 新特性
cover: /img/covers/go-1-22-1-23-features.svg
---

Go 1.22 让 `net/http` 原生支持方法和路径参数，Go 1.23 又把 `range` 扩展到了函数迭代器，并调整了 `time.Timer` 的通道语义。两个版本相隔半年，改动看起来不算大，但有几处会改变老代码的行为，升级前值得系统梳理一遍。

<!-- more -->

## 标准库路由：方法和路径参数

在 Go 1.22 之前，标准库 `ServeMux` 只能按路径前缀匹配，RESTful 接口里的 `GET /articles/42` 要么用第三方路由库，要么自己在 handler 里切字符串。1.22 的 pattern 支持 `[METHOD ][HOST]/[PATH]` 语法，路径里可以用 `{name}` 匹配单个段、`{name...}` 匹配剩余多段，`{$}` 表示路径结束锚点。注册带 host 的 pattern 还可以按虚拟主机分流。

```go
func main() {
    mux := http.NewServeMux()

    // Go 1.22 起可以直接声明方法和路径参数
    mux.HandleFunc("GET /articles/{id}", func(w http.ResponseWriter, r *http.Request) {
        id := r.PathValue("id")
        fmt.Fprintf(w, "article=%s\n", id)
    })
    mux.HandleFunc("POST /articles", createArticle)

    // {$} 只匹配根路径 "/"，避免 "/" 前缀吞掉所有请求
    mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
        w.Write([]byte("home"))
    })

    log.Fatal(http.ListenAndServe(":8080", mux))
}
```

路由冲突会在注册时直接 panic，而不是运行到某个请求才暴露。例如同时注册 `GET /articles/{id}` 和 `GET /articles/{slug}` 会因为无法区分优先级而 panic；而 `GET /articles/{id}` 和 `GET /articles/latest` 可以共存，后者更具体，优先匹配。方法不匹配时标准库会返回 405 并带上 `Allow` 头，不再需要自己判断。升级时要注意：以前用 `mux.Handle("/", ...)` 兜底所有路径的写法，在新语法下 `GET /` 仍然匹配所有 GET 路径，但 `GET /{$}` 只匹配根路径；标准路由只解决匹配，中间件、请求体校验、错误统一响应仍然要自己包一层。

Go 1.23 还给 `http.Request` 增加了 `Pattern` 字段，记录命中的路由模板，做指标时可以直接按模板打标签，而不是把具体 id 带进去造成高基数；`ServeMux` 的 pattern 也允许方法和路径之间有多个空格或 tab。对已经上了 Kubernetes 或者有统一监控的服务，这个字段比事后用正则归一化路径靠谱得多。

## 循环变量与 range over int

Go 1.22 修复了一个存在多年的经典陷阱：`for` 循环里的迭代变量在每次迭代时都是新变量。在 1.21 及之前，下面的代码经常出问题，所有 goroutine 可能都读到最后一个 id：

```go
for _, id := range ids {
    go func() {
        process(id) // 1.21 需要写成 func(id string) { ... }(id)
    }()
}
```

从 1.22 开始，这段代码的闭包各自捕获当次迭代的变量。但有个容易忽略的前提：这个语言特性由 `go.mod` 里的 `go` 版本决定。如果模块还写着 `go 1.20`，即使用 1.22 的工具链编译，循环变量仍然沿用旧语义。升级工具链和升级 `go.mod` 版本号最好分两步做，一次性改掉可能让依赖旧行为的代码暴露问题。可以先在构建时加 `-gcflags=all=-d=loopvar=2`，让编译器列出每一处语义发生变化的循环，重点检查 goroutine 闭包、函数切片和延迟执行。`go 1.22` 之后 `go vet` 也会按新语义调整提示，旧模块升级时别把 vet 警告直接忽略。

同一版本加入的 `range over int` 简化了计数循环，`for i := range 10` 等价于 `for i := 0; i < 10; i++`，n 为负数或 0 时执行 0 次。做批量拉取时我常用它配合分页，省掉一个临时变量。Go 1.22 还引入了 `math/rand/v2`，提供 PCG 和 ChaCha8 两种新的随机源，API 比旧包更干净，新代码可以直接用它。

## Go 1.23 迭代器：range over func

Go 1.23 把迭代器变成了语言级能力：只要类型是 `func(yield func(T) bool)` 这样的函数，就能直接被 `range` 遍历。标准库新增了 `iter` 包，定义了 `iter.Seq[T]` 和 `iter.Seq2[K, V]`，`slices` 增加了 `All`、`Values`、`Backward`、`Collect`、`Sorted`、`Chunk` 等函数，`maps` 也提供了 `All`、`Keys`、`Values`、`Collect`、`Insert`。把 map 的 key 收集并排序现在可以写成一行 `slices.Sorted(maps.Keys(m))`。

```go
package main

import (
    "bufio"
    "fmt"
    "io"
    "iter"
    "strings"
)

// Lines 逐行读取，调用方 break 时 yield 返回 false，迭代器应尽快退出
func Lines(r io.Reader) iter.Seq[string] {
    return func(yield func(string) bool) {
        sc := bufio.NewScanner(r)
        sc.Buffer(make([]byte, 64*1024), 1024*1024) // Scanner 默认单行上限 64KB
        for sc.Scan() {
            if !yield(sc.Text()) {
                return
            }
        }
    }
}

func countLongLines(r io.Reader) int {
    n := 0
    for line := range Lines(r) {
        if len(line) > 80 {
            n++ // 想提前退出可以直接 break
        }
    }
    return n
}

func main() {
    input := strings.NewReader("short\n" + strings.Repeat("x", 100) + "\n")
    fmt.Println(countLongLines(input))
}
```

写迭代器时最重要的是遵守 `yield` 的返回值：调用方 `break`、`return` 或 panic 时，后续迭代应当停止，否则运行时会触发 panic，提示迭代器在 yield 返回 false 后继续迭代。如果迭代器内部打开了文件或锁，`defer` 要写在迭代器函数体内，这样调用方 break 触发函数返回时能正常释放。迭代器本身不保证并发安全，也不要在遍历过程中修改底层集合。另外 `bufio.Scanner` 遇到超过 token 上限的长行会直接停止，用自定义换行迭代器时要显式设置缓冲区大小；上面的示例为简洁省略了 `sc.Err()` 的处理，生产代码可以返回 `iter.Seq2[string, error]` 或先检查错误。需要在不支持 range 的上下文里手动推进时，可以用 `iter.Pull` 拿到 next 和 stop，但必须记得 defer stop。

## Timer 语义变化与性能相关改动

Go 1.23 把 `time.Timer` 和 `time.Ticker` 的通道改成了无缓冲，并且 `Stop` 和 `Reset` 保证不会读到发送中的旧值。以前常见的做法是 `Reset` 前后手动 drain 一次通道，避免残留的过期 tick；新语义下不再需要这段别扭的代码，`Reset` 可以直接调用。同时，不再被引用的 timer 可以被垃圾回收，即使没有 Stop，长循环里 `time.After` 的泄漏问题也比以前轻，但显式 Stop 仍是好习惯。需要注意 timer 通道的 `cap` 和 `len` 现在恒为 0，靠 `len(t.C) == 1` 判断是否到期的代码要改成非阻塞 `select`；超短 timer 在 `select` 里和另一个就绪通道竞争的结果也会和以前不同。

这些新行为只在主程序的 `go.mod` 声明 Go 1.23 或更高版本时生效，旧模块继续沿用旧行为；可以用环境变量或 `go.mod` 的 `godebug` 指令设 `asynctimerchan=1` 临时恢复旧语义来定位问题，`asynctimerchan=0` 则强制新语义。升级时要重点回归轮询 timer 通道长度、依赖旧缓冲行为写测试、以及通过 `go.mod` 混合语言版本的服务。

工具链方面，Go 1.23 开始默认在本机收集遥测计数（`go telemetry local`），上传需要显式 opt-in，不想收集可以执行 `go telemetry off` 关闭，CI 环境里最好统一配置避免误解。标准库还新增了 `unique` 包，用 `unique.Make` 把重复的比较值做成可比较的 `Handle`，适合大量重复字符串去重和作为 map key 降低内存占用，但别把它当成必须的优化。

整体升级建议：先用 1.22/1.23 工具链编译并跑完整测试，再分模块调整 `go.mod` 的 `go` 行，重点回归循环变量闭包、定时任务、`len(timer.C)` 这类写法以及路由注册和 405 行为；确认测试和基准稳定后再逐步推向线上。

## 参考文档

- [Go 1.22 Release Notes](https://go.dev/doc/go1.22)
- [Go 1.23 Release Notes](https://go.dev/doc/go1.23)
- [The Go Blog — Routing Enhancements for Go 1.22](https://go.dev/blog/routing-enhancements)
- [The Go Blog — Range Over Function Types](https://go.dev/blog/range-functions)
- [net/http — ServeMux](https://pkg.go.dev/net/http#ServeMux)
