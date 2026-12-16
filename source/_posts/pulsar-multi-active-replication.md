---
title: "Pulsar 多活架构：跨机房复制与故障切换"
date: 2022-04-20 20:50:00
description: "梳理 Pulsar 基于命名空间的多集群异步复制、订阅状态同步与双活写入冲突，结合配置示例说明故障切换时的消息顺序、去重与未复制消息丢失边界。"
categories:
  - 架构与分布式
tags:
  - Pulsar
  - 多活
cover: /img/covers/pulsar-multi-active-replication.svg
---

两个机房的 Pulsar 集群加入同一个命名空间的集群列表后，本地写入的消息很快会出现在对端，看起来多活已经“通了”。但真正到故障切换时会发现，问题远不止复制通不通：订阅位点是否同步、复制延迟窗口内会丢多少消息、两边同时写入同一订单事件如何合并、切换后消费者从哪里续读。Pulsar 的跨机房复制是内建的，但默认是**异步复制**，这决定了多活方案必须围绕 RPO、幂等和顺序边界来设计。

<!-- more -->

## 跨集群复制的工作方式

Pulsar 的副本机制分两层。单集群内部，topic 分区的消息写入 BookKeeper 的 ledger，按 write quorum 和 ack quorum 保证持久性；broker 默认的 ensemble、write quorum、ack quorum 都是 2（即 2/2/2），三可用区生产环境通常按 3/3/2 规划，避免任意一个 Bookie 故障影响写入。跨集群时，topic 所在的 namespace 可以配置多个集群，broker 会为每个远端集群维护一个复制游标，把本地写入的 entry 通过 broker 间的持久化复制 producer 异步推送到对端，写入对端的同名 topic。复制只发生在 namespace 的集群列表内，且消息带有复制来源标记，对端不会再把消息回传形成环路。

这条链路有几个直接推论：

- 写入成功的确认只代表本集群持久化，不等待远端确认，故障时最后一个复制窗口内的消息会丢；窗口大小取决于跨机房 RTT、复制吞吐和 backlog。
- 单集群内分区有序，但两个集群之间是异步并行流，跨集群没有全局顺序；如果两边同时写同一个 key，合并后顺序不确定。
- 跨机房的保留策略必须覆盖最长故障时长，否则复制落后超过 retention 后，源端已删除的 segment 无法补发；backlog quota 触发时还可能拒绝新写入，复制延迟会把问题传导到生产端。
- 默认情况下复制的是 topic 数据，不是订阅状态。每个集群的订阅、游标和 ack 都是本地独立的，同名订阅在两个集群里是两套游标，这一点在消费者切换时最容易出问题。

## 集群与命名空间配置

每个集群有独立的 BookKeeper 和元数据存储，通过 cluster 注册的 broker URL 互相发现。先创建并注册集群，再把租户和命名空间绑定到多个集群：

```bash
# 在元数据中登记两个集群的 broker 地址（示例地址）
bin/pulsar-admin clusters create cluster-a \
  --url http://10.0.1.11:8080 --broker-url pulsar://10.0.1.11:6650
bin/pulsar-admin clusters create cluster-b \
  --url http://10.0.2.11:8080 --broker-url pulsar://10.0.2.11:6650

# 租户允许使用两个集群，命名空间加入复制列表
bin/pulsar-admin tenants create trade --allowed-clusters cluster-a,cluster-b
bin/pulsar-admin namespaces create trade/orders --clusters cluster-a,cluster-b
bin/pulsar-admin namespaces set-retention trade/orders --size 50G --time 7d
bin/pulsar-admin namespaces set-deduplication trade/orders --enable

# 查看或调整命名空间的复制集群列表
bin/pulsar-admin namespaces set-clusters trade/orders --clusters cluster-a,cluster-b
bin/pulsar-admin namespaces get-clusters trade/orders
```

broker 侧可以调整每个 broker 到远端的复制连接数和队列大小：

```properties
# conf/broker.conf（示例）
# 每个 broker 到远端集群 broker 的连接数，默认 16，高延迟链路可适当增大
replicationConnectionsPerBroker=16
# 复制端 producer 队列大小，默认 1000
replicationProducerQueueSize=1000
# 消息去重开关：broker 默认关闭，也可以在 namespace 级别单独开启
brokerDeduplicationEnabled=true
```

给已有命名空间追加集群时，复制是从加入集群列表那一刻开始的，旧集群里已有的历史消息不会自动复制过去。需要补历史时，要在变更前为目标集群预建复制订阅 `pulsar.repl.<cluster>` 并指定最早位置，让复制游标从最早消息开始追赶；操作前要评估保留范围、复制带宽和对端磁盘容量，避免把大量历史消息重新复制一遍或漏掉一段历史。反过来，从命名空间移除集群也会影响已有 topic 的生命周期，变更前同样要确认数据是否需要保留。

## 订阅状态与消费者切换

消费者连接到任意一个集群都可以订阅同名 topic，因为 topic 在每个集群都有副本。但默认情况下，每个集群的订阅游标各自独立推进：消费者在 cluster-a 消费到某位置，切到 cluster-b 后，如果没有做额外同步，就会从 cluster-b 自己的游标继续，要么重复消费，要么因为游标落后而产生延迟。

Pulsar 在 2.x 提供了 replicated subscription 能力，通过内部复制 topic 同步订阅进度。broker 端 `enableReplicatedSubscriptions` 默认已经是 `true`，客户端创建消费者时用 `.replicateSubscriptionState(true)` 显式开启。它有几个必须提前了解的边界：

