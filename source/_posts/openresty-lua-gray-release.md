---
title: "Nginx/OpenResty：用 Lua 做灰度路由"
date: 2020-09-20 20:13:00
description: "讲清 OpenResty 用共享字典维护灰度规则、按用户与比例稳定分流、用 ngx.location.capture 与 balancer 转发到不同后端的做法和运维注意事项。"
categories:
  - 架构与分布式
tags:
  - OpenResty
  - 灰度发布
cover: /img/covers/openresty-lua-gray-release.svg
---

按请求随机分流能得到平均比例，却会让同一用户在新旧版本之间来回切换。入口需要稳定分组，还要保证方法、路径、参数和请求体转发正确。用 OpenResty 的共享规则与 balancer 做一个独立容器实验，验证白名单、非法更新与回滚，灰度判断不参与业务编排。

<!-- more -->

## 稳定分组与身份输入的边界

### 哈希比例不保证小样本精度

同一标识经过固定哈希再取一百个桶，桶值小于比例时进入新版。提高比例会扩大已有区间，原灰度用户通常仍留在新版范围。少量用户的桶分布可能不均匀，不能把十个请求里只有一条新版当成必须满足的条件，更不能用每次请求随机数补齐比例。

身份必须来自可信的认证上游。示例仅在宿主回环端口接受测试标识，不能把客户端自填的用户请求头当成权限凭据。生产入口应覆盖或清除外部标识，再生成稳定分组；地址兜底只能提供弱粘性，多个用户共享地址时会被分到同一桶。

白名单优先于比例，回滚到零比例时还需同时清理测试白名单。只改比例却保留白名单，会让这些主体继续进入新版。缓存键、会话格式和后端数据都需要允许新旧版本同时存在，分流稳定并不会自动解决状态兼容问题。

## 一份共享值承载完整规则

### 更新失败不能破坏旧配置

共享字典在同一实例的 worker 之间共享，不跨机器复制。单次读写具有原子性，多次操作没有事务保证。规则与版本保存在同一段 JSON 中，校验后一次替换，避免请求读到新版比例与旧版名单的组合；Lua table 不直接写进共享字典。

使用 `safe_set` 并处理空间不足，避免普通写入在容量紧张时驱逐其他有效规则。示例限制请求体大小，并在独立管理端口更新配置，用短期共享锁避免两个 worker 同时越过版本检查。锁只覆盖本实例，跨机器发布仍需独立的版本与分发协议。

优雅重载保留共享字典，完整进程退出则丢失。初始化只在规则不存在时写安全默认值，不用启动代码覆盖重载前的新版规则。实验默认全部进入旧版，白名单与比例由管理端发布；完整重启会恢复默认值，规则不具备持久化配置中心的恢复能力。

## 用 balancer 保留正常代理语义

### 方法与请求体不交给子请求重组

实验要求 Linux、Docker 和可拉取的 OpenResty 1.17.8.2 Alpine 镜像，不安装额外 Lua 库。保存完整配置为 `nginx.conf`，同一容器中运行旧版、新版和入口。后端只回显方法、路径、参数与请求体，不处理真实业务数据，管理端口只映射到宿主回环。

