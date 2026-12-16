---
title: "Nginx/OpenResty：用 Lua 做灰度路由"
date: 2020-09-20 20:13:00
description: "讲清 OpenResty 用共享字典维护灰度规则、按用户与比例稳定分流、用 ngx.location.capture 与 balancer 转发到不同后端的做法及常见坑。"
categories:
  - 架构与分布式
tags:
  - OpenResty
  - 灰度发布
cover: /img/covers/openresty-lua-gray-release.svg
---

灰度发布最常见的翻车方式，是在入口按请求生成随机数分流：0 到 99 里小于 5 就走新版本。比例本身没错，问题在于同一个用户的连续请求会随机落到不同版本，登录态、购物车、缓存键在两个版本之间来回切换，客诉往往比新版本的 bug 还多。稳定的灰度要求同一用户始终命中同一版本，同时比例可以随时调整、随时回滚；把这层逻辑放在接入层，用稳定哈希加共享字典来做，比每次改业务网关配置再发版省事得多。

<!-- more -->

## 为什么把分流放在接入层

灰度规则的维度通常是白名单用户、按比例放量、特定 Header 或设备号，要求是快速调整、随时回滚。如果在业务网关里用配置文件管理，每次改比例都要发版；如果靠改 Nginx upstream 再 reload，虽然也是秒级生效，但 reload 会重启 worker 和 Lua VM，长连接在切换窗口里会抖动，多台机器逐台 reload 期间配置也不一致。OpenResty 提供 Lua 脚本和 `lua_shared_dict` 共享字典，可以在请求处理阶段动态读取规则，不 reload 就能调整比例，同时保留 Nginx 的长连接和流式转发能力。

接入层的职责要限定得很窄：只判断“这个请求去 v1 还是 v2”，把结果写进请求头和日志，然后转发到对应上游。具体的业务逻辑、鉴权、参数校验仍然留在后端服务。接入层做流程编排越多，排查越困难，Lua 代码本身也难写单元测试。另外要知道一个容易误解的点：`lua_shared_dict` 的内容在 nginx 收到 HUP、执行 reload 之后是保留的，只有进程真正退出才会清空；如果新版本想靠 reload 清掉旧规则，反而要自己加版本校验或显式覆盖。

## 共享字典与规则热更新

`lua_shared_dict` 在同一个 Nginx 实例的所有 worker 之间共享，适合存一份很小的灰度配置。配置源可以是一个内部配置服务或者 Redis，各实例的 0 号 worker 起一个定时器，每 10 秒拉一次，成功后整体覆盖共享字典里的 JSON；拉取失败就保留上一次成功的值，宁可短暂沿用旧规则，也不要因为配置中心抖动把所有流量打回默认分支。规则里带一个递增的版本号，日志里记下版本，回滚和核对都方便。下面是 nginx.conf 的关键配置：

```nginx
http {
    lua_package_path "/etc/nginx/lua/?.lua;;";
    lua_shared_dict gray_rules 10m;
    resolver 10.0.0.2 valid=30s ipv6=off;   # 解析配置中心域名
    upstream order_v1 { server 10.0.0.11:8080; keepalive 64; }
    upstream order_v2 { server 10.0.0.21:8080; keepalive 64; }

    server {
        listen 80;
        server_name api.example.com;
        location /api/order/ {
            set $gray_version '';
            content_by_lua_file /etc/nginx/lua/gray_route.lua;
        }
        location /__gray_v1/ {
            internal;
            rewrite ^/__gray_v1/(.*)$ /$1 break;
            proxy_pass http://order_v1;
            proxy_http_version 1.1;
            proxy_set_header Connection "";
            proxy_set_header Accept-Encoding "";   # 避免子请求拿到 gzip 压缩体
        }
        location /__gray_v2/ {
            internal;
            rewrite ^/__gray_v2/(.*)$ /$1 break;
            proxy_pass http://order_v2;
            proxy_http_version 1.1;
            proxy_set_header Connection "";
            proxy_set_header Accept-Encoding "";
        }
    }
}
```

