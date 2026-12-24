---
title: "HTTP 与 RESTful API 设计笔记"
date: 2018-07-13 23:39:00
description: "梳理 RESTful 接口设计中的资源命名、HTTP 方法语义、状态码、幂等性、分页、统一错误结构与版本管理，结合请求响应示例说明如何设计出稳定、易对接、方便排查的后端接口。"
categories:
  - 工程实践
tags:
  - HTTP
  - API
cover: /img/covers/http-restful-api-design.svg
---

和第三方联调时最头疼的情况之一，是对方所有接口无论成功、参数错误还是系统异常，HTTP 状态码一律返回 200，必须解析响应体里的 `code` 才知道结果；更离谱的是某个文档写着“查询”的 GET 接口，实际调用会修改并删除数据。这样的设计会让重试、监控、网关限流和排查都失去依据。URL 命名只是表面，HTTP 已经定义好的语义有没有被用对，才是接口能不能长期稳定对接的关键。

<!-- more -->

## 资源建模与 HTTP 方法语义

REST 的核心是围绕资源建模。集合用复数名词 `/orders`，单个资源用 `/orders/1001`，子资源用 `/orders/1001/items`，筛选、排序、分页放查询参数里，避免 `/getOrderById.do` 或 `/order/delete?id=1` 这类把动作写进路径的设计。HTTP 方法本身表达动作：GET 获取，POST 在集合下创建或触发非幂等操作，PUT 用客户端提供的完整表示替换资源，PATCH 局部修改，DELETE 删除。GET、HEAD、OPTIONS 属于安全方法，不能改变服务端状态，否则浏览器预取、缓存、爬虫或用户刷新都可能造成意外副作用；PUT 和 DELETE 应当幂等，执行一次和执行多次对服务端状态的影响相同。

```http
GET /api/v1/orders?status=PAID&page=1&pageSize=20&sort=-createdAt HTTP/1.1
Host: api.example.com
Accept: application/json

HTTP/1.1 200 OK
Content-Type: application/json; charset=utf-8
ETag: "list-v3"

{
  "data": [
    { "id": 1001, "status": "PAID", "amount": "59.00", "createdAt": "2018-07-13T10:30:00+08:00" }
  ],
  "pagination": { "page": 1, "pageSize": 20, "total": 135, "totalPages": 7 },
  "traceId": "a1b2c3d4e5f6"
}
```

几个容易被忽略的细节：金额用分为单位的整数或者字符串，别用浮点数，避免精度丢失；时间统一用带时区的 ISO 8601 格式，别让客户端猜是本地时间还是 UTC；字段命名在团队内统一成小驼峰或下划线，枚举值在文档里列全；`sort=-createdAt` 这类排序参数要在白名单里校验，绝不能直接拼进 SQL 的 ORDER BY。PATCH 请求要说明使用的是整体替换式合并（如 JSON Merge Patch 语义）还是 JSON Patch 指令集，避免两端对“局部更新”的理解不同。

## 状态码、错误结构与幂等性

状态码应该反映请求处理结果的类别。201 表示创建成功，通常在 `Location` 头里给出新资源地址；204 表示成功但无响应体，常用于 DELETE 和 PUT；400 是请求格式或参数本身有错；401 是未认证，通常附带 `WWW-Authenticate` 头；403 是已认证但无权限；404 是资源不存在；409 适合唯一键冲突或状态不允许的并发修改；412 用于 `If-Match` 等前置条件校验失败；422 常用于参数格式正确但业务校验不通过；429 表示触发限流，可以带 `Retry-After`；500 是服务端未预期异常；502、503、504 分别对应上游异常、暂时不可用和超时。滥用 200 或把所有错误都返回 500，会让调用方和网关无法区分“该重试”和“重试也没用”。

并发修改可以用乐观锁处理：GET 单个资源时返回 `ETag`，PUT、PATCH 请求带上 `If-Match`，服务端在事务里比较版本，版本已变化就返回 412，让客户端重新读取后再改。这样不需要长时间加锁，也能避免后写覆盖先写的问题。`ETag` 最好使用强 ETag，比如版本号或内容哈希，别用秒级时间戳，因为同一秒内的两次修改会得到相同的值。

