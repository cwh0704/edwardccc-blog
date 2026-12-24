---
title: "Rust 后端入门：Axum + Tokio"
date: 2023-11-24 21:39:00
description: "用 Tokio 和 Axum 从零搭一个带 SQLx 连接池的 JSON API，梳理路由提取器、共享状态、统一错误处理，以及阻塞调用和编译期检查 SQL 的常见误区。"
categories:
  - 后端开发
tags:
  - Rust
  - Axum
cover: /img/covers/rust-backend-axum-tokio.svg
---

用惯了 Spring Boot 和 Go，转到 Rust 写后端接口，主要阻力往往不在借用检查器语法本身，而在所有权和并发约束怎么落进异步 handler、共享连接池、中间件栈和事务边界里。

选取 2023 年秋稳定可用的组件搭一套最小可运行的业务服务：Tokio 1.34 做异步运行时，Axum 0.6 与 Hyper 0.14 处理 HTTP 路由，tower-http 0.4 拼装中间件，SQLx 0.7 直连 PostgreSQL，不引入重型 ORM。重点拆解请求链路、中间件层序、显式事务、优雅停机和编译器最常报错的 `Send` 约束。

<!-- more -->

## 运行时与请求链路

Tokio 默认启用多线程 work-stealing 调度器，每个入站连接由运行时驱动成轻量 task，在固定数量的工作线程之间协同切换。Axum 0.6 底层基于 Hyper 0.14 完成 HTTP 解析，再把请求交给实现了 `tower::Service` 的 `Router`。

路由匹配成功后，框架调用返回 `Future` 的异步 handler。由于任务可能在任意 `.await` 挂起点被窃取到另一个工作线程恢复执行，这个 `Future` 必须实现 `Send`，且不能在工作线程里长时间阻塞。

Tokio 内部靠协同预算机制防止单个活跃流长期霸占线程：每次调度轮询都会分配固定次数的异步资源消费配额，耗尽后强制返回 `Pending` 让出执行权。然而这套协同保护只对挂在 `.await` 上的异步原语生效，一旦代码直接执行同步阻塞系统调用，线程根本走不到挂起点，预算机制也就完全失效。

### 异步边界上的两条硬约束

异步运行时没有抢占式调度，一旦某个 handler 在线程里执行同步文件 IO、阻塞式数据库驱动或重 CPU 计算，当前工作线程就会卡死，同线程队列里的其他连接一起拖慢。这类任务要显式交给 `tokio::task::spawn_blocking`，CPU 密集型计算量更大时则单独配 rayon 线程池隔离。

锁的选型同样受 `Send` 约束支配。`std::sync::Mutex` 的锁守卫 `MutexGuard` 没有实现 `Send`，跨 `.await` 持有会直接触发编译失败。临界区极短且不含异步调用时用标准库锁开销最低；必须跨 IO 持锁才改用 `tokio::sync::Mutex`。

| 场景 | 推荐手段 | 核心原因 | 常见误用 |
| --- | --- | --- | --- |
| 同步磁盘 IO 或阻塞 SDK | `tokio::task::spawn_blocking` | 移交独立阻塞线程池，不占用 worker | 在 `async fn` 内直接调 `std::fs` |
| 内存计数与短临界区缓存 | `std::sync::Mutex` / `RwLock` | 无异步调度开销，锁完立即释放 | 把 `MutexGuard` 留到 `.await` 之后 |
| 跨 `.await` 的串行资源访问 | `tokio::sync::Mutex` | 守卫满足 `Send`，等待时主动让出线程 | 全项目无脑替换标准库锁导致额外开销 |
| 重度加密或图片转码 | 独立 rayon 线程池 + oneshot | 与 Tokio 阻塞池解耦，避免饿死文件 IO | 塞满默认 512 线程上限后拖慢其他任务 |

## 项目依赖与最小路由服务

用 Axum 0.6 搭服务时，版本号要对齐同一个 Tower 与 Hyper 0.14 体系。`tower-http` 0.4 和 Axum 0.6 共享 `http 0.2` 类型定义，混入不兼容的大版本会导致 trait 不匹配的冗长报错。

