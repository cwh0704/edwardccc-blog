---
title: "Kafka 集群运维：分区重分配与副本同步"
date: 2021-05-20 12:15:00
description: "给 Kafka 集群加完 broker 发现磁盘占用不变，因为分区不会自动迁移。梳理副本分配、Leader 选举与 ISR 机制，给出扩容缩容时生成并执行分区重分配计划的步骤与限速、校验要点。"
categories:
  - 大数据
tags:
  - Kafka
  - 运维
cover: /img/covers/kafka-cluster-partition-reassignment.svg
---

集群加了新 broker，观察了一周磁盘水位还是老样子，新节点几乎没流量。原因是 Kafka 不会自动把现有分区迁移到新节点，分区的副本分布只在创建 Topic 时决定，之后要扩容必须手动生成并执行分区重分配计划。这个过程涉及副本复制、Leader 切换和 ISR 波动，做得不对会直接影响线上写入。

<!-- more -->

## 副本分布、Leader 与 ISR

每个 Topic 被切成若干分区，每个分区有一个 Leader 和若干个 Follower，副本数由 `replication.factor` 决定。生产者和消费者只和 Leader 交互，Follower 主动从 Leader 拉消息。创建 Topic 时由 Controller 负责分配副本，遵循机架感知策略（配置了 `broker.rack` 时）尽量把同一分区的副本放在不同机架，副本列表里的第一个副本默认是 Preferred Leader。

Follower 追赶上 Leader 后会被放进 ISR（In-Sync Replicas）。判断是否“追上”主要看 `replica.lag.time.max.ms`（常见配置为 30 秒）：Follower 超过这个时间没有发起拉取或者没有追到 Leader 的日志末端，就会被移出 ISR。Leader 故障时，Controller 从 ISR 中选一个副本成为新 Leader；如果 ISR 为空，只能看 `unclean.leader.election.enable`：设为 true 允许落后副本当 Leader，牺牲一致性换可用性，生产上一般保持 false，宁可等待分区恢复。

Preferred Leader 失效后恢复，不会自动变回 Leader，除非开启 `auto.leader.rebalance.enable`（默认开启，但只在 Leader 分布不均衡程度超过阈值时触发，检查间隔默认 300 秒），或者手动执行 Leader 选举。因此扩容后即使迁移了副本，也要确认 Leader 是否已经分散到新节点上。

## 扩容与分区重分配步骤

操作前先明确目标：是把指定 Topic 的副本平均迁到新 broker 列表，还是减少某些 broker 上的副本。标准流程是生成计划、限速执行、验证结果、必要时做 Leader 均衡。

```bash
# 1) 准备要迁移的 Topic 列表
cat > topics-to-move.json <<'EOF'
{"topics": [{"topic": "order-events"}, {"topic": "payment-events"}],
 "version": 1}
EOF

# 2) 生成重分配计划：目标 broker 为 1,2,3
kafka-reassign-partitions.sh \
  --zookeeper 127.0.0.1:2181 \
  --topics-to-move-json-file topics-to-move.json \
  --broker-list "1,2,3" \
  --generate > reassign-output.json

# 输出包含 Current partition replica assignment 与 Proposed partition reassignment configuration
# 把 Proposed 部分单独保存为 reassign-plan.json，再执行：

# 3) 限速执行（每个 broker 约 50MB/s）
kafka-reassign-partitions.sh \
  --zookeeper 127.0.0.1:2181 \
  --reassignment-json-file reassign-plan.json \
  --throttle 52428800 \
  --execute

# 4) 反复验证，直到所有分区迁移完成且 ISR 正常
kafka-reassign-partitions.sh \
  --zookeeper 127.0.0.1:2181 \
  --reassignment-json-file reassign-plan.json \
  --verify
```

执行时建议分批进行：先迁移少量分区观察网络、磁盘和 produce 延迟，再逐步扩大范围。迁移的本质是让目标副本从 Leader 拉取完整数据，期间会占用网络带宽和磁盘 IO；同时分区 Leader 和 ISR 都可能变化。执行完成后别忘了移除限速配置（旧版本工具可能需要手动把 `leader.replication.throttled.rate` 和 `follower.replication.throttled.rate` 设回较大值或删除），否则后续复制会一直被限速。

## 缩容与副本调整

下线 broker 的步骤和扩容相反：先用 `kafka-reassign-partitions.sh` 的 `--generate` 或手动编写 JSON，把该 broker 上的所有分区副本迁移到剩余 broker，验证没有分区落在这台机器上，再停止进程。直接杀掉 broker 而不迁移，会让它负责的每个分区长期处于 Under-Replicated 状态，ISR 持续收缩，等不可用时间过长还会触发 Leader 切换和冗余丢失。

同一个工具也可以调整副本数：在 JSON 里为目标分区列出更多或更少的 broker。增加副本会带来额外的复制流量和磁盘占用；减少副本前要确认剩余的副本数大于 `min.insync.replicas`，否则 `acks=all` 的生产者会因为 ISR 大小不足而报错。对于设置了 `min.insync.replicas=2`、副本数为 3 的 Topic，任何时刻最多允许一个副本离线，滚动运维时要特别注意。

## 监控与常见故障排查

```bash
# 查看 Topic 各分区的 Leader、ISR 和副本分布
kafka-topics.sh --bootstrap-server 127.0.0.1:9092 --describe --topic order-events

# 查看所有未同步的分区
kafka-topics.sh --zookeeper 127.0.0.1:2181 --describe --under-replicated-partitions

# 手动触发 Preferred Leader 选举，让副本分布与流量更均衡
kafka-leader-election.sh --bootstrap-server 127.0.0.1:9092 \
  --election-type preferred --all-topic-partitions
```

扩容或迁移过程中最值得盯的指标是 UnderReplicatedPartitions、OfflinePartitionsCount、ISR 收缩事件、请求 p99 延迟和磁盘使用率。如果 ISR 频繁收缩，先看 broker 磁盘是否被迁移流量打满、Follower 拉取线程（`num.replica.fetchers`）是否不足，而不是继续提高迁移并发。另外 `replica.fetch.max.bytes`、`replica.lag.time.max.ms` 这些参数决定了副本同步的行为，调整时要结合单条消息大小和网络抖动情况，不要照搬示例值。

分区重分配没有回滚按钮，迁移前想清楚目标分布，执行中控制速率，完成后校验均衡和 ISR，基本可以避免大部分事故。
