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

蓝绿切换需要同时修改稳定池和灰度比例，拆成多个配置键会出现中间状态。多个发布者各自读完再写，也可能把另一人的变更覆盖。把完整路由放进 etcd 单键，使用事务比较后发布，OpenResty 只读取已经校验的本地缓存，可以把一致性、可用性和回滚责任分开处理。

<!-- more -->

## 单键配置的原子边界

### 业务版本与存储版本分别记录

一个服务的完整路由包含后端池、稳定版本、灰度比例和业务修订号。单键写入保证这份值不会被读成半份新配置，但并不保证所有网关同时更新。发布成功、某台网关同步成功和全体网关开始使用新规则，是三个不同阶段。

业务修订号用于判断配置是否前进，etcd 的 mod_revision 用于比较存储中这个键是否变化，两者不能混用。别的键写入也会推进全局 revision，业务版本没有必要与它相等。发布者先读值及其修改版本，再在事务中比较，冲突后重新合并，不能强制覆盖。

```json
{
  "pools": {
    "v1": [{"host": "127.0.0.1", "port": 18081}],
    "v2": [{"host": "127.0.0.1", "port": 18082}]
  },
  "stable": "v1",
  "canary": {"pool": "v2", "weight": 10},
  "rev": 42
}
```

蓝绿切换把稳定池改为新版，同时把灰度比例归零；灰度放量只调整比例，保留旧版承接其余用户。后端池必须事先创建且健康，配置更新不能让不存在的版本获得流量。地址、端口、权重与池名都要在发布入口验证，不能等到请求到达才发现错误。

发布账号仅允许写指定路由前缀，网关账号只读，后端地址采用受控范围。配置中心存放内网地址也需要审计，不能接受任意 URL 作为转发目标。凭据与客户端证书单独管理，不放进路由 JSON、共享字典诊断接口或常规日志。

## 请求路径只使用完整缓存

### 一次共享字典操作才有原子性

OpenResty 的共享字典支持字符串和标量，不直接保存 Lua table。校验后的完整 JSON 存成一个值，业务修订号也留在其中；各 worker 按原串变化更新解析缓存。分别写 JSON 与版本号会产生撕裂读取，两次原子操作不能组成一次原子发布。

使用 `safe_set` 并检查返回值，空间不足时拒绝更新，不主动驱逐其他未过期配置。容量按最大配置与旧值替换时的空间预算规划，不能只按当前 JSON 大小分配。共享字典写入失败后保留上一份配置并告警，不能同时把已应用版本标记成新版。

七层请求先在 access 阶段固定配置快照与目标池，balancer 阶段只选后端地址。该阶段不执行 cosocket 拉取，不在请求路径访问 etcd。一个请求重试时沿用同一配置与版本池，避免首次旧版、重试新版造成跨版本行为；非幂等操作还需要明确禁用或约束重试。

后台同步可由单个 worker 定时执行，设置连接、读取超时与响应大小限制。每台网关独立轮询会产生同步延迟，选择 watch 则要处理断线、取消和压缩。控制面抖动时保留已验证缓存，数据面继续服务，但新路由发布应停止宣告全量完成。

```mermaid
flowchart LR
  P[受控发布者] --> T[比较 mod_revision 的事务]
  T --> E[etcd 单键完整值]
  E --> W[后台同步与校验]
  W --> D[共享字典单值]
  D --> A[请求固定配置快照]
  A --> B[版本池内选节点]
  S[最近成功快照] --> W
```

首次启动没有有效缓存时应返回明确错误，不能随意选择占位后端。已有缓存与没有缓存的故障模式不同：前者可以有限期沿用旧路由，后者需要失败关闭。配置过旧阈值应按业务风险约定，不能把无限使用旧值当成普遍安全的降级。

## Watch、快照与回滚的恢复路径

### 回滚也要产生新的修订

watch 需要先取得完整快照，再从对应 revision 之后继续观察，断线后从已确认位置恢复。历史 revision 被压缩时重新读取最新完整值，不能假设旧事件永远存在。即使只关注一个键，也需要处理键删除与空结果，不把缺失配置悄悄转成默认放行。

