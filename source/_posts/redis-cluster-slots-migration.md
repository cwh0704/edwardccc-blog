---
title: "Redis Cluster 架构与槽位迁移"
date: 2020-05-08 22:28:00
description: "解释 Redis Cluster 的 16384 个哈希槽、节点握手与 Gossip 协议，拆解 MOVED 和 ASK 重定向以及在线扩容的槽位迁移流程，并整理跨槽限制、大 Key 和故障转移等运维注意事项。"
categories:
  - 数据与存储
tags:
  - Redis
  - 集群
cover: /img/covers/redis-cluster-slots-migration.svg
---

在线扩容一套三主三从的 Redis Cluster 时，reshard 跑完，业务日志里开始零星出现 `MOVED` 和 `ASK` 重定向，个别请求耗时从 1ms 抖到几十毫秒。集群未报错、新节点已加入，只能确认集群状态；槽位迁移还需核对请求重定向、客户端缓存刷新和迁移窗口。业务验收观察重定向比例与延迟变化，不能仅以 reshard 完成作为切换成功的依据。

<!-- more -->

## 16384 个槽位与 key 路由

Redis Cluster 把整个键空间划分为 16384 个哈希槽，每个主节点负责一部分槽位。计算方式是对 key 做 CRC16，再对 16384 取模：

```text
slot = CRC16(key) % 16384
```

槽位数定在 16384，主要是为了控制心跳消息的体积：节点在 Gossip 心跳里要携带自己负责槽位的位图，16384 个槽位只占 2KB 位图；如果扩到 65536，位图会变成 8KB，集群规模变大后带宽和内存开销都不划算。16384 也意味着集群理论上最多支持 16384 个主节点，但实际部署通常建议控制在千节点以内。

key 里如果包含 `{...}`，只对花括号之间的内容做哈希，这种写法叫 Hash Tag。`user:{1001}:profile` 和 `order:{1001}:items` 会落在同一个槽位，用来解决需要批量操作或事务的 key 无法跨节点的问题；反过来，如果大量 key 使用同一个 tag，就会把流量挤到一个节点上，造成数据倾斜。空的花括号 `{}` 不算有效 tag，会退回对整个 key 做哈希。

节点之间通过集群总线端口（默认是客户端端口加 10000）交换 Gossip 消息，维护一份节点表：节点 ID、IP、端口、负责的槽位、主从关系和健康状态。新节点用 `CLUSTER MEET` 加入，槽位没有全部被覆盖时，`cluster_state` 就不是 `ok`。

默认 `cluster-require-full-coverage` 是 `yes`，只要有一个槽没人负责，整个集群都会拒绝请求；如果业务能接受部分 key 不可用，可以改成 `no`，但要清楚这会让故障影响面变得更难预测。

## MOVED 与 ASK 的区别

客户端连到任意节点，节点发现 key 不在自己负责的槽里，会返回 `MOVED <slot> <ip>:<port>`，客户端据此刷新本地槽位映射并重试目标节点。`MOVED` 表示槽的所有权已经很明确，通常出现在扩缩容完成或主从切换之后，属于永久重定向。

`ASK` 只在槽迁移过程中出现。假设槽正在从 A 迁往 B：A 上该槽被标记为 MIGRATING，B 上标记为 IMPORTING。客户端先请求 A，如果 key 还在 A，A 正常处理；如果 key 已经迁走，A 返回 `ASK` 指向 B。客户端需要先向 B 发送 `ASKING`，再发原命令；`ASKING` 是一次性标记，让 B 受理这个还在 IMPORTING 状态的槽上的请求，而且客户端不能因为这次 `ASK` 就更新本地槽位映射，后续请求仍然先发给 A。

如果请求先落到 B，情况稍有不同：没有先发 `ASKING` 时，B 会返回 `MOVED` 指向当前槽主人 A；带上 `ASKING` 后，B 才会把这个槽当成自己的来处理，即使 key 还不存在也允许写入（迁移期间新 key 会写到目标端）。这套设计保证迁移期间每个 key 都有唯一存活的属主，代价是一次请求可能多一跳，迁移时客户端会出现少量重试和延迟抖动。

## 搭建、检查与在线迁移

Redis 5 之后 `redis-cli --cluster` 已经能覆盖常见运维操作，命令里的地址均为示例：

```bash
# 创建三主三从集群，--cluster-replicas 1 表示每个主节点配一个从
redis-cli --cluster create \
  10.0.0.11:7000 10.0.0.12:7000 10.0.0.13:7000 \
  10.0.0.14:7000 10.0.0.15:7000 10.0.0.16:7000 \
  --cluster-replicas 1

# 检查槽位覆盖、节点状态和配置一致性
redis-cli --cluster check 10.0.0.11:7000

# 从已有节点迁移 4096 个槽到新节点（节点 ID 从 cluster nodes 获取）
redis-cli --cluster reshard 10.0.0.11:7000 \
  --cluster-from <source-node-id> \
  --cluster-to <target-node-id> \
  --cluster-slots 4096 --cluster-yes

# 查看迁移过程中的状态
redis-cli -p 7000 CLUSTER NODES
redis-cli -p 7000 CLUSTER INFO
```

