---
title: "Kafka vs Pulsar：架构与适用场景"
date: 2022-05-09 22:43:00
description: "从分区日志与计算存储分离两种架构出发，对比 Kafka 和 Pulsar 在扩缩容、多租户、分层存储、延迟消息和跨机房复制上的取舍，并给出不同规模团队的选型建议。"
categories:
  - 架构与分布式
tags:
  - Kafka
  - Pulsar
cover: /img/covers/kafka-vs-pulsar-architecture.svg
---

消息系统选型需要同时考虑存储位置、扩容动作、消费顺序和失败确认。峰值吞吐受批次、压缩、消息大小与硬件影响，没有同口径实验就不适合据此迁移。Kafka 三点一与 Pulsar 二点十的差别，可以先通过架构和故障边界比较，再用本地模型检查业务假设。

<!-- more -->

## 分区日志与计算存储分离

Kafka 的分区日志保存在 broker 本地磁盘，Leader 处理读写，其他 broker 复制日志。存储容量与服务能力绑定，新增节点需要迁移已有分区才能分担存储和热点。分区数还影响文件、复制任务和控制器元数据，扩容不能只看总磁盘容量。

Pulsar 的 broker 处理连接、路由、缓存与分发，长期消息数据由 BookKeeper 保存。一个主题分区的托管日志由多个 ledger 组成，数据按副本集合写入 Bookie。broker 不承载长期日志，不代表完全没有状态：主题所有权、缓存和客户端连接仍要迁移与恢复。

```mermaid
flowchart TB
  subgraph Kafka分区日志
    KP[生产者] --> KL[Leader broker 本地日志]
    KL --> KF[Follower broker 副本]
    KL --> KC[分区消费者]
    KZ[ZooKeeper 元数据] -.-> KL
  end
  subgraph Pulsar分离存储
    PP[生产者] --> PB[Broker 路由与缓存]
    PB --> BK[BookKeeper ledger 副本]
    BK -->|读取| PB
    PB --> PC[订阅消费者]
    PZ[ZooKeeper 元数据] -.-> PB
  end
```

新增 Bookie 主要影响新 ledger 的副本选择，旧数据不会立即均匀搬迁。broker 扩容减少了复制长期日志的需求，但主题重新分配仍会影响连接与缓存命中。两种模型都需要容量和恢复预算，计算存储分离不能直接推导为扩容没有代价。

### 元数据与存储故障分别处理

Kafka 三点一的常规部署依赖 ZooKeeper，KRaft 仍处于预览阶段，不把它当成可替换生产元数据的前提。Pulsar 同时需要处理 broker 所有权、BookKeeper 副本和元数据服务故障。组件更多会增加故障定位层次，已有团队经验也是选型成本的一部分。

## 功能差异对应运维动作

| 需求 | Kafka 3.1 | Pulsar 2.10 | 必须验收的边界 |
| --- | --- | --- | --- |
| 存储扩容 | 搬分区副本 | 增加 Bookie 供新 ledger 使用 | 旧数据均衡与峰值空间 |
| 多租户 | 命名、权限和配额组合 | tenant 与 namespace 分层策略 | 噪声邻居与资源隔离 |
| 冷数据 | 保留与外部归档 | 配置分层卸载插件 | 冷读延迟与外部存储故障 |
| 跨机房 | MirrorMaker 2 等链路 | 异步地理复制 | 复制积压与重复消费 |
| 延迟投递 | 外部调度或延迟主题 | 原生延迟投递 | 订阅类型与积压配额 |
| 消费伸缩 | 分区分配与重平衡 | 按订阅方式分发 | 顺序、重投和幂等 |

Pulsar 的多租户策略方便划定权限、保留和配额，但共享 broker、Bookie 与磁盘仍可能产生竞争。大量小主题也会增加 ledger、游标和元数据，不能把单主题开销较小解释成主题数量没有上限。隔离需要同时观察服务线程、存储和租户流量。

延迟消息在二点十应结合共享订阅验证，不把它推广成所有订阅均有同样行为。长时间未到期的消息可能保留旧 ledger，并影响积压配额和清理。延迟投递与失败重试的用途不同，过期淘汰也不等于业务已执行，超时关闭订单仍需要幂等状态检查。

跨机房复制都是另一条异步链路，不能用单集群副本确认代替灾备承诺。复制落后时切换读写，可能遇到缺失、重复和不同顺序。流处理、连接器和已有运维工具能减少集成成本，但需要核对实际使用的连接器，而非只比较功能清单长度。

## 确认、顺序与订阅语义

Kafka 的全部确认受当前同步集合和最小同步副本数约束，三副本与最小二副本需要一起规划。Pulsar 区分副本集合、写入副本数和确认副本数，默认配置为二、二、二；跨故障域设计可以评估三、三、二，但要确认副本放置与存储同步行为。

确认超时具有歧义：消息可能已经保存，客户端却没有收到回复。幂等生产减少部分重复写入，无法直接保证外部数据库副作用只执行一次。消费端提交位点或确认消息前后崩溃，都需要明确重投与业务去重边界，不能把系统的事务能力套到所有下游操作。

### 顺序必须落到具体范围

