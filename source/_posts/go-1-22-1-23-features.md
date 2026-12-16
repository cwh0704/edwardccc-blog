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

今年升级一个 HTTP 服务的 Go 版本时，我先删掉了路由库里一半的正则注册代码：Go 1.22 的 `net/http` 终于原生支持方法和路径参数了。再到 8 月 Go 1.23 发布，`range` 可以直接遍历自定义迭代器，`time.Timer` 的通道语义也做了调整。这两个版本改动看起来不大，但有几处会影响老代码的行为，值得系统梳理一遍。

<!-- more -->

## 标准库路由：方法和路径参数

在 Go 1.22 之前，标准库 `ServeMux` 只能按路径前缀匹配，RESTful 接口里的 `GET /articles/42` 要么用第三方路由库，要么自己在 handler 里切字符串。1.22 的 pattern 支持 `[METHOD ][HOST]/[PATH]` 语法，路径里可以用 `{name}` 匹配单个段、`{name...}` 匹配剩余多段，`{$}` 表示路径结束锚点。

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

路由冲突会在注册时直接 panic，而不是运行到某个请求才暴露。例如同时注册 `GET /articles/{id}` 和 `GET /articles/{slug}` 会因为无法区分优先级而 panic；而 `GET /articles/{id}` 和 `GET /articles/latest` 可以共存，后者更具体，优先匹配。方法不匹配时标准库会返回 405 并带上 `Allow` 头，不再需要自己判断。

升级时要注意两个细节：一是以前用 `mux.Handle("/", ...)` 兜底所有路径的写法，在新语法下 `GET /` 仍然匹配所有 GET 路径，但 `GET /{$}` 只匹配根路径，改造时要分清；二是标准路由只解决匹配，中间件、请求体校验、错误统一响应仍然要自己包一层。

## 循环变量与 range over int

Go 1.22 修复了一个存在多年的经典陷阱：`for` 循环里的迭代变量在每次迭代时都是新变量。在 1.21 及之前，下面的代码经常出问题，所有 goroutine 可能都读到最后一个 id：

```go
for _, id := range ids {
    go func() {
        process(id) // 1.21 需要写成 func(id string) { ... }(id)
    }()
}
```

从 1.22 开始，这段代码的闭包各自捕获当次迭代的变量。但有个容易忽略的前提：这个语言特性由 `go.mod` 里的 `go` 版本决定。如果模块还写着 `go 1.20`，即使用 1.22 的工具链编译，循环变量仍然沿用旧语义。升级工具链和升级 `go.mod` 版本号最好分两步做，一次性改掉可能让依赖旧行为的代码暴露问题。另外，`go vet` 和 `staticcheck` 在新版本里也会给出相关提示。

同一版本加入的 `range over int` 简化了计数循环，`for i := range 10` 等价于 `for i := 0; i < 10; i++`，n 为负数时执行 0 次。做批量拉取时我常用它配合分页，省掉一个临时变量。

## Go 1.23 迭代器：range over func

Go 1.23 把迭代器变成了语言级能力：只要类型是 `func(yield func(T) bool)` 这样的函数，就能直接被 `range` 遍历。标准库新增了 `iter` 包，定义了 `iter.Seq[T]` 和 `iter.Seq2[K, V]`，`slices`、`maps` 也提供了 `All`、`Values`、`Collect` 等工具函数。

```go
// 逐行读取，调用方 break 时 yield 返回 false，迭代器应尽快退出
func Lines(r io.Reader) iter.Seq[string] {
    return func(yield func(string) bool) {
        sc := bufio.NewScanner(r)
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
```

写迭代器时最重要的是遵守 `yield` 的返回值：调用方 `break`、`return` 或 panic 时，后续迭代应当停止，否则会多做无用功甚至泄漏资源。如果迭代器内部打开了文件或锁，`defer` 要写在迭代器函数体内，这样调用方 break 触发函数返回时能正常释放。迭代器本身不保证并发安全，也不要在遍历过程中修改底层集合。需要在不支持 range 的上下文里手动推进时，可以用 `iter.Pull` 拿到 next 和 stop，但必须记得 defer stop。

## Timer 语义变化与性能相关改动

Go 1.23 把 `time.Timer` 和 `time.Ticker` 的通道改成了无缓冲，并且 `Stop` 和 `Reset` 保证不会读到发送中的旧值。以前常见的做法是 `Reset` 前后手动 drain 一次通道，避免残留的过期 tick；新语义下不再需要这段别扭的代码，`Reset` 可以直接调用。同时，不再被引用的 timer 可以被垃圾回收，即使没有 Stop，长循环里 `time.After` 的泄漏问题也比以前轻，但显式 Stop 仍是好习惯。

升级时要检查依赖“通道有缓冲、发送非阻塞”假设的代码，尤其是把 `ticker.C` 放进 `select` 并期望默认立刻走其他分支的场景。另外 1.23 默认开启了 `go telemetry` 的本地计数收集（opt-out 而非联网上传），以及 `unique` 包用于字符串等值比较的内存复用。整体上我建议把 `go.mod` 版本升到 1.22 或 1.23 后先跑完整的测试和基准，重点回归循环变量闭包、定时任务和路由注册三处，再观察一轮线上指标。
