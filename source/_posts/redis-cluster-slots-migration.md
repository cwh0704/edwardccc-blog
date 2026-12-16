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

给测试环境一套三主三从的 Redis Cluster 扩容时，执行完 reshard，业务日志里开始零星出现 `MOVED` 和 `ASK` 重定向，个别请求耗时从 1ms 抖到几十毫秒。集群本身没有报错，新增节点也正常加入了，但这次操作让我意识到：槽位迁移不是“搬完就结束”，迁移期间的请求路径、客户端行为和运维窗口都要重新理解一遍。

<!-- more -->

## 16384 个槽位与 key 路由

Redis Cluster 把整个键空间划分为 16384 个哈希槽，每个主节点负责一部分槽位。计算方式是对 key 做 CRC16，再对 16384 取模：

```text
slot = CRC16(key) % 16384
```

key 里如果包含 `{...}`，只对花括号之间的内容做哈希，这就是 Hash Tag。`user:{1001}:profile` 和 `order:{1001}:items` 会落在同一个槽位，用来解决需要批量操作或事务的 key 无法跨节点的问题；反过来，如果大量 key 使用同一个 tag，就会把流量挤到一个节点上，造成数据倾斜。

每个节点都会通过集群总线端口（默认是客户端端口加 10000）和其他节点交换 Gossip 消息，维护一份节点表：节点 ID、IP、端口、负责的槽位、的主从关系和健康状态。节点之间用 `CLUSTER MEET` 握手，槽位没有全部被覆盖时，`cluster_state` 就不是 `ok`。默认 `cluster-require-full-coverage=yes`，只要有一个槽没人负责，整个集群都会拒绝请求，可用性换一致性；如果业务能接受部分 key 不可用，可以改成 `no`。

## MOVED 与 ASK 的区别

客户端连到任意节点，节点发现 key 不在自己负责的槽里，会返回 `MOVED <slot> <ip>:<port>`，客户端据此刷新本地槽位映射并重试目标节点。`MOVED` 表示槽的所有权已经很明确，通常出现在扩缩容完成或主从切换之后，属于永久重定向。

`ASK` 只在槽迁移过程中出现。假设槽正在从 A 迁往 B：A 上该槽被标记为 MIGRATING，B 上标记为 IMPORTING。客户端请求 A：如果 key 已经迁走，A 返回 `ASK` 指向 B，客户端需要先向 B 发送 `ASKING`，再发原命令，B 才会受理这个不在自己槽映射里的 key；如果 key 还没迁走，A 正常处理，不重定向。如果请求先落到 B，B 发现槽还在 A，也会告诉客户端去 A。这个设计保证了迁移期间每个 key 都能找到唯一存活的副本，但代价是一次请求可能多一跳，客户端并发重试也会增加。

## 搭建、检查与在线迁移

Redis 5 之后 `redis-cli --cluster` 已经能覆盖常见运维操作。下面都是示例地址：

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

迁移一个槽大致分三步：先把源节点上该槽设为 MIGRATING，目标节点设为 IMPORTING；然后源节点用 `MIGRATE` 命令逐个把 key 搬过去，每搬一个 key 都是一次同步阻塞操作，两边要把 key 序列化、传输、写入，源节点确认后再删除；最后槽上 key 搬空，通过 `SETSLOT <slot> NODE <target-id>` 把新归属通知到集群所有节点，迁移状态结束。`redis-cli --cluster reshard` 会自动循环这个过程。

```bash
# 手动查看一个 key 的槽位和所属节点
redis-cli -c -p 7000 CLUSTER KEYSLOT user:{1001}:profile
redis-cli -c -p 7000 CLUSTER SLOTS

# 单节点执行 SCAN，集群里避免 KEYS *
redis-cli -p 7000 --scan --pattern 'order:*' --count 200 | head
```

## 客户端与运维上的边界

集群对命令有限制：多 key 的 `MGET`、`MSET`、`SUNION`、Lua 脚本和 `MULTI/EXEC` 事务，要求所有 key 必须在同一个槽，否则直接报 `CROSSSLOT`。这意味着用 Redis 做多 key 事务的代码迁到集群前就要改造成 Hash Tag 或业务层合并。集群只支持 0 号数据库，`SELECT` 切库不可用，所有 key 平铺在一个空间里，做隔离只能靠前缀或分实例。

客户端侧，JedisCluster 和 Lettuce 都实现了 MOVED/ASK 重定向和槽位缓存，但各自的重试次数、超时和拓扑刷新策略要确认。迁移或故障转移期间槽位映射会变，如果客户端缓存不刷新或者重定向次数上限太小，就会把 `MOVED` 异常抛到业务层。Pipeline 也要注意，同一批命令如果跨槽，客户端会按槽拆分连接，不能假设一定在一个往返里。读从节点需要在连接上发送 `READONLY`，并且接受主从异步带来的短暂不一致。

运维上最大的问题是重新分片和故障转移的抖动。迁移大 Key 时 `MIGRATE` 会阻塞源和目标的事件循环，表现为同节点其他请求的延迟尖刺；所以扩容前先用 `--bigkeys` 或 `redis-cli --cluster` 的进度观察，把大 Key 拆小、避开业务高峰执行，并且一小批一小批地搬。节点数也不是越多越好，Gossip 消息量随节点数增长，主节点之间还要频繁心跳，仓库上一般建议控制在几百个节点以内。故障转移靠主节点多数派投票，`cluster-node-timeout` 设得太短会在网络抖动时误切换，太长则故障恢复变慢，需要结合机房网络质量压测后确定。最后，`cluster-require-full-coverage`、各节点的 `maxmemory-policy` 和持久化配置要统一检查，否则某个节点先内存满了被淘汰或挂掉，影响会沿着槽位传播到整个集群。