定时刷新放在 `http` 块的 `init_worker_by_lua_block` 里，只在 0 号 worker 上启动定时器：

```nginx
init_worker_by_lua_block {
    if ngx.worker.id() ~= 0 then return end   -- 只让 0 号 worker 拉配置

    local cjson = require "cjson.safe"
    local http = require "resty.http"          -- 需要另外安装 lua-resty-http
    local dict = ngx.shared.gray_rules

    local function refresh(premature)
        if premature then return end
        local httpc = http.new()
        httpc:set_timeout(1000)
        local res = httpc:request_uri("http://config.example.com/api/gray/order")
        if res and res.status == 200 then
            local cfg, err = cjson.decode(res.body)
            if cfg then
                dict:set("order", res.body)    -- 成功才覆盖；失败沿用旧值
            end
        end
        ngx.timer.at(10, refresh)
    end
    ngx.timer.at(0, refresh)
}
```

`ngx.location.capture` 发子请求转到两个内部 location。它的好处是内部 location 仍然是标准 Nginx 代理配置，超时、Header、连接池都能复用；规则脚本只负责选目标并回写响应。子请求默认会继承当前请求的全部请求头，所以前面 `ngx.req.set_header` 设置的 `X-Gray-Version` 会自动带给上游。需要注意 `ngx.location.capture` 默认方法就是 `GET`，而且子请求响应的整个响应体都会先读进内存，这两点在代码里都要处理：

```lua
-- /etc/nginx/lua/gray_route.lua
local cjson = require "cjson.safe"
local dict = ngx.shared.gray_rules

local raw = dict:get("order")
local cfg = raw and cjson.decode(raw) or {}
local percent = tonumber(cfg.percent) or 0
if percent < 0 then percent = 0 elseif percent > 100 then percent = 100 end
local whitelist = cfg.whitelist or {}

-- 优先用户标识，其次 cookie，最后才用 IP 兜底
local uid = ngx.var.http_x_user_id or ngx.var.cookie_uid or ngx.var.remote_addr
local use_v2 = whitelist[uid] == true or (ngx.crc32_short(uid) % 100) < percent
local prefix = use_v2 and "/__gray_v2" or "/__gray_v1"

ngx.var.gray_version = use_v2 and "v2" or "v1"
ngx.req.set_header("X-Gray-Version", ngx.var.gray_version)

ngx.req.read_body()                                  -- 子请求前先读取请求体
local method = ngx.req.get_method()
local opts = {
    -- capture 默认 GET，且 method 选项要传 ngx.HTTP_* 常量
    method = ngx["HTTP_" .. method] or ngx.HTTP_GET,
    args = ngx.var.args,
    ctx = ngx.ctx,
}
if method ~= "GET" and method ~= "HEAD" then
    opts.always_forward_body = true                  -- 把父请求体一并转给子请求
end

local res = ngx.location.capture(prefix .. ngx.var.uri, opts)
ngx.status = res.status
for k, v in pairs(res.header) do
    if k ~= "transfer-encoding" and k ~= "connection" and k ~= "content-length" then
        ngx.header[k] = v
    end
end
if res.truncated then
    ngx.log(ngx.ERR, "subrequest truncated: ", ngx.var.uri)
end
ngx.print(res.body)
```

`ngx.crc32_short` 对同一个用户标识计算出的结果固定，所有 Nginx 实例执行同样算法，因此同一用户无论被负载均衡到哪台机器都会进同一个版本。比例从 5% 调到 20% 时，之前在 5% 里的用户仍然留在 v2，不会来回跳变。白名单放在比例判断之前，内测账号可以直接指定。下游服务拿到 `X-Gray-Version` 后，会话、缓存键、日志最好都带上这个维度，避免两个版本共用同一份缓存数据出事。

## 转发方式的选择与性能