```toml
[dependencies]
axum = "0.6"
tokio = { version = "1.34", features = ["full"] }
tower = "0.4"
tower-http = { version = "0.4", features = ["trace", "timeout", "catch-panic"] }
serde = { version = "1", features = ["derive"] }
sqlx = { version = "0.7", features = ["runtime-tokio-rustls", "postgres", "macros"] }
tracing = "0.1"
tracing-subscriber = { version = "0.3", features = ["env-filter"] }
thiserror = "1"
anyhow = "1"
```

### 提取器顺序与共享状态

`PgPool` 内部已经包了一层 `Arc`，直接克隆句柄成本极低。单独包一个 `AppState` 结构体再放进 `Arc`，主要是为后续挂配置、Redis 客户端和指标采集留出统一入口，也方便单元测试构造依赖。

```rust
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::{
    extract::{DefaultBodyLimit, Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;
use tower::ServiceBuilder;
use tower_http::{
    catch_panic::CatchPanicLayer,
    timeout::TimeoutLayer,
    trace::TraceLayer,
};

struct AppState {
    pool: PgPool,
}

#[derive(serde::Serialize, sqlx::FromRow)]
struct User {
    id: i64,
    email: String,
}

async fn get_user(
    State(state): State<Arc<AppState>>,
    Path(id): Path<i64>,
) -> Result<Json<User>, AppError> {
    let user = sqlx::query_as::<_, User>("SELECT id, email FROM users WHERE id = $1")
        .bind(id)
        .fetch_optional(&state.pool)
        .await?
        .ok_or(AppError::NotFound)?;
    Ok(Json(user))
}
```

Axum 提取器按参数顺序依次运行。`Path` 解析失败或 `Json` 反序列化失败会自动生成 4xx 响应；`State` 类型和路由注册类型不匹配会在编译期直接拦截，只有在缺少 `Extension` 这类动态类型时才会退化成运行期 500。

消费请求体的提取器（如 `Json`、`Bytes`、`String`）实现了 `FromRequest`，只能放在 handler 参数列表的最后一个位置。只读请求头和路径的提取器（如 `State`、`Path`、`Query`）实现了 `FromRequestParts`，可以任意组合在前面。

## 中间件洋葱模型与优雅停机

把服务推到生产环境前，裸跑的 `Router` 还缺四道防线：请求日志追踪、panic 隔离、服务端超时保护以及请求体体积封顶。借助 `tower::ServiceBuilder` 可以按自上而下的自然阅读顺序组合它们。

### Tower 洋葱模型层序

在 `Router` 上连续链式调用 `.layer(A).layer(B)` 时，后加的 `B` 包在最外层，阅读起来容易反直觉。改用 `ServiceBuilder::new().layer(A).layer(B)` 后，最先写的层就在最外侧，请求自顶向下穿过各层到达 handler，响应再沿反方向逐层折返。

```text
Incoming HTTP Request
        |
        v
+---------------------------------------------------+
| TraceLayer         (记录请求开始与最终状态码/耗时)   |
|  +---------------------------------------------+  |
|  | CatchPanicLayer (拦截 handler panic 转 500)  |  |
|  |  +---------------------------------------+  |  |
|  |  | TimeoutLayer (超时取消 Future 返回 408)|  |  |
|  |  |  +---------------------------------+  |  |  |
|  |  |  | DefaultBodyLimit (限制 1MB body)|  |  |  |
|  |  |  |  +---------------------------+  |  |  |  |
|  |  |  |  |   Axum Router & Handler   |  |  |  |  |
|  |  |  |  +---------------------------+  |  |  |  |
|  |  |  +---------------------------------+  |  |  |
|  |  +---------------------------------------+  |  |
|  +---------------------------------------------+  |
+---------------------------------------------------+
        |
        v
Outgoing HTTP Response
```

