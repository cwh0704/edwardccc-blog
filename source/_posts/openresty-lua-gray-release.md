---
title: "Nginx/OpenResty：用 Lua 做灰度路由"
date: 2020-09-20 20:13:00
description: "讲清 OpenResty 中用共享字典维护灰度规则、按用户与比例分流、用 ngx.location.capture 与 balancer 阶段转发到不同后端的做法，并讨论配置同步、性能与常见坑。"
categories:
  - 架构与分布式
tags:
  - OpenResty
  - 灰度发布
cover: /img/covers/openresty-lua-gray-release.svg
---

第一次做灰度发布时，我们在入口按请求随机数分流：生成一个 0 到 99 的随机数，小于 5 就走新版本。上线后发现同一个用户刷新两次页面，一次新一次旧，购物车和登录态在两个版本之间来回切换，客诉比 bug 本身还多。问题不在于 5% 的比例，而在于“同一个用户的请求要稳定落到同一个版本”。把分流逻辑前置到 Nginx 层，改用用户标识做稳定哈希，再用共享字典热更新比例，体验才稳定下来。

<!-- more -->

## 为什么把分流放在接入层

灰度规则的维度通常是白名单用户、按比例放量、特定 Header 或设备号，要求是快速调整、随时回滚。如果在业务网关里用配置文件管理，每次改比例都要发版；如果靠改 Nginx upstream 再 reload，虽然也是秒级生效，但多台机器逐台下发配置容易不一致，reload 还会重建 worker 和共享内存，连接也会抖动。OpenResty 提供 Lua 脚本和 `lua_shared_dict` 共享字典，可以在请求处理阶段动态读取规则，不 reload 就能调整比例，同时保持 Nginx 的高性能和长连接能力。

我把接入层的职责限定得很窄：只判断“这个请求去 v1 还是 v2”，把结果写进请求头和日志，然后转发到对应上游。具体的业务逻辑、鉴权、参数校验仍然留在后端服务。接入层做流程编排越多，排查越困难，Lua 代码本身也难写单元测试。

## 共享字典与规则热更新

`lua_shared_dict` 在同一个 Nginx 实例的所有 worker 之间共享，适合存一份很小的灰度配置。配置源可以是一个内部配置服务或者 Redis，各实例的 0 号 worker 起一个定时器，每 10 秒拉一次，成功后整体覆盖共享字典里的 JSON；拉取失败就保留上一次成功的值，宁可短暂沿用旧规则，也不要因为配置中心抖动把所有流量打回默认分支。规则里带一个递增的版本号，日志里记下版本，回滚和核对都方便。下面是 nginx.conf 的关键配置：

```nginx
http {
    lua_package_path "/etc/nginx/lua/?.lua;;";
    lua_shared_dict gray_rules 10m;
    resolver 10.0.0.2 valid=30s ipv6=off;   # 示例配置中心域名解析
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
        }
        location /__gray_v2/ {
            internal;
            rewrite ^/__gray_v2/(.*)$ /$1 break;
            proxy_pass http://order_v2;
            proxy_http_version 1.1;
            proxy_set_header Connection "";
        }
    }
}
```

定时刷新放在 `http` 块的 `init_worker_by_lua_block` 里，只在 0 号 worker 上启动定时器：

```nginx
init_worker_by_lua_block {
    if ngx.worker.id() ~= 0 then return end   -- 只让 0 号 worker 拉配置

    local cjson = require "cjson.safe"
    local http = require "resty.http"
    local dict = ngx.shared.gray_rules

    local function refresh(premature)
        if premature then return end
        local httpc = http.new()
        httpc:set_timeout(1000)
        local res = httpc:request_uri("http://config.example.com/api/gray/order")
        if res and res.status == 200 and cjson.decode(res.body) then
            dict:set("order", res.body)      -- 成功才覆盖；失败沿用旧值
        end
        ngx.timer.at(10, refresh)
    end
    ngx.timer.at(0, refresh)
}
```

这里用 `ngx.location.capture` 发子请求转到两个内部 location。它的好处是内部 location 仍然是标准 Nginx 代理配置，超时、Header、连接池都能复用；规则脚本只负责选目标并回写响应。