Kafka 组内同一分区由一个消费者负责，顺序范围是分区，增加分区可能改变按键路由。Pulsar 独占与故障转移订阅适合有序读取，共享订阅适合并行分发但不保证同样顺序。按键共享需要稳定键，并关闭普通批次或采用按键批次，否则分发粒度会偏离预期。

重投可能让已经处理过的消息再次出现，按键顺序也需要考虑失败后的重投策略。严格的业务顺序通常要检查业务版本、重复编号和状态转换，而非只依赖消费者收到的顺序。消费者增加后处理更快，不代表每个键的顺序和外部副作用仍然正确。

broker 失效与存储副本失效需要不同恢复动作。前者涉及客户端重新连接、主题所有权和缓存重建，后者涉及副本补齐与日志可读范围。分离架构可以避免某些服务迁移复制全部数据，但如果元数据服务或足够多存储副本不可用，新 broker 也无法凭空恢复消息。

跨机房双向写入还需要定义同业务键的合并规则。异步复制可以搬运消息，不能自动决定哪个事件版本有效，也不能建立全局顺序。切换后同时出现旧事件与新事件，应由稳定业务编号和版本约束处理，避免把复制完成误解为业务冲突已经消失。

长延迟消息与离线订阅会增加保留范围，存储成本与活跃消费吞吐并不成正比。评估时需要固定保留时间、积压上限和冷读场景，不能拿短期限、无积压的测试结果推断长期运行成本。超过配额时拒绝写入还是淘汰旧数据，也必须与业务要求一致。

## 本地模型检查故障与重复

实验不启动 Kafka、Pulsar 或 BookKeeper，只枚举三副本中失效节点数量。假设剩余 Kafka 副本都在同步集合，Pulsar 写集合固定为三个节点且确认要求二。模型忽略网络分区、选主、存储同步与恢复，输出仅用于检查确认阈值的组合关系。

```python
from itertools import combinations

nodes = {1, 2, 3}
for failed_count in range(4):
    states = list(combinations(sorted(nodes), failed_count))
    kafka_ok = sum(len(nodes - set(state)) >= 2 for state in states)
    pulsar_ok = sum(len(nodes - set(state)) >= 2 for state in states)
    print("model failed", failed_count, "states", len(states),
          "kafka_write", kafka_ok, "pulsar_ack", pulsar_ok)

replayed_events = [("event-1", 10), ("event-2", 20), ("event-1", 10)]
naive = sum(amount for _, amount in replayed_events)
seen = set()
deduplicated = 0
for event_id, amount in replayed_events:
    if event_id not in seen:
        deduplicated += amount
        seen.add(event_id)
assert naive == 40 and deduplicated == 30
print("model naive_amount", naive, "deduplicated_amount", deduplicated)
```

本地模型实际输出为：

```text
model failed 0 states 1 kafka_write 1 pulsar_ack 1
model failed 1 states 3 kafka_write 3 pulsar_ack 3
model failed 2 states 3 kafka_write 0 pulsar_ack 0
model failed 3 states 1 kafka_write 0 pulsar_ack 0
model naive_amount 40 deduplicated_amount 30
```

相同确认阈值产生相同组合计数，不能证明两套系统故障恢复行为相同。内存集合去重只是业务模型，进程重启后会丢失；真实消费需要把去重记录与业务更新放在可靠事务边界内。实验没有吞吐和延迟测量，也没有证明跨机房零丢失。

## 选型与迁移的退出条件

现有 Kafka 流处理链路和运维能力可以降低继续使用的成本。多租户策略、原生延迟投递或独立存储扩容若是硬需求，才值得评估 Pulsar 增加的组件。较小团队应优先考虑故障定位与恢复能力，不能仅因为功能更多就承担两套系统的长期维护。

迁移需要稳定业务事件编号，Kafka 位点与 Pulsar 消息位置不能直接互换。全量转发与增量衔接要定义截止位置、重复处理和顺序范围，双写期间任一链路失败都要补偿。两个系统总消息数相同，也可能隐藏漏消息与重复消息互相抵消。

### 回滚要保留消费检查点

切换前在影子链路验证关键键顺序、重投和业务结果，保留旧主题与消费检查点。回滚不仅是改连接地址，还需要确定新链路已产生哪些副作用，避免重新执行。暂停入口、追平旧链路或按事件编号补偿，应与业务可接受的中断窗口共同设计。

最终验收应包含节点故障、存储掉盘、消费者离线和复制积压，记录恢复动作与可接受的数据范围。各项功能需求分别对应迁移动作、恢复预算与退出条件，再据服务级验证结果评估选型。

## 参考文档

- [Apache Kafka 3.1 Documentation — Design: Replication](https://kafka.apache.org/31/design/design/#replication)
- [Apache Pulsar 2.10 — Architecture Overview](https://pulsar.apache.org/docs/2.10.x/concepts-architecture-overview/)
- [Apache Pulsar 2.10 — Messaging](https://pulsar.apache.org/docs/2.10.x/concepts-messaging/)
- [StreamNative Blog — A Guide to Apache Pulsar: Compare Features and Architecture to Apache Kafka](https://streamnative.io/blog/guide-apache-pulsar-compare-features-architecture-to-apache-kafka)
- [Digitalis Blog — Apache Kafka vs Apache Pulsar](https://digitalis.io/post/apache-kafka-vs-apache-pulsar)
