---
title: "灰度发布与蓝绿发布：OpenResty + etcd 实践"
date: 2022-10-19 22:15:00
description: "用 etcd 保存路由配置、OpenResty 共享字典缓存并在不改 Nginx 配置的情况下实现蓝绿切换与按比例灰度，讨论单 key 原子更新、灰度粘性、快照兜底、回滚和长连接等边界问题。"
categories:
  - 架构与分布式
tags:
  - OpenResty
  - etcd
cover: /img/covers/openresty-etcd-blue-green-gray.svg
---

以前发版的做法是改 Nginx 的 upstream 配置再 `nginx -s reload`：机器多的时候已知不一致的窗口就有好几秒，长连接会被断开，回滚还要再改一轮文件并祈祷每台机器都 reload 成功。后来我们把入口统一到 OpenResty，路由规则放进 etcd，网关进程只同步配置、不重启不 reload，蓝绿切换和按比例灰度变成了改一个 key 的事。

<!-- more -->

## 为什么路由配置放在 etcd

路由配置的特点是读多写少、要求一致性和可追溯：所有网关实例最终看到同一份路由，变更要么整体生效要么不生效，还要知道当前生效的是哪个版本。etcd 基于 Raft，单 key 写入天然原子，支持 revision 和 watch，做配置中心比一堆本地文件加 rsync 可靠得多。

配置结构要尽量扁平，一个服务一个 key，值是一份完整 JSON：

```json
{
  "pools": {
    "v1": [{"host": "10.0.0.11", "port": 8080}, {"host": "10.0.0.12", "port": 8080}],
    "v2": [{"host": "10.0.0.21", "port": 8080}, {"host": "10.0.0.22", "port": 8080}]
  },
  "stable": "v1",
  "canary": { "pool": "v2", "weight": 10 }
}
```

`stable` 指向当前全量流量池，`canary` 的 `weight` 是灰度百分比。蓝绿发布就是先把 `stable` 切到 `v2`、`weight` 归零，一步完成；灰度发布是让 `weight` 从 1、5、10 逐步放大，观察错误率和延迟后再全量。回滚只需要把 `stable` 指回旧池，不用碰任何 Nginx 进程。

## OpenResty 侧：共享字典预加载与 balancer

`balancer_by_lua_block` 阶段不能用 cosocket，也不能做阻塞操作，所以请求路径上不能直接访问 etcd。常见做法是每个 worker 用 `ngx.timer.every` 定时拉取 etcd 的 v3 HTTP 接口，解析成功后写入 `lua_shared_dict`；请求时从共享字典里读取路由并选出后端地址，再调用 `ngx.balancer.set_current_peer`。共享字典不支持持久化，进程重启会清空，因此 `init_by_lua_block` 里先加载磁盘上的最近一次快照，避免 etcd 短暂不可用时网关裸奔。

配置分成两块看。第一块放在 `http` 上下文里，声明共享字典和同步定时器：

```nginx
lua_shared_dict routes 8m;

init_by_lua_block {
    -- 进程启动时从本地快照恢复最近一次可用配置（解析后直接写入共享字典）
    local cjson = require "cjson.safe"
    local f = io.open("/etc/openresty/routes.snapshot", "r")
    if f then
        local cfg = cjson.decode(f:read("*a"))
        f:close()
        if cfg then
            ngx.shared.routes:set("config", cfg)
        end
    end
}

init_worker_by_lua_block {
    -- 每个 worker 定时拉取；规模大时改由单个 worker 拉取或用 watch 长轮询
    ngx.timer.every(2, function(premature)
        if premature then return end
        require("route_sync").refresh()
    end)
}
```

第二块是 upstream 与 server，真正的选节点逻辑在 `balancer_by_lua_block` 里执行：

```nginx
upstream app_pool {
    server 0.0.0.0:1;   # 占位，真实地址由 Lua 指定
    balancer_by_lua_block {
        local pick = require("route_pick")
        local host, port = pick.choose()
        if not host then
            ngx.log(ngx.ERR, "no available peer: ", port)
            return
        end
        local balancer = require "ngx.balancer"
        local ok, err = balancer.set_current_peer(host, port)
        if not ok then
            ngx.log(ngx.ERR, "set peer failed: ", err)
        end
    }
}

server {
    listen 80;
    location /api/ {
        proxy_pass http://app_pool;
        proxy_next_upstream error timeout http_502;
        proxy_next_upstream_tries 2;
    }
}
```