这个顺序不能随意颠倒。`TraceLayer` 放最外层，超时产生的 408 和 panic 转换的 500 才能被完整记入访问日志；`CatchPanicLayer` 放在 `TimeoutLayer` 外侧，即便超时层内侧某个组件触发了 panic，也能返回规范的 500 响应，避免连接直接被重置。

细节上还要区分两个同名的 `TimeoutLayer`。`tower::timeout::TimeoutLayer` 超时后返回 `BoxError`，挂到 Axum 路由上必须额外配 `HandleErrorLayer` 转换错误类型；`tower_http::timeout::TimeoutLayer` 直接产出 `408 Request Timeout` 响应，错误类型保持 `Infallible`，和 Axum 0.6 配合省去不少样板代码。

### 全局中间件与局部路由鉴权边界

Axum 0.6 的 `Router` 提供 `.layer()` 和 `.route_layer()` 两个挂载方法，适用范围有明确差异。`.layer()` 包裹整个路由器，连未命中任何路径的 404 请求也会先穿过中间件；`.route_layer()` 则只作用于已经注册并匹配成功的路由。

按职责划分时，日志追踪、异常兜底和请求超时适合放在最外层全局 `.layer()`，保证 404 与 405 也能进入监控统计。身份鉴权和接口级限流则应拆分到独立的子 `Router` 上，用 `.route_layer()` 局部生效后再和 `/healthz` 这类免鉴权探活路由通过 `.merge()` 合并，避免健康检查被鉴权中间件误伤。

### 完整启动入口与优雅停机

容器滚动发布或 systemd 重启进程时会发送 `SIGTERM`，本地调试按 `Ctrl+C` 发送 `SIGINT`。如果不监听停机信号，进程立即退出，在途的数据库写入和 HTTP 响应就会被拦腰切断。

```rust
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter("info,tower_http=debug")
        .init();

    let pool = PgPoolOptions::new()
        .max_connections(20)
        .acquire_timeout(Duration::from_secs(3))
        .idle_timeout(Duration::from_secs(300))
        .connect("postgres://app:secret@127.0.0.1:5432/shop")
        .await?;

    let state = Arc::new(AppState { pool: pool.clone() });

    let middleware = ServiceBuilder::new()
        .layer(TraceLayer::new_for_http())
        .layer(CatchPanicLayer::new())
        .layer(TimeoutLayer::new(Duration::from_secs(10)))
        .layer(DefaultBodyLimit::max(1024 * 1024));

    let app = Router::new()
        .route("/users/:id", get(get_user))
        .route("/orders", post(create_order))
        .layer(middleware)
        .with_state(state);

    let addr = SocketAddr::from(([0, 0, 0, 0], 3000));
    tracing::info!("listening on {addr}");

    axum::Server::bind(&addr)
        .serve(app.into_make_service())
        .with_graceful_shutdown(shutdown_signal())
        .await?;

    pool.close().await;
    tracing::info!("server stopped cleanly");
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c()
            .await
            .expect("install Ctrl+C handler");
    };

    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("install SIGTERM handler")
            .recv()
            .await;
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("shutdown signal received, draining in-flight requests");
}
```

`with_graceful_shutdown` 收到信号后立即停止 accept 新连接，等待已建立连接上正在执行的请求跑完再返回。服务器退出后显式调用 `pool.close().await`，可以把连接池里剩余的数据库连接有序关闭，减少数据库侧的连接异常断开日志。

## SQLx 连接池、显式事务与错误处理

SQLx 0.7 的默认连接池上限是 10、获取超时 30 秒，放在高并发接口里往往不符合预期。连接数要结合数据库实例的 `max_connections` 与应用副本数分配，把 `acquire_timeout` 压到 2 到 3 秒，宁可快速失败也不让协程无限排队。

如果 PostgreSQL 前端部署了 PgBouncer 且运行在事务池模式（transaction pooling），还要格外留意 SQLx 的预处理语句缓存。SQLx 默认会在每条连接上缓存已编译的 prepared statement，而在事务池模式下，同一条应用连接在两次查询间可能被路由到不同的后端物理连接。