`ngx.location.capture` 实现简单，但边界也很明确：响应全部读进内存后再 `ngx.print` 出去，大文件下载或 SSE 这类流式响应会把 worker 内存撑高，还多一次内存拷贝；子请求还会继承原请求的请求头，比如 `Accept-Encoding: gzip` 会让代理返回压缩体，Lua 侧处理起来容易出问题。生产环境里，如果只是单纯把请求代理到不同上游，更推荐用内部重定向或 balancer 阶段选后端：

```nginx
upstream order_backend {
    server 0.0.0.1:80;        # 占位，真实节点由 Lua 决定
    balancer_by_lua_block {
        local balancer = require "ngx.balancer"
        local host = ngx.var.gray_version == "v2" and "10.0.0.21" or "10.0.0.11"
        local ok, err = balancer.set_current_peer(host, 8080)
        if not ok then
            ngx.log(ngx.ERR, "set peer failed: ", err)
        end
    }
    keepalive 64;
}

location /api/order/ {
    set $gray_version '';
    access_by_lua_file /etc/nginx/lua/gray_pick.lua;   -- 只做规则判断，不转发
    proxy_pass http://order_backend;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
}
```

配合 `access_by_lua_file` 只做规则判断并设置 `$gray_version`，`proxy_pass` 仍然保持流式转发和 keepalive。`ngx.exec("@named_location")` 也是一种选择，能保留原方法、请求体和流式响应，但不能在返回后改写响应。三种方式没有绝对优劣：需要在 Lua 里合并响应、加字段，用 capture；纯转发要求高性能和流式，用 exec 或 balancer。用 balancer 时记得 upstream 里至少要留一个占位 server，代理 location 也要显式配置 HTTP/1.1 和清空 `Connection`，否则 `keepalive` 不会生效。

## 踩坑清单

- **生产环境必须开启 `lua_code_cache on`**。关闭后每次请求都重新加载脚本，性能差一个数量级；调试时才临时关。
- **接入阶段不要做阻塞操作**。共享字典读取是内存操作没问题，但千万别在 `access_by_lua` 里同步连数据库，也不要无超时地调外部接口。用 cosocket 访问 Redis 时设置连接、发送、读取超时，并加本地短缓存或降级规则。
- **共享字典不是跨机存储**。每台 Nginx 各自维护一份，配置拉取有秒级延迟，发布切比例时接受短暂不一致。前面提到 HUP reload 不会清空共享字典，但 nginx 进程重启后是空的，所以读取规则时要有安全默认值（比如配置缺失时 percent 为 0，全部走 v1），而不是默认流量进新版本。
- **不要信任客户端自带的灰度 Header**。入口必须覆盖或清除 `X-Gray-Version`，否则任何人加一个请求头就能进新版本。测试用的强制 Header 最好只对白名单来源开放。
- **兜底与回滚**。规则 JSON 解析失败、配置中心不可用、用户标识缺失都要有明确兜底；比例字段做范围校验，超过 100 按 100 处理。监控上分别统计 v1 和 v2 的请求量、错误率和耗时，灰度出问题时能立刻看到差异，然后把 `percent` 调到 0，不用改任何代码或重启。
- **规则复杂度控制**。复杂条件表达式、A/B 实验分组、个性化规则不适合全塞进 Nginx；接入层只做稳定的、可枚举的分流维度，复杂策略交回业务网关或专门的实验平台。

## 参考文档

- [OpenResty — Lua Nginx Module](https://openresty.org/en/lua-nginx-module.html)
- [NGINX — ngx_http_proxy_module (proxy_pass)](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_pass)
- [NGINX — ngx_http_upstream_module (keepalive)](https://nginx.org/en/docs/http/ngx_http_upstream_module.html#keepalive)
- [NGINX — ngx_http_core_module (internal)](https://nginx.org/en/docs/http/ngx_http_core_module.html#internal)
- [OpenResty 灰度之路探索](https://jusene.github.io/2019/09/03/openresty-3/)