选择后端时，灰度比例要用稳定输入做哈希，不能每次随机，否则同一用户会在新旧版本之间来回跳，购物车、登录态这类有状态功能会直接出错。下面省略了 peer 选择里的负载均衡实现，生产环境可以换成一致性哈希或带健康检查的轮询：

```lua
-- route_pick.lua 节选
local cjson = require "cjson.safe"
local M = {}

function M.choose()
    local cfg = ngx.shared.routes:get("config")  -- refresh 时已解析成 table 存入
    if not cfg then
        return nil, "empty-config"
    end
    local target = cfg.stable
    if cfg.canary and cfg.canary.weight > 0 then
        -- 优先用 uid，其次设备或客户端 IP，保证同一主体落在同一侧
        local key = ngx.var.cookie_uid or ngx.var.arg_uid or ngx.var.binary_remote_addr
        local slot = ngx.crc32_short(key) % 100
        if slot < cfg.canary.weight or ngx.var.http_x_canary == "1" then
            target = cfg.canary.pool
        end
    end
    local peers = cfg.pools[target]
    if not peers or #peers == 0 then
        return nil, "empty-pool"
    end
    local p = peers[math.random(#peers)]  -- 示例简化，生产应做均衡与健康检查
    return p.host, p.port
end

return M
```

同步模块刷新时比较 `mod_revision`，只有变大才覆盖共享字典并更新快照文件；拉取失败则保留旧配置继续服务，同时打告警日志。这样 etcd 故障时网关进入“只读旧配置”状态，业务不受影响，只是无法发布新路由。

## 配置变更的原子性与回滚

一个服务的路由集中在一个 key 里，一次 put 就是原子切换，所有网关实例在各自下一次同步周期后看到同一版本。但“先读后写”仍然可能互相覆盖：两个人同时发布，后写的会把先写的改掉。可以用 etcd 事务做乐观锁：

```bash
# 读取当前配置的 mod_revision（key 不存在时按 version=0 处理）
ETCDCTL_API=3 etcdctl get /routes/order-api --write-out=json > /tmp/route.json
MOD_REV=$(jq -r '.kvs[0].mod_revision // 0' /tmp/route.json)

# 仅当 mod_revision 未变化时写入新配置，否则返回当前值
# key 不存在时把下面 compare 的 mod(...) 换成 version("/routes/order-api") = 0
ETCDCTL_API=3 etcdctl txn -i <<EOF
compare
mod("/routes/order-api") = "${MOD_REV}"
success
put /routes/order-api '{"pools":{"v1":[{"host":"10.0.0.11","port":8080}],"v2":[{"host":"10.0.0.21","port":8080}]},"stable":"v2","canary":{"pool":"v2","weight":0}}'
failure
get /routes/order-api
EOF
```

回滚不建议依赖 etcd 的历史 revision：压缩之后旧版本就读不到了。更稳的做法是配置源头放在 Git，用 CI 校验 JSON 后带事务写入，回滚就是 revert 后重新发布；etcd 只作为分发通道。发布前还应校验后端地址格式、容量是否为空、权重是否在 0 到 100 之间，这些错误如果进了网关，影响面就是全站。

## 边界与踩坑

- 长连接不会跟着配置走。WebSocket 或长轮询在建立时已经连到某个后端，切流只影响新连接；下线旧版本前要预留排空时间，或者让应用在收到信号后主动断开连接。
- 状态共享要提前设计。蓝绿之间如果 session 存在本地、上传文件落在本地磁盘、缓存 key 格式变了，切过去就会出问题。数据库结构变更要采用先兼容后清理的扩展式变更，避免新旧版本同时读写同一份数据时冲突。
- 共享字典不是数据库。默认字典按 worker 独立，Lua 的 table 写进去再取出来是拷贝，配置很大时每次 `get` 的开销要评估；它也不持久化，快照文件必须在 master 阶段读取，且只让一个 worker 负责写快照。
- 同步延迟与抖动。2 秒轮询意味着切换有秒级延迟，watch 更及时但实现复杂，要处理断线重连和事件丢失。不同实例配置版本短暂不一致无法完全避免，所以新旧版本必须能同时处理流量。
- 健康检查和重试别乱配。`proxy_next_upstream` 对 POST 等非幂等请求重试可能导致重复下单；只对连接失败或幂等请求开启重试，并确保下游有幂等保护。主动摘除坏节点可以交给专门的健康检查模块或服务发现，不要让网关的 balancer 逻辑无限膨胀。