一旦后端物理连接切换，复用的语句名就会触发 `prepared statement already exists` 报错。遇到这类架构时，需通过 `PgConnectOptions::statement_cache_capacity(0)` 显式关闭语句缓存，或在特定查询上标注 `.persistent(false)`。

SQLx 的编译期宏 `query!` 能在编译阶段直连数据库校验字段名和类型，但代价是构建机必须能访问 `DATABASE_URL`。CI 镜像通常隔离了数据库网络，工程里需要提前执行 `cargo sqlx prepare` 生成 `.sqlx` 离线元数据文件提交进仓库，并在构建时注入 `SQLX_OFFLINE=true`。对于条件分支多的动态查询，退回 `query_as` 配合 `QueryBuilder` 往往更清爽。

### 显式事务与提前返回自动回滚

写订单同时扣减库存是典型的多步写操作。SQLx 的 `Transaction` 利用 Rust 的 RAII 机制管理回滚：只要代码在调用 `tx.commit().await` 之前因 `?` 提前返回，变量离开作用域触发 `Drop` 时会自动在连接上安排回滚，不需要手写繁琐的 `try/catch` 回滚分支。

```rust
#[derive(serde::Deserialize)]
struct CreateOrderReq {
    user_id: i64,
    product_id: i64,
    qty: i32,
}

#[derive(serde::Serialize)]
struct CreateOrderResp {
    order_id: i64,
}

async fn create_order(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreateOrderReq>,
) -> Result<(StatusCode, Json<CreateOrderResp>), AppError> {
    if req.qty <= 0 {
        return Err(AppError::BadRequest("qty must be positive"));
    }

    let mut tx = state.pool.begin().await?;

    let deducted = sqlx::query(
        "UPDATE products SET stock = stock - $1 WHERE id = $2 AND stock >= $1",
    )
    .bind(req.qty)
    .bind(req.product_id)
    .execute(&mut *tx)
    .await?;

    if deducted.rows_affected() == 0 {
        // 提前返回时 tx 自动 drop 并触发回滚
        return Err(AppError::InsufficientStock);
    }

    let order_id: i64 = sqlx::query_scalar(
        "INSERT INTO orders (user_id, product_id, qty) VALUES ($1, $2, $3) RETURNING id",
    )
    .bind(req.user_id)
    .bind(req.product_id)
    .bind(req.qty)
    .fetch_one(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(CreateOrderResp { order_id })))
}
```

SQLx 0.7 中向查询传入事务执行器需要写 `&mut *tx`，因为 `Transaction` 通过 `DerefMut` 暴露底层 `PgConnection`。如果某条分支希望立即同步确认回滚结果，也可以显式调用 `tx.rollback().await?`，避免连接归还池后异步回滚带来的短暂占用。

### 统一错误映射与日志边界

业务错误和底层数据库错误应当在同一处收口成 HTTP 响应。用 `thiserror` 定义 `AppError` 并实现 `IntoResponse`，5xx 异常只把通用提示返回给调用方，原始错误信息通过 `tracing::error!` 留在服务端日志里，防止 SQL 结构和约束名外泄。

```rust
#[derive(thiserror::Error, Debug)]
pub enum AppError {
    #[error("bad request: {0}")]
    BadRequest(&'static str),
    #[error("resource not found")]
    NotFound,
    #[error("insufficient stock")]
    InsufficientStock,
    #[error(transparent)]
    Database(#[from] sqlx::Error),
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        match self {
            AppError::BadRequest(msg) => (StatusCode::BAD_REQUEST, msg).into_response(),
            AppError::NotFound => (StatusCode::NOT_FOUND, "not found").into_response(),
            AppError::InsufficientStock => {
                (StatusCode::CONFLICT, "insufficient stock").into_response()
            }
            AppError::Database(err) => {
                tracing::error!(error = %err, "database error");
                (StatusCode::INTERNAL_SERVER_ERROR, "internal error").into_response()
            }
        }
    }
}
```