磁盘快照保存最近成功的完整值，先写临时文件，再原子替换，并核对格式与受控地址。共享字典在优雅重载中保留，完整进程退出后丢失；加载快照不能覆盖已经存在的更新缓存。磁盘读取放在启动或独立同步流程，避免请求 worker 被文件系统延迟拖住。

快照提供的是可恢复性，不提供集群同步完成证明。快照写入失败时，内存可能已经使用新版，重启却只能恢复旧版，需要记录两个水位并告警。日志只保存修订号、目标池与同步结果，不持续保存用户标识或完整配置凭据。

回滚从版本库取旧规则，赋予更大的业务修订号，再通过当前存储版本比较后发布。直接把旧修订号写回，会被网关的单调检查拒绝；依赖 etcd 历史读取也可能遇到压缩。旧后端应保留到回滚窗口结束，规则恢复成功不保证后端仍可服务。

多个网关短暂使用不同规则无法完全避免，新旧服务必须能同时读写数据。数据库采用兼容式扩展，破坏性清理延后；版本池里的会话、缓存格式和上传文件也要兼容。蓝绿切换只改变新请求的路由，不提供跨后端的数据事务。

## 离线复现事务冲突与旧配置保留

### 模型不连接 etcd 或真实网关

实验只需 Python 3.9 标准库，模拟单键比较、配置校验、稳定分组与快照恢复。固定回环地址与端口是模型允许范围，不产生网络请求。它是离线控制逻辑模型，不是真实 etcd 一致性、OpenResty 共享内存或线上切流证据。

保存为 `route_model.py` 后运行 `python3 -I route_model.py`。模型把配置作为完整值提交，第二个发布者使用旧修改版本会被拒绝；非法配置不覆盖旧值。回滚读取旧规则内容，但使用新的业务修订号，避免与旧配置同步事件混淆。

```python
import copy
import json
import pathlib
import tempfile
import zlib

initial = {
    "pools": {"v1": [{"host": "127.0.0.1", "port": 18081}],
              "v2": [{"host": "127.0.0.1", "port": 18082}]},
    "stable": "v1", "canary": {"pool": "v2", "weight": 10}, "rev": 42,
}

def validate(cfg):
    if type(cfg["rev"]) is not int or cfg["rev"] < 1:
        raise ValueError("revision")
    if set(cfg["pools"]) != {"v1", "v2"}:
        raise ValueError("pools")
    if cfg["stable"] not in cfg["pools"] or cfg["canary"]["pool"] not in cfg["pools"]:
        raise ValueError("target")
    weight = cfg["canary"]["weight"]
    if type(weight) is not int or not 0 <= weight <= 100:
        raise ValueError("weight")
    for peers in cfg["pools"].values():
        if not peers:
            raise ValueError("empty pool")
        for peer in peers:
            if peer["host"] != "127.0.0.1" or peer["port"] not in (18081, 18082):
                raise ValueError("peer outside allowed set")

def encode(cfg):
    validate(cfg)
    return json.dumps(cfg, sort_keys=True, separators=(",", ":"))

class Store:
    def __init__(self):
        self.raw, self.mod = encode(initial), 7
    def publish(self, expected, cfg):
        raw = encode(cfg)
        if expected != self.mod:
            return False
        if cfg["rev"] <= json.loads(self.raw)["rev"]:
            raise ValueError("stale business revision")
        self.raw, self.mod = raw, self.mod + 1
        return True

class Gateway:
    def __init__(self, snapshot):
        self.snapshot = snapshot
        self.raw = snapshot.read_text() if snapshot.exists() else None
        if self.raw:
            validate(json.loads(self.raw))
    def sync(self, raw):
        cfg = json.loads(raw)
        validate(cfg)
        if self.raw and cfg["rev"] <= json.loads(self.raw)["rev"]:
            return False
        pending = self.snapshot.with_suffix(".tmp")
        pending.write_text(raw)
        pending.replace(self.snapshot)
        self.raw = raw
        return True
    def pick(self, uid):
        if self.raw is None:
            raise ValueError("no validated configuration")
        cfg = json.loads(self.raw)
        slot = zlib.crc32(uid.encode()) % 100
        return cfg["canary"]["pool"] if slot < cfg["canary"]["weight"] else cfg["stable"]

with tempfile.TemporaryDirectory() as directory:
    store = Store()
    gateway = Gateway(pathlib.Path(directory) / "route.snapshot")
    gateway.sync(store.raw)
    expected = store.mod
    new = copy.deepcopy(initial)
    new.update(stable="v2", rev=43)
    new["canary"]["weight"] = 0
    first = store.publish(expected, new)
    conflict = not store.publish(expected, new)
    gateway.sync(store.raw)
    before = gateway.raw
    bad = copy.deepcopy(new)
    bad["pools"]["v2"] = []
    try:
        gateway.sync(json.dumps(bad))
    except ValueError:
        pass
    invalid_kept = gateway.raw == before
    outage_kept = gateway.pick("tester") == "v2"
    rollback = copy.deepcopy(initial)
    rollback["rev"] = 44
    rollback["canary"]["weight"] = 0
    assert store.publish(store.mod, rollback)
    gateway.sync(store.raw)
    restarted = Gateway(gateway.snapshot)
    results = {"first_publish": first, "concurrent_rejected": conflict,
               "invalid_kept": invalid_kept, "outage_kept": outage_kept,
               "rollback_pool": gateway.pick("tester"), "snapshot_pool": restarted.pick("tester")}
    assert all(results[k] for k in ("first_publish", "concurrent_rejected", "invalid_kept", "outage_kept"))
    assert results["rollback_pool"] == results["snapshot_pool"] == "v1"
    print(json.dumps(results, sort_keys=True))
```