迁移一个槽大致分三步：先在源节点上把该槽设为 MIGRATING，在目标节点设为 IMPORTING；然后源节点用 `MIGRATE` 命令逐个把 key 搬过去。`MIGRATE` 内部对 key 做序列化，通过连接发给目标节点执行 `RESTORE`，收到成功确认后才删除源节点的 key，整个过程期间源节点和目标节点的事件循环都会被阻塞，大 key 会造成明显的延迟尖刺；源节点先用 `CLUSTER GETKEYSINSLOT` 拿到槽内的一批 key，再批量迁移。

等槽上的 key 搬空，再通过 `SETSLOT <slot> NODE <target-id>` 把新归属通知到集群所有节点，迁移状态结束。`redis-cli --cluster reshard` 会自动循环这个流程，也支持用 `--cluster-pipeline` 控制每批迁移的 key 数量；如果只是想让槽位分布更均匀，可以用 `redis-cli --cluster rebalance`。

```bash
# 手动查看一个 key 的槽位和所属节点
redis-cli -c -p 7000 CLUSTER KEYSLOT user:{1001}:profile
redis-cli -c -p 7000 CLUSTER SLOTS

# 单节点渐进遍历，避免 KEYS *
redis-cli -p 7000 --scan --pattern 'order:*' | head
redis-cli -p 7000 SCAN 0 MATCH 'order:*' COUNT 200
```

## 客户端限制与运维注意点

集群对命令有限制：多 key 的 `MGET`、`MSET`、`SUNION`、Lua 脚本和 `MULTI/EXEC` 事务，要求所有 key 必须在同一个槽，否则直接报 `CROSSSLOT`。用 Redis 做多 key 事务的代码迁到集群前，就要改造成 Hash Tag 或业务层合并。集群只支持 0 号数据库，`SELECT` 切库不可用，所有 key 平铺在一个空间里，做隔离只能靠前缀或分实例。

客户端侧，JedisCluster 和 Lettuce 都实现了 MOVED/ASK 重定向和槽位缓存，但各自的重试次数、超时和拓扑刷新策略要确认。迁移或故障转移期间槽位映射会变，如果客户端缓存不刷新或者重定向次数上限太小，就会把 `MOVED` 异常抛到业务层。Pipeline 也要注意，同一批命令如果跨槽，客户端会按槽拆分连接，不能假设一定在一个往返里。

读从节点需要在连接上发送 `READONLY`，并且接受主从异步复制带来的短暂不一致；如果业务不能接受脏读，就不要把读流量引到从节点。

重新分片与故障转移会改变请求路径，需要单独观察延迟抖动。迁移大 Key 时 `MIGRATE` 会阻塞源和目标的事件循环，扩容前先用 `--bigkeys` 或抽样扫描把大 Key 拆小，避开业务高峰，并且分批迁移；`redis-cli --cluster reshard` 的 `--cluster-pipeline` 和 `--cluster-yes` 适合脚本化，但要先在测试环境验证。

节点数也不是越多越好，Gossip 消息量随节点数增长，节点越多心跳和状态同步开销越大，实际部署一般控制在几百到一千个节点以内。故障转移由从节点在 `cluster-node-timeout`（默认 15000 毫秒）内联系不上主节点后发起，需要多数主节点投票同意；这个值设得太短会在网络抖动时误切换，太长则故障恢复变慢，需要结合机房网络质量压测后确定。`CLUSTER FAILOVER` 可以在维护窗口手动触发切换。

配置方面，`cluster-require-full-coverage`、各节点的 `maxmemory-policy` 和持久化策略要统一检查，否则某个节点先内存满了被淘汰或挂掉，影响会沿着槽位传播到整个集群。

扩容前在预发环境演练目标槽位迁移，记录 p99 延迟和重定向比例，并核对客户端拓扑刷新与重试参数。按大 Key 分布确定批次，避开高峰逐批迁移，每批完成后检查槽位归属和客户端错误，再推进后续槽位。

## 参考文档

- [Redis Docs: Scale with Redis Cluster](https://redis.io/docs/latest/operate/oss_and_stack/management/scaling/)
- [Redis Docs: Redis cluster specification](https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/)
- [Redis Docs: CLUSTER SETSLOT](https://redis.io/docs/latest/commands/cluster-setslot/)
- [Redis Docs: ASKING](https://redis.io/docs/latest/commands/asking/)
- [brandur.org: Scaling a High-traffic Rate Limiting Stack with Redis Cluster](https://www.brandur.org/redis-cluster#sharding)
