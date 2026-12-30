---
title: "Redis 大 Key 与热 Key 治理"
date: 2022-04-09 22:44:00
description: "从延迟指标与扫描命令入手识别 Redis 大 Key 和热 Key，拆解拆分、压缩、本地缓存、副本读与限流的取舍，并说明删除阻塞、缓存击穿和集群分片倾斜等常见问题。"
categories:
  - 数据与存储
tags:
  - Redis
  - 性能优化
cover: /img/covers/redis-big-key-hot-key.svg
---

请求变慢时，大键可能放大单次操作与响应体，热键则可能让大量短命令集中排队。两者可以同时出现，慢日志却只覆盖部分症状。治理前应区分对象大小、访问次数和分片压力，再决定改数据布局还是改读取路径，避免用扩容掩盖单键瓶颈。

<!-- more -->

## 将对象大小与访问热度分开

大键没有统一的字节阈值，风险取决于元素数量、值长度与命令类型。大量短字段的哈希和一个大字符串，内存相近却有不同的删除成本；全对象读取还会增加网络和客户端解析成本。应记录最大响应体、元素数和实际内存，不能只统计键名数量。

热键由访问集中度定义，单条命令可能很短，但排队时间会增加。慢日志主要记录服务器执行时间，不包含完整的客户端等待和网络往返，因此空慢日志不能排除热点。实例总吞吐也可能正常，需要按分片、命令和键采样，区分某个节点的事件循环是否饱和。

### 扫描结果不代表实时访问量

大键扫描按结构统计元素，内存扫描通过对象内存估计补充；热键扫描依赖频率淘汰模式，计数是带衰减的近似值。为诊断临时切换全实例淘汰策略，会改变其他键的淘汰行为，不宜作为默认操作。客户端采样可以保留原策略，但要限制采样比例和键标签数量。

游标扫描可能重复返回键，扫描期间新增和删除也会影响统计。遍历完整键空间仍有成本，低峰采样、离线备份分析与有范围的对象检查各有用途。副本上的热度不等于主节点热度，不能因为副本扫描较安全，就把它的频率直接解释成生产访问分布。

| 现象 | 优先证据 | 改动方向 |
| --- | --- | --- |
| 单次响应很大 | 字节数与对象元素数 | 分页、字段读取、压缩 |
| 命令短但等待长 | 客户端排队与单键采样 | 本地缓存、限流 |
| 删除或到期尖刺 | 释放工作量与延迟事件 | 拆小、异步释放 |
| 分片内存倾斜 | 键分布与哈希标签 | 重设计桶与路由 |

## 用小哈希验证拆分与懒删

实验启动 Redis 六点二点六的独立套接字实例，只创建六十四个字段。这个规模足以验证分桶规则与删除语义，不用于制造延迟尖刺。服务和临时目录都由脚本创建，清理不访问已有实例；需要匹配版本的命令行工具。

```bash
set -eu
work=$(mktemp -d /tmp/redis-size-lab.XXXXXX)
cleanup() {
  redis-cli -s "$work/redis.sock" shutdown nosave >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
redis-server --port 0 --unixsocket "$work/redis.sock" --unixsocketperm 700 \
  --save "" --appendonly no --dir "$work" --daemonize yes \
  --pidfile "$work/redis.pid" --logfile "$work/redis.log"
r() { redis-cli --raw -s "$work/redis.sock" "$@"; }
for attempt in $(seq 1 50); do
  if r PING >/dev/null 2>&1; then break; fi
  sleep 0.05
done
r PING >/dev/null
r EVAL "for i=0,63 do
  local field=tostring(i)
  local value=string.rep('x',32)
  redis.call('hset',KEYS[1],field,value)
  redis.call('hset','lab:bucket:'..(i%4),field,value)
end
return redis.call('hlen',KEYS[1])" 1 lab:large >/dev/null
printf 'source_fields=%s\n' "$(r HLEN lab:large)"
for bucket in 0 1 2 3; do
  printf 'bucket_%s_fields=%s\n' "$bucket" "$(r HLEN "lab:bucket:$bucket")"
done
printf 'source_memory_positive=%s\n' "$(r EVAL \
  "if redis.call('memory','usage',KEYS[1]) > 0 then return 1 else return 0 end" \
  1 lab:large)"
printf 'unlink_removed=%s\n' "$(r UNLINK lab:large)"
printf 'source_exists=%s\n' "$(r EXISTS lab:large)"
printf 'bucket_2_field_6=%s\n' "$(r HGET lab:bucket:2 6)"
```

本地测试环境实际输出，内存只验证非零，避免把分配器相关数字写成固定标准。