关于“HTTP 状态码 + 业务码”的取舍，很多团队习惯 HTTP 一律 200，响应体里用 `code` 区分成功和各类业务错误，前端统一拦截处理比较省事。但如果网关监控、重试策略、日志统计都依赖状态码，这种做法就会丢失语义。更稳妥的做法是两者并存：协议层面的错误保持正确的 HTTP 状态码，响应体里再给一个稳定的机器可读错误码和人类可读说明，同时附带追踪 ID。错误响应可以采用 `application/problem+json` 的标准字段结构（`type`、`title`、`status`、`detail`、`instance`），字段校验错误放在扩展成员里。不要在错误里暴露堆栈、SQL 或者内部地址，错误消息也别直接把内部异常文本透传给用户。

```http
HTTP/1.1 409 Conflict
Content-Type: application/problem+json; charset=utf-8

{
  "type": "https://api.example.com/errors/order-already-paid",
  "title": "Order Already Paid",
  "status": 409,
  "detail": "订单 1001 已完成支付，不能重复支付",
  "instance": "/api/v1/orders/1001/payments",
  "code": "ORDER_ALREADY_PAID",
  "traceId": "a1b2c3d4e5f6"
}
```

弱网和重试场景下，幂等性决定了客户端能不能放心重试。超时后客户端不知道服务端是否处理成功，GET、PUT、DELETE 可以放心重试，POST 创建类接口却可能生成两条订单。常见做法是让客户端在请求头带一个唯一的 `Idempotency-Key`，服务端用 Redis 的原子写入加过期时间或者数据库唯一索引记录该键与处理结果，重复请求直接返回首次结果；同一个 key 配不同请求体应当拒绝，第一次请求还在处理中时重复请求可以返回冲突或等待结果。支付这类关键操作更应该由业务唯一流水号兜底。参数校验失败时返回明确到字段的错误，别只回一句“参数错误”。

## 分页方式与版本演进

页码分页简单直观，但深度翻页时数据库要跳过大量记录，结果集也可能因为期间有数据插入而产生重复或遗漏。列表接口在数据量大、翻页深时更推荐游标分页：按稳定排序字段（通常是创建时间加主键）返回不透明的 `nextCursor`，下一页带上它继续查询。无论哪种分页都要限制 `pageSize` 上限，比如最大 100，超出就返回 400；排序字段要保证唯一性，时间相同的数据用主键做第二排序键，否则翻页边界会不稳定。返回 `total` 需要额外一次 COUNT，数据量大时成本不低，文档里要说明是否一定返回。

版本管理常见三种方式：路径里放 `/v1/`、通过 `Accept` 头协商媒体类型版本、或者使用查询参数。路径版本最直观，网关路由、日志落库和问题定位都方便，内部服务和大多数 Web API 选它足够；头协商更符合 REST 的风格，但调试和缓存时更容易出错。无论选哪种，都应该尽量保持向后兼容：新增可选字段通常安全，删除字段、修改字段类型或已有语义则是破坏性变更。字段废弃要提前在文档和响应里标注，观察调用方使用情况后再下线。

接口文档建议用 Swagger 2.0 或 OpenAPI 3.0 这类机器可读规范维护，和代码放在一起，确保请求示例、字段含义、错误码与实现同步。鉴权用 `Authorization` 头传令牌，不要把 token 放进 URL 查询参数，避免留在代理日志和访问日志里；对外接口走 HTTPS；文件上传和普通 JSON 接口分开设计，限制大小和类型。为每个请求分配一个贯穿网关、服务和数据库日志的 `traceId`，把它放在响应头或响应体里返回，排查线上问题时能省下大量沟通成本。设计接口时多问一句“半年后调用方还需要这个字段吗、这个语义还能不能扩展”，比事后靠版本号补救更有效。

## 参考文档

- [RFC 7231 — Hypertext Transfer Protocol (HTTP/1.1): Semantics and Content](https://www.rfc-editor.org/rfc/rfc7231.html)
- [RFC 7232 — Hypertext Transfer Protocol (HTTP/1.1): Conditional Requests](https://www.rfc-editor.org/rfc/rfc7232.html)
- [RFC 7807 — Problem Details for HTTP APIs](https://www.rfc-editor.org/rfc/rfc7807.html)
- [Richardson Maturity Model — Martin Fowler](https://martinfowler.com/articles/richardsonMaturityModel.html)
- [Designing robust and predictable APIs with idempotency — Stripe](https://stripe.com/blog/idempotency)