本地离线模型实测输出。`outage_kept` 只表示没有接收新配置时模型仍使用旧值，不模拟网络分区；磁盘替换成功也不验证真实机器断电后的持久性。真实接入还需用 etcd 3.5 的事务与 watch，以及 OpenResty 的实际共享字典与请求路径分别验证。

```json
{"concurrent_rejected": true, "first_publish": true, "invalid_kept": true, "outage_kept": true, "rollback_pool": "v1", "snapshot_pool": "v1"}
```

模型没有复现 Raft、多节点 watch 重连或 worker 并发。生产测试应覆盖事务失败返回、压缩后的重新拉取、缓存写入失败和重启恢复，输出包含发布修订与各网关应用修订。只有所有目标实例达到验收条件，发布流程才进入下一档放量。

## 稳定分组与长连接的上线边界

### 回滚配置不等于撤销已发生的操作

稳定哈希输入来自可信用户或设备标识，比例提高时原灰度用户仍落在新版范围。缺失标识使用客户端地址只能提供弱粘性，代理和地址共享会让多个用户落在同组。强制灰度请求头只在受控测试入口接受，外部客户端不能借此选择内部版本。

请求进入代理时固定版本，已经建立的 WebSocket 或长连接不会随新配置迁移。Nginx 优雅重载也不会必然立即断开全部连接，旧 worker 需要排空。下线旧池要观察活跃连接与最长请求时间，不能仅按同步周期等待几秒后删除后端。

错误率、延迟与业务成功率按版本拆分，同时记录配置水位。新池异常时先停止扩大比例，再发布新修订回退，检查旧池容量是否足够。重试不能在版本池间跳转，已完成的写入也不能靠路由回退撤销，应用幂等与数据修复仍由业务流程承担。

健康检查在后台维护后端状态，balancer 只消费结果。所有节点不健康时返回明确错误，不无限重试或随机落到任意地址。路由控制保持小而可枚举，复杂业务规则留在应用层，避免一次配置变化同时扩大网关计算、权限与故障范围。

## 参考文档

- [etcd v3.5 Documentation — etcd API](https://etcd.io/docs/v3.5/learning/api/#transaction)
- [etcd v3.5 Documentation — Maintenance](https://etcd.io/docs/v3.5/op-guide/maintenance/)
- [nginx Documentation — ngx_http_proxy_module](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_next_upstream)
- [OpenResty Documentation — Lua Nginx Module](https://openresty.org/en/lua-nginx-module.html)
- [Apache APISIX Blog — APISIX: Dynamic Management for NGINX Clusters](https://apisix.apache.org/blog/2021/08/10/apisix-nginx/)