```text
source_fields=64
bucket_0_fields=16
bucket_1_fields=16
bucket_2_fields=16
bucket_3_fields=16
source_memory_positive=1
unlink_removed=1
source_exists=0
bucket_2_field_6=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

异步删除先让键不可访问，内存何时释放需要另行观察。小对象可能直接同步释放，不能声称这次操作一定启动了后台释放，也不能由不存在的结果推导内存已经回收。实验没有测量停顿时间，更没有证明分桶能自动改善真实集群的负载。

实验中的脚本在单机生成多个桶，不应直接复制到集群。集群脚本的键声明与同槽约束需要重新设计，动态构造跨槽键并不能获得分布式原子性。真实迁移更适合按桶执行受限批次，记录每批已完成字段，并在失败后从明确检查点继续。

## 拆分改变原子性与迁移路径

哈希分桶需要稳定的字段到桶映射，桶数变化会改变旧字段位置。迁移应使用新前缀，读取期间支持旧布局或版本路由，完成校验后再清理旧键。直接更改取模数会使旧数据无法定位，双写失败也可能让新旧对象内容不一致，必须有补偿与截止条件。

集群中相同哈希标签会让多个桶仍落在同一槽，便于多键原子操作，却不会分散节点压力。去掉共享标签可以改善路由分布，但脚本和事务不能跨槽原子修改。需要完整对象快照的场景，还要增加版本号或重新定义读一致性，不能只把一个大键改成多个小键。

压缩适合较大且读多写少的值，要支付压缩、解压和整值更新成本。分页与字段级读取减少单次工作量，却可能看到跨页变化。异步释放可以减少部分主线程释放工作，但后台队列和内存仍需留余量；在内存极紧时批量删除，并不能立刻腾出可用空间。

### 迁移必须能回到旧布局

小批量写入新桶、检查字段总数和抽样内容，再切换读取版本，旧布局应保留到观察期结束。回滚时恢复旧读取路径，并确认双写期间的更新没有漏到旧键。迁移脚本同样需要限速和失败重试，不能用一次全量读把本来要治理的大响应再次集中产生。

## 热点分流需要一致性预算

本地缓存减少远程读取，代价是实例之间短暂不一致。单进程合并加载只能减少本进程的并发回源，多个实例仍可能同时刷新。短期限、逻辑过期、提前刷新和限流应围绕同一预算设计，刷新失败时允许返回多旧的数据，要由业务明确决定。

复制热点值到多个键只适合读多写少对象。写入需要更新所有副本，读请求也要真的分散到不同槽与节点；随机后缀不能保证分片均匀。副本读会引入复制延迟，等待副本确认也不等于故障切换后绝不丢数据，强一致状态不能靠这些技巧替代事务判断。

可以用确定性流量模型检查分流假设。该脚本只计算请求次数，假设轮转读取四份相同值，不连接 Redis，也不测量网络、路由和缓存命中。真实系统需要以节点分布和访问采样验证，模型结果只能说明理想分摊上限。

```python
from collections import Counter

requests = ["hot"] * 64 + [f"cold-{i}" for i in range(32)]
counts = Counter(requests)
replicas = Counter(i % 4 for i in range(counts["hot"]))
assert sum(replicas.values()) == 64
print("model total", len(requests), "hot", counts["hot"])
print("model replicas", sorted(replicas.items()))
```

本地模型实际运行结果为：

```text
model total 96 hot 64
model replicas [(0, 16), (1, 16), (2, 16), (3, 16)]
```

## 限流、告警与恢复边界

客户端超时后无条件重试，会把排队转成更多请求。应限制并发、重试次数与总等待时间，热点降级也应限制回源数据库的流量。单键限流与实例限流分别防止局部集中和整体过载，返回旧值或拒绝请求需要有可观测的状态，不能悄悄吞掉失败。

客户端采样不能把每个完整键直接变成监控标签，键数量增长会让指标系统产生高基数压力。可以聚合键前缀与业务类别，单独保留有限的热点候选，并记录采样比例。不同时间窗口的估算需要按相同口径比较，短时集中访问与持续热点应分开告警。

治理期间观察响应体积、单键采样、分片排队、复制延迟与内存水位，确认改动对应的指标发生变化。仅看到实例平均延迟下降，可能掩盖某个分片仍然饱和；只看到源键消失，也不能判断读取已经全部切到新布局。

拆分方案的回退是恢复路由与补齐数据，本地缓存的回退是关闭缓存或恢复期限，异步释放配置则需要评估后台内存压力。把三类改动拆开验收，可以定位收益与回归来源。大键治理以单次工作量为证据，热点治理以访问集中度为证据，性能验收需分别记录响应体积、分片排队与实际访问分布。

## 参考文档

- [Redis Docs — Diagnosing Latency Issues](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/latency/)
- [Redis Docs — SCAN Command](https://redis.io/docs/latest/commands/scan/)
- [Redis Docs — UNLINK Command](https://redis.io/docs/latest/commands/unlink/)
- [Redis Blog — The Little-Known Feature of Redis 4.0 That Will Speed Up Your Applications](https://redis.io/blog/the-little-known-feature-of-redis-4-0-that-will-speed-up-your-applications/)
- [Alibaba Cloud Community — A Detailed Explanation of the Detection and Processing of BigKey and HotKey in Redis](https://www.alibabacloud.com/blog/a-detailed-explanation-of-the-detection-and-processing-of-bigkey-and-hotkey-in-redis_598143)
