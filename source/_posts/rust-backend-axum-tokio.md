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

用惯了 Spring Boot 和 Go，转到 Rust 写 CRUD，卡点通常不在借用检查器本身，而在所有权规则怎么落进异步 handler、共享连接池和错误类型里。用 2023 年稳定的组合搭一个最小可用的用户查询接口：Tokio 1.x 作为运行时，Axum 0.6 做 HTTP 路由，SQLx 0.7 直连 PostgreSQL，不引入 ORM。重点放在请求链路、状态共享、错误处理和几个容易出问题的地方，语法细节不展开。

<!-- more -->

## 运行时与请求链路

Tokio 默认是多线程运行时，内部是一个 work-stealing 调度器，每个连接对应一个轻量 task。Axum 0.6 基于 Hyper 0.14 做 HTTP 解析，把请求交给实现了 `tower::Service` 的 Router；路由匹配后执行 handler，handler 本身是返回 Future 的 `async fn`。这个 Future 不能跨线程阻塞，也不能持有非 `Send` 的引用跨 `.await`，否则编译器会在编译期直接拒绝，这是 Rust 异步模型最反直觉也最安全的地方。

由此引出两条硬规则：handler 中不要做重 CPU 计算或调用同步阻塞库，Redis、文件、CPU 密集任务要丢给 `tokio::task::spawn_blocking`，计算量很大的场景最好用独立线程池；跨 `.await` 持有的锁优先用 `tokio::sync::Mutex`，`std::sync::Mutex` 只能在极短临界区里用，因为它的 guard 跨 `.await` 会直接让 Future 不满足 `Send`。

## 最小可用 API：从配置到路由

先看依赖清单（Cargo.toml 的节选）：

```toml
[dependencies]
axum = "0.6"
tokio = { version = "1", features = ["full"] }
serde = { version = "1", features = ["derive"] }
sqlx = { version = "0.7", features = ["runtime-tokio-rustls", "postgres", "macros"] }
tracing = "0.1"
tracing-subscriber = "0.3"
thiserror = "1"
anyhow = "1"
```

下面是入口和路由。状态用 `Arc` 包住，连接池参数显式配置；提取器的顺序不能随意调换：

```rust
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;

struct AppState {
    pool: PgPool,
}

#[derive(serde::Serialize, sqlx::FromRow)]
struct User {
    id: i64,
    email: String,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt::init();

    let pool = PgPoolOptions::new()
        .max_connections(20)
        .acquire_timeout(Duration::from_secs(3))
        .idle_timeout(Duration::from_secs(300))
        .connect("postgres://app:secret@127.0.0.1:5432/shop")
        .await?;

    let app = Router::new()
        .route("/users/:id", get(get_user))
        .with_state(Arc::new(AppState { pool }));

    let addr = SocketAddr::from(([0, 0, 0, 0], 3000));
    tracing::info!("listening on {addr}");
    axum::Server::bind(&addr)
        .serve(app.into_make_service())
        .await?;
    Ok(())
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

`Path` 解析失败、JSON 请求体反序列化失败会由 Axum 自动转成 4xx 响应；`State` 类型和 handler 签名不匹配在编译期就会报错；缺少 `Extension` 这类提取器才可能在运行时变成 500。新增 POST 接口时注意请求体限制：`DefaultBodyLimit` 默认是 2MB，可以用它调大或调小；`Json` 这类消费 body 的提取器必须是 handler 的最后一个参数。

## 共享状态、连接池与错误处理

`PgPool` 内部已经是 `Arc` 包装的池子，`Clone` 很便宜，但在路由里直接暴露 `PgPool` 会让测试困难、后续加连接池统计也不方便，所以示例额外包了一层 `AppState`。连接池参数建议显式写出来，不依赖默认值：`max_connections` 按数据库容量和压测结果定，`acquire_timeout` 防止请求无限排队，`idle_timeout` 让空闲连接释放。SQLx 0.7 的默认连接数通常是 10，获取连接超时 30 秒，直接上线往往不是业务想要的数值。

SQLx 的宏查询 `query!` 能在编译期连数据库校验 SQL 和类型，但这要求编译环境有 `DATABASE_URL`，或者提前用 `cargo sqlx prepare` 生成 `.sqlx` 离线缓存并设置 `SQLX_OFFLINE=true`，否则 CI 的 Docker 构建会失败。团队里很常见的做法是：核心查询用宏，动态条件的查询退回 `query_as` 加运行时校验。

错误处理用 thiserror 定义一个 `AppError`，把 `sqlx::Error` 映射为 500，同时用 `tracing::error!` 记录原始错误，返回体里只给通用信息，不要把数据库报错细节透给调用方：

```rust
#[derive(thiserror::Error, Debug)]
pub enum AppError {
    #[error("resource not found")]
    NotFound,
    #[error(transparent)]
    Database(#[from] sqlx::Error),
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        match self {
            AppError::NotFound => (StatusCode::NOT_FOUND, "not found").into_response(),
            AppError::Database(err) => {
                tracing::error!(error = %err, "database error");
                (StatusCode::INTERNAL_SERVER_ERROR, "internal error").into_response()
            }
        }
    }
}
```

## panic、Send 约束与构建配置

panic 隔离是最容易忽略的一处。handler 里 `unwrap` 导致的 panic 默认会终止当前连接任务，客户端看到的是连接被重置，拿不到 500。生产上可以加 tower-http 的 `CatchPanicLayer` 统一兜底（注意和 Axum 0.6 匹配的 tower-http 0.4），同时用 `TraceLayer` 记录耗时和请求 ID。`Send` 约束也常出问题：从 `Path` 或 `State` 里拿到的引用如果跨 `.await` 使用，很容易报 future is not Send，直接 clone 成 `String` 最省事。编译体验方面，debug 构建增量还行，release 建议配置 `lto = "thin"`、`codegen-units = 1` 和 `strip = true` 压缩二进制；本地用 `cargo watch -x 'clippy --all-targets'` 能提前发现不少低级错误。

```toml
[profile.release]
lto = "thin"
codegen-units = 1
strip = true
```

功能层面要有预期：Axum 生态里 tower 中间件体系很完整，限流、超时、压缩、跨域都有现成 crate，但事务管理、ORM 映射、依赖注入比 Spring 原始，很多胶水要自己写。适合高并发、低延迟、资源敏感的网关、代理、边车和工具类服务；普通业务 CRUD 用它可以写得很快，但团队要接受更长的上手曲线和更少的人力供给。比较稳妥的路径是先用一个小服务把依赖注入、错误处理、日志追踪三件事定成模板，再决定是否推广。

## 参考文档

- [axum 0.6.20 — Router](https://docs.rs/axum/0.6.20/axum/routing/struct.Router.html)
- [tokio 1.34 — spawn_blocking](https://docs.rs/tokio/1.34.0/tokio/task/fn.spawn_blocking.html)
- [sqlx 0.7.3 — PgPoolOptions](https://docs.rs/sqlx/0.7.3/sqlx/postgres/type.PgPoolOptions.html)
- [Tokio Tutorial](https://tokio.rs/tokio/tutorial)
- [SQLx integration in Axum](https://mo8it.com/blog/sqlx-integration-in-axum/)