```nginx
worker_processes 2;
error_log /dev/stderr notice;
pid /tmp/nginx.pid;
events { worker_connections 128; }
http {
    client_max_body_size 8k;
    access_log off;
    lua_shared_dict gray_rules 1m;
    init_by_lua_block {
        local dict = ngx.shared.gray_rules
        if not dict:get("order") then
            assert(dict:safe_set("order", '{"version":1,"percent":0,"whitelist":{}}'))
        end
    }
    upstream order_backend {
        server 127.0.0.1:18081;
        balancer_by_lua_block {
            local port = ngx.ctx.gray_port
            if not port then return ngx.exit(503) end
            local ok, err = require("ngx.balancer").set_current_peer("127.0.0.1", port)
            if not ok then
                ngx.log(ngx.ERR, err)
                return ngx.exit(502)
            end
        }
        keepalive 16;
    }
    server {
        listen 8080;
        location /api/order/ {
            access_by_lua_block {
                local raw = ngx.shared.gray_rules:get("order")
                local cfg = raw and require("cjson.safe").decode(raw)
                if not cfg then return ngx.exit(503) end
                local uid = ngx.var.http_x_user_id
                if not uid or uid == "" then uid = ngx.var.remote_addr end
                local v2 = cfg.whitelist[uid] == true or ngx.crc32_short(uid) % 100 < cfg.percent
                ngx.ctx.gray_port = v2 and 18082 or 18081
                ngx.ctx.gray_version = v2 and "v2" or "v1"
                ngx.req.set_header("X-Gray-Version", ngx.ctx.gray_version)
            }
            header_filter_by_lua_block {
                ngx.header["X-Gray-Version"] = ngx.ctx.gray_version
            }
            proxy_pass http://order_backend;
            proxy_http_version 1.1;
            proxy_set_header Connection "";
            proxy_next_upstream off;
        }
    }
    server {
        listen 9090;
        location = /rules {
            limit_except POST { deny all; }
            content_by_lua_block {
                ngx.req.read_body()
                local raw = ngx.req.get_body_data()
                local cjson = require("cjson.safe")
                local cfg = raw and cjson.decode(raw)
                if not cfg or type(cfg.version) ~= "number" or cfg.version % 1 ~= 0
                    or cfg.version < 1 or cfg.version > 2147483647
                    or type(cfg.percent) ~= "number" or cfg.percent % 1 ~= 0
                    or cfg.percent < 0 or cfg.percent > 100 or type(cfg.whitelist) ~= "table" then
                    return ngx.exit(400)
                end
                local dict = ngx.shared.gray_rules
                if not dict:add("publish-lock", true, 1) then return ngx.exit(409) end
                local old = cjson.decode(dict:get("order"))
                if cfg.version <= old.version then
                    dict:delete("publish-lock")
                    return ngx.exit(409)
                end
                local ok, err = dict:safe_set("order", raw)
                dict:delete("publish-lock")
                if not ok then ngx.log(ngx.ERR, err); return ngx.exit(503) end
                ngx.say("applied=", cfg.version)
            }
        }
    }
    server {
        listen 18081;
        location / {
            content_by_lua_block {
                ngx.req.read_body()
                ngx.say("v1|", ngx.req.get_method(), "|", ngx.var.uri, "|", ngx.var.args or "", "|", ngx.req.get_body_data() or "")
            }
        }
    }
    server {
        listen 18082;
        location / {
            content_by_lua_block {
                ngx.req.read_body()
                ngx.say("v2|", ngx.req.get_method(), "|", ngx.var.uri, "|", ngx.var.args or "", "|", ngx.req.get_body_data() or "")
            }
        }
    }
}
```

access 阶段选定端口与版本，balancer 阶段只消费结果，不做外部 I/O。上游地址由代码中的固定集合决定，客户端无法通过规则指定任意主机。缺少有效选择时显式返回错误，不让代理继续使用静态入口中的兜底地址，避免错误被掩盖成偶发连接失败。

请求仍由标准代理处理，原方法、路径、参数和请求体不会因 Lua 子请求默认值被改写。连接复用显式使用 HTTP 一点一并清空 Connection，示例关闭上游重试，避免非幂等请求被重复执行。生产启用重试时也应固定版本池，并核对应用的幂等能力。

| 转发方式 | 适合场景 | 主要限制 |
| --- | --- | --- |
| capture 子请求 | 合并小响应、修改返回体 | 默认 GET，完整缓冲响应体 |
| exec 内部重定向 | 单纯转发、保留代理语义 | 转移执行后不能返回继续编排 |
| balancer 选节点 | 代理、长响应、连接复用 | 不在该阶段执行 cosocket 请求 |

capture 需要读取原请求体并显式传递方法，不能依赖默认 GET 处理 POST。它会在内存中保存完整响应，大文件或持续推送不适合用这种方式转发。本文选择 balancer，回显后端的缓冲只是测试程序行为，不能用它推断真实流式业务的内存与延迟。

示例每次解析小规则，优先验证行为。规则增大时可封装模块缓存解析结果，原串变化才刷新 worker 本地 table。不要每请求加载脚本或关闭生产代码缓存，也不要在请求阶段做阻塞文件读写，配置分发应与高频请求路径分开。

## 容器实验覆盖非法规则与回退

### 验证必须包含写请求

两个公开映射都绑定回环，管理端仍只适合本机实验，不具备生产认证与审计。先校验完整 Nginx 配置，再发布白名单规则，比较 GET 与 POST 回显。无效比例不能覆盖旧值，重复修订返回冲突，回滚采用更大的修订并清空白名单。