- 需要双向 geo-replication，单向复制配置下不可用；
- 同步的是订阅的 mark-delete 位点（基线游标），单个消息的乱序 ack 不会同步，故障切换后这些消息可能被重投；
- 快照是周期性生成的（默认间隔 1000 毫秒），切换瞬间仍可能产生少量重复；
- 如果两个集群同时有消费者活跃在同一个复制订阅上，两边都会处理消息，产生大量重复，甚至部分消息只在一边处理，所以它只适合单边消费、故障时切换的场景；
- 延迟消息会阻塞 mark-delete 位点前进，进而拖慢订阅状态复制。

故障切换时，常用做法是先切生产者与消费者的服务地址（DNS、负载均衡或应用内集群路由），再按时间点或业务位点重置游标，让新集群从故障前某个安全点重放，由幂等消费吸收重复。下面的客户端示例展示消费端按业务位点重放的方式：

```java
// 切换到 cluster-b 后，把订阅游标回退到故障前 1 分钟重放
// seek 是订阅级操作，会影响该订阅下所有消费者，需配合幂等表
PulsarClient client = PulsarClient.builder()
        .serviceUrl("pulsar://cluster-b.example.com:6650")
        .build();

Consumer<byte[]> consumer = client.newConsumer()
        .topic("persistent://trade/orders/order-events")
        .subscriptionName("order-dwd")
        .subscriptionType(SubscriptionType.Shared)
        .subscribe();

consumer.seek(System.currentTimeMillis() - 60_000L);
```

如果时间点不精确，用 `pulsar-admin topics reset-cursor` 按订阅和消息位点重置也可以；无论哪种方式，都要注意保留策略已经删掉的消息无法重放，重放起点不能早于目标集群最早可读位置。

## 双活写入的顺序、去重与切换流程

“多活”不等于两边随意写同一个业务实体。比较稳妥的约束是：

1. **优先单写归属**：按业务键把写流量路由到 home 集群（单元化），另一集群承接读、灾备接管或独立业务；只有故障时才对同一批 key 切写。
2. **双写必须带版本**：同一订单事件带 `version` 或 `updated_at` 与业务唯一键，消费端按版本覆盖、忽略旧版本，不依赖到达顺序。
3. **去重范围看清楚**：broker 去重按 `producerName + sequenceId` 生效，依赖显式且稳定的 `producerName`，producer 重试时要复用同一 `sequenceId`；broker 默认关闭去重，需要在 broker 或 namespace 级别开启，Java 客户端还应把 `sendTimeout` 设为 0，避免超时后放弃重试导致序号断档。它只在单个 topic、单个集群内有效，双活两边各起一个 producer 时，跨集群并不会互相去重；换 `producerName` 等于换了一套去重标识，生产端要固定命名，消费端仍要做业务幂等。
4. **故障恢复不要立刻切回**：先确认两个集群复制追平，核对缺口，再恢复原集群写入，否则故障期间在新集群写入的新事件可能与原集群尚未复制过来的旧事件交错，导致版本回退或重复。

一个可执行的切换顺序是：确认对端存储与副本健康 -> 暂停或切换写入口 -> 调整生产者和消费者的服务地址 -> 消费者按安全时间点 seek 或重置游标并幂等追数 -> 观察复制延迟和 backlog -> 原集群恢复后只做复制追平，核对缺口再评估回切。

## 边界与坑点

- **RPO 无法为零**：内建复制是异步的，若业务不能容忍窗口丢失，需要双写并等待双方确认，或使用跨机房同步复制方案并接受延迟代价；两者都要在业务层做对账补偿。
- **分区内有序的范围**：Pulsar 只保证单集群单分区内有序。双活下即使使用相同 key 分区，两个集群各自产生的消息也没有因果顺序，消费端不能假设“后写的必然后到”。
- **订阅类型的选择**：`Shared` 订阅便于水平扩展和灾备接管，但单 key 的多条消息可能被不同消费者并发处理；需要按键顺序时用 `Key_Shared` 或 `Failover`，并明确切换时消费者组如何交接。`Key_Shared` 下 producer 需要设置 key，批量发送时还要保证同一 key 落在同一批次，否则容易破坏顺序。
- **保留与复制延迟监控**：监控每个远端集群的复制 backlog、复制速率和存储水位，retention 一旦小于故障窗口就会永久丢失未复制的数据；订阅复制本身也依赖周期性快照，故障期间对端离线会导致这段时间的快照缺失，恢复后不会自动补上缺失期间的位点更新，必要时仍需手动重置游标。
- **多活不是配完 namespace 就结束**：需要持续演练切换、定期对账，并确认 producer 去重、消费幂等、版本合并这些应用侧约束在故障路径上同样生效。

## 参考文档

- [Apache Pulsar 2.10 — Geo Replication](https://pulsar.apache.org/docs/2.10.x/concepts-replication/)
- [Apache Pulsar 2.10 — Pulsar Geo-Replication](https://pulsar.apache.org/docs/2.10.x/administration-geo/)
- [Apache Pulsar 2.10 — Message Deduplication](https://pulsar.apache.org/docs/2.10.x/cookbooks-deduplication/)
- [Apache Pulsar 2.10 — Managing Namespaces](https://pulsar.apache.org/docs/2.10.x/admin-api-namespaces/)
- [StreamNative Blog — What's New in Apache Pulsar 2.10](https://streamnative.io/blog/new-apache-pulsar-2-10)