```lua
-- /etc/nginx/lua/gray_route.lua
local cjson = require "cjson.safe"
local dict = ngx.shared.gray_rules

local raw = dict:get("order")
local cfg = raw and cjson.decode(raw) or {}
local percent = tonumber(cfg.percent) or 0
local whitelist = cfg.whitelist or {}

-- 优先用户标识，其次 cookie，最后才用 IP 兜底
local uid = ngx.var.http_x_user_id or ngx.var.cookie_uid or ngx.var.remote_addr
local use_v2 = whitelist[uid] == true or (ngx.crc32_short(uid) % 100) < percent
local prefix = use_v2 and "/__gray_v2" or "/__gray_v1"

ngx.var.gray_version = use_v2 and "v2" or "v1"
ngx.req.set_header("X-Gray-Version", ngx.var.gray_version)

local res = ngx.location.capture(prefix .. ngx.var.uri, { args = ngx.var.args })
ngx.status = res.status
for k, v in pairs(res.header) do
    if k ~= "transfer-encoding" and k ~= "connection" and k ~= "content-length" then
        ngx.header[k] = v
    end
end
ngx.print(res.body)
```

`ngx.crc32_short` 对同一个用户标识计算出的结果固定，所有 Nginx 实例执行同样算法，因此同一用户无论被负载均衡到哪台机器都会进同一个版本。比例从 5% 调到 20% 时，之前在 5% 里的用户仍然留在 v2，不会来回跳变。白名单放在比例判断之前，内测账号可以直接指定。下游服务拿到 `X-Gray-Version` 后，会话、缓存键、日志最好都带上这个维度，避免两个版本共用同一份缓存数据出事。

## 转发方式的选择与性能

`ngx.location.capture` 实现简单，但有几个明确的边界：默认以 GET 发子请求，POST 方法要显式指定且请求体的转发需要额外处理；响应全部读进内存后再 `ngx.print` 出去，大文件下载或 SSE 这类流式响应会把 worker 内存撑高，还多一次内存拷贝。生产环境里，如果只是单纯把请求代理到不同上游，我更倾向用内部重定向或 balancer 阶段选后端：

```nginx
upstream order_backend {
    server 0.0.0.1:80;        # 占位，真实节点由 Lua 决定
    balancer_by_lua_block {
        local balancer = require "ngx.balancer"
        local host = ngx.var.gray_version == "v2" and "10.0.0.21" or "10.0.0.11"
        balancer.set_current_peer(host, 8080)
    }
    keepalive 64;
}
```

配合 `access_by_lua_file` 只做规则判断并设置 `$gray_version`，`proxy_pass http://order_backend` 仍然保持流式转发和 keepalive。`ngx.exec("@named_location")` 也是一种选择，能保留原方法、请求体和流式响应，但不能在返回后改写响应。三种方式没有绝对优劣：需要在 Lua 里合并响应、加字段，用 capture；纯转发要求高性能和流式，用 exec 或 balancer。

## 踩坑清单

- **生产环境必须开启 `lua_code_cache on`**。关闭后每次请求都重新加载脚本，性能差一个数量级；调试时才临时关。
- **接入阶段不要做阻塞操作**。共享字典读取是内存操作没问题，但千万别在 `access_by_lua` 里同步连数据库，也不要无超时地调外部接口。用 cosocket 访问 Redis 时设置连接、发送、读取超时，并加本地短缓存或降级规则。
- **共享字典不是跨机存储**。每台 Nginx 各自维护一份，配置拉取有秒级延迟，发布切比例时接受短暂不一致；reload 后新 worker 的共享字典是空的，所以初始化逻辑要能在首个刷新周期前给出安全默认值（比如全部走 v1），而不是默认流量进新版本。
- **不要信任客户端自带的灰度 Header**。入口必须覆盖或清除 `X-Gray-Version`，否则任何人加一个请求头就能进新版本。测试用的强制 Header 最好只对白名单来源开放。
- **兜底与回滚**。规则 JSON 解析失败、配置中心不可用、用户标识缺失都要有明确兜底；比例字段做范围校验，超过 100 按 100 处理。监控上分别统计 v1 和 v2 的请求量、错误率和耗时，灰度出问题时能立刻看到差异，然后把 `percent` 调到 0，不用改任何代码或重启。
- **规则复杂度控制**。复杂条件表达式、A/B 实验分组、个性化规则不适合全塞进 Nginx；接入层只做稳定的、可枚举的分流维度，复杂策略交回业务网关或专门的实验平台。