## 排查 Send 报错与发布构建配置

刚接触 Axum 时，最让人卡壳的编译器输出莫过于 `future cannot be sent between threads safely`。典型诱因是在 handler 里拿了 `std::sync::MutexGuard`，又顺手把变量留到了 `.await` 之后。

### MutexGuard 跨 await 报错与修复对照

假设状态里有一张内存计数表，handler 在锁内修改计数后直接异步写数据库，本地执行 `cargo check` 会看到类似输出（本地 Rust 1.74 实测示例）：

```text
error: future cannot be sent between threads safely
   --> src/main.rs:94:5
    |
94  |     let app = Router::new().route("/ping", get(bad_handler));
    |                                            ^^^ future returned by `bad_handler` is not `Send`
    |
    = help: within `impl Future<Output = StatusCode>`, the trait `Send` is not implemented for `MutexGuard<'_, u64>`
note: future is not `Send` as this value is used across an await
   --> src/main.rs:103:5
    |
101 |     let mut guard = state.counter.lock().unwrap();
    |         --------- has type `MutexGuard<'_, u64>` which is not `Send`
102 |     *guard += 1;
103 |     tokio::time::sleep(Duration::from_millis(10)).await;
    |     ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^ await occurs here, with `guard` maybe used later
104 |     StatusCode::OK
105 | }
    | - `guard` is later dropped here
```

定位这类报错只看 `note: future is not Send as this value is used across an await` 这一段就够了。修复方式不用把锁换成异步锁，只需要用花括号把锁守卫的生命周期收紧到 `.await` 之前，让编译器在挂起点前确定守卫已经释放。

```rust
async fn fixed_handler(State(state): State<Arc<CounterState>>) -> StatusCode {
    let current = {
        let mut guard = state.counter.lock().expect("counter mutex poisoned");
        *guard += 1;
        *guard
    }; // guard 在此处离开作用域并释放锁

    tracing::debug!(count = current, "counter incremented");
    tokio::time::sleep(Duration::from_millis(10)).await;
    StatusCode::OK
}
```

另一个高频编译报错出现在 `tokio::spawn` 启动后台任务时，编译器要求传入的 Future 满足 `'static` 生命周期。遇到借用报错时，在 `spawn` 之前把 `&str` 或结构体句柄转成拥有所有权的 `String` 和 `Arc::clone`，比硬拗生命周期标注省心得多。

### Release 构建优化与选型边界

开发期增量构建速度尚可，本地配 `cargo watch -x 'clippy --all-targets'` 能在保存文件后第一时间拦住无用克隆和潜在 panic。发布构建建议在 `Cargo.toml` 显式打开薄链接时优化与符号剥离，容器镜像体积和运行期分支预测都会受益。

```toml
[profile.release]
lto = "thin"
codegen-units = 1
strip = true
```

从工程投入看，Axum 加 Tower 体系提供了完备的限流、超时、压缩和跨域能力，内存占用低且尾延迟稳定，但事务传播、对象映射、配置热更新等便利设施比 Spring Boot 原始，不少胶水代码要自己定规矩。把它放在高并发、低延迟、资源敏感的网关、代理或边车服务上回报最明显；普通业务 CRUD 先挑一个边界清晰的小服务，把状态注入、错误处理、日志追踪和优雅停机固定成脚手架模板，再决定是否向更大范围推广。

## 参考文档

- [axum 0.6.20 — Router](https://docs.rs/axum/0.6.20/axum/routing/struct.Router.html)
- [tokio 1.34 — spawn_blocking](https://docs.rs/tokio/1.34.0/tokio/task/fn.spawn_blocking.html)
- [sqlx 0.7.3 — PgPoolOptions](https://docs.rs/sqlx/0.7.3/sqlx/postgres/type.PgPoolOptions.html)
- [Tokio Tutorial](https://tokio.rs/tokio/tutorial)
- [SQLx integration in Axum](https://mo8it.com/blog/sqlx-integration-in-axum/)