```bash
set -eu
IMAGE=openresty/openresty:1.17.8.2-alpine
docker run --rm -v "$PWD/nginx.conf:/usr/local/openresty/nginx/conf/nginx.conf:ro" "$IMAGE" openresty -t
docker run -d --name gray-lab -m 128m --cpus 1 \
  -p 127.0.0.1:18088:8080 -p 127.0.0.1:19090:9090 \
  -v "$PWD/nginx.conf:/usr/local/openresty/nginx/conf/nginx.conf:ro" "$IMAGE"
trap 'docker rm -f gray-lab >/dev/null' EXIT
curl --noproxy '*' --retry 5 --retry-connrefused --retry-delay 1 --max-time 10 -fsS \
  -H 'Content-Type: application/json' \
  -d '{"version":2,"percent":10,"whitelist":{"tester":true}}' http://127.0.0.1:19090/rules
curl --noproxy '*' --max-time 10 -fsS -H 'X-User-Id: tester' 'http://127.0.0.1:18088/api/order/7?a=1'
curl --noproxy '*' --max-time 10 -fsS -H 'X-User-Id: tester' -d 'qty=2' 'http://127.0.0.1:18088/api/order/7?a=1'
curl --noproxy '*' --max-time 10 -sS -o /dev/null -w 'invalid=%{http_code}\n' \
  -H 'Content-Type: application/json' -d '{"version":3,"percent":101,"whitelist":{}}' http://127.0.0.1:19090/rules
curl --noproxy '*' --max-time 10 -sS -o /dev/null -w 'stale=%{http_code}\n' \
  -H 'Content-Type: application/json' -d '{"version":2,"percent":0,"whitelist":{}}' http://127.0.0.1:19090/rules
curl --noproxy '*' --max-time 10 -fsS -H 'Content-Type: application/json' \
  -d '{"version":3,"percent":0,"whitelist":{}}' http://127.0.0.1:19090/rules
docker exec gray-lab openresty -s reload
curl --noproxy '*' --max-time 10 -fsS -H 'X-User-Id: tester' 'http://127.0.0.1:18088/api/order/7?a=1'
```

本地测试环境预期输出，最终完整脚本未执行成功，宿主端口代理创建失败。完整配置已通过隔离容器语法检查；相同代理逻辑的早期实验已实测 GET、POST、非法比例拒绝与回退后热重载，重复修订检查仍未执行。结果不提供并发容量、跨机一致性、真实鉴权或长连接测量证据。

```text
applied=2
v2|GET|/api/order/7|a=1|
v2|POST|/api/order/7|a=1|qty=2
invalid=400
stale=409
applied=3
v1|GET|/api/order/7|a=1|
```

错误处理需要区分请求无规则、更新被拒绝与上游连接失败。失败更新沿用旧值，不能把错误 JSON 当成空规则后自动放行新版。管理端限长不等于业务接口只接受小请求，生产应给不同入口分别设置容量、权限与超时，避免测试约束意外影响正常业务。

## 放量、重载与状态兼容分别验收

### 配置回退不迁移已经建立的连接

比例上调前按版本观察请求量、错误率与耗时，并核对实际规则修订。日志不保存完整用户标识，诊断使用有限的分组与版本信息。配置中心失败时，新发布停止推进，已有验证规则可按约定继续服务；首次启动没有可信规则则采用明确的旧版或失败关闭策略。

长连接在建立时已选定后端，切换规则只影响后续路由选择，不自动迁移会话。优雅重载允许旧 worker 排空，也不能作为清除共享字典的方法。旧版下线要等待连接与业务请求排空，观察窗口受最长请求和客户端重连策略影响，不能只看规则更新成功。

分组算法与标识来源变更会重新划分用户，应该当作独立发布。新旧版本的数据格式、缓存键和会话状态需要兼容，回退后还要检查旧版能否处理新版写入的数据。路由比例归零只能停止继续扩大影响，已经发生的业务写入仍需独立处理。

入口只承担稳定而可枚举的路由选择，复杂表达式、实验编排和业务鉴权留给专门组件。共享字典热更新降低重载需求，不承担持久化与跨机事务。通过单实例功能验证后，再补分发失败、重启恢复和容量测试，避免把一个可用脚本直接当成完整发布平台。

管理接口返回应用修订，只证明当前实例接受了规则，不能证明其他实例同步完成。发布流程应检查各实例水位，并限制管理写入频率。共享锁只覆盖短暂的无外部操作临界区，不能拿它承担跨机器事务；机器间的并发发布需要独立的唯一写入源或版本比较机制。

请求已经固定目标后，即使规则中途更新，也应保持本次请求的选择，后续重试不能重新按新版比例分组。健康检查与后端摘除在后台更新，失败时返回清晰错误，不把不存在的目标退回到任意版本。这样可以区分规则错误、实例故障与业务失败，回退也只改变新请求的路由。

## 参考文档

- [OpenResty — Lua Nginx Module](https://openresty.org/en/lua-nginx-module.html)
- [NGINX — ngx_http_proxy_module (proxy_pass)](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_pass)
- [NGINX — ngx_http_upstream_module (keepalive)](https://nginx.org/en/docs/http/ngx_http_upstream_module.html#keepalive)
- [NGINX — ngx_http_core_module (internal)](https://nginx.org/en/docs/http/ngx_http_core_module.html#internal)
- [OpenResty 灰度之路探索](https://jusene.github.io/2019/09/03/openresty-3/)
