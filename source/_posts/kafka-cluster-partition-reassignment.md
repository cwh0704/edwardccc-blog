---
title: "Kafka 集群运维：分区重分配与副本同步"
date: 2021-05-20 12:15:00
description: "给 Kafka 集群加完 broker 后新节点几乎没有流量，因为分区不会自动迁移。梳理副本分配、Leader 选举与 ISR 机制，给出扩容缩容时生成、执行分区重分配计划的步骤与限速、校验要点。"
categories:
  - 大数据
tags:
  - Kafka
  - 运维
cover: /img/covers/kafka-cluster-partition-reassignment.svg
---

给集群加了新 broker 后，磁盘水位还是老样子，新节点几乎没流量。原因是 Kafka 不会自动把现有分区迁移到新节点：分区的副本分布只在创建 Topic 或显式重分配时决定，扩容必须手动生成并执行分区重分配计划。这个过程涉及副本复制、Leader 切换和 ISR 波动，做得不对会直接影响线上写入。

<!-- more -->

## 副本分布、Leader 与 ISR

每个 Topic 被切成若干分区，每个分区有一个 Leader 和若干 Follower，副本数由 Topic 的 replication factor 决定。生产者和消费者只和 Leader 交互，Follower 主动向 Leader 拉取消息。创建 Topic 时由 Controller 按机架感知策略（配置了 `broker.rack` 时）尽量把同一分区的副本分散到不同机架，副本列表里的第一个副本是 Preferred Leader，正常情况下 Controller 会尽量让它当 Leader。

Follower 持续拉取并追平 Leader 的日志末端后会被放进 ISR（In-Sync Replicas）。Leader 判断 Follower 是否“跟上”看 `replica.lag.time.max.ms`（默认 30000，即 30 秒）：如果 Follower 超过这个时间没有发起拉取，或者没有追到 Leader 的日志末端，就会被移出 ISR。`replica.fetch.wait.max.ms` 要设置得比 `replica.lag.time.max.ms` 小，否则低流量 Topic 的 Follower 容易因为长轮询等待被误判为落后。

Leader 故障时，Controller 从 ISR 中选一个副本成为新 Leader。如果 ISR 已经为空，就要看 `unclean.leader.election.enable`：设为 true 允许不同步的副本当 Leader，牺牲一致性换可用性；默认是 false，宁可等待分区恢复。与之相关的是生产端的 `acks=all` 和 Topic 级 `min.insync.replicas`：只有至少这么多副本在 ISR 里，`acks=all` 写入才会成功。`min.insync.replicas` 默认只有 1，副本数为 3 时通常显式设为 2，这样允许一个副本离线仍可写入；如果 ISR 降到 1，`acks=all` 的写入会直接报 `NotEnoughReplicas` 错误，不会悄悄降级。

Preferred Leader 失效后恢复，不会立刻自动变回 Leader。`auto.leader.rebalance.enable` 默认开启，后台检查周期由 `leader.imbalance.check.interval.seconds` 控制（默认 300 秒），只有当每个 broker 的 Leader 不均衡比例超过 `leader.imbalance.per.broker.percentage`（默认 10%）时才会触发 Leader 向 Preferred 副本迁移。所以扩容迁移完副本后，还要确认 Leader 是否已经分散到新节点上，需要时可以手动触发 Preferred Leader 选举。

## 扩容与分区重分配步骤

操作前先明确目标：是把指定 Topic 的副本平均迁到新的 broker 列表，还是调整某些分区的副本数。标准流程是生成计划、保存回滚方案、限速执行、持续验证、必要时均衡 Leader。

Kafka 2.6 起 `kafka-reassign-partitions.sh` 支持 `--bootstrap-server`，`--zookeeper` 被标记为弃用；这里以 `--bootstrap-server` 为例，更早的 2.x 工具把参数换成 `--zookeeper 127.0.0.1:2181` 即可。

```bash
# 1) 列出要迁移的 Topic
cat > topics-to-move.json <<'EOF'
{"topics": [{"topic": "order-events"}, {"topic": "payment-events"}],
 "version": 1}
EOF

# 2) 生成计划：目标 broker 为 1,2,3，输出重定向到文件
kafka-reassign-partitions.sh \
  --bootstrap-server 127.0.0.1:9092 \
  --topics-to-move-json-file topics-to-move.json \
  --broker-list "1,2,3" \
  --generate > reassign-output.txt

# 输出里包含 Current partition replica assignment 和
# Proposed partition reassignment configuration 两段 JSON；
# Current 那段留作回滚计划，Proposed 那段单独保存为 reassign-plan.json

# 3) 限速执行：每个 broker 约 50MB/s（单位是 bytes/s）
kafka-reassign-partitions.sh \
  --bootstrap-server 127.0.0.1:9092 \
  --reassignment-json-file reassign-plan.json \
  --throttle 52428800 \
  --execute

# 4) 反复验证，直到所有分区迁移完成；完成后工具会自动清除限速
kafka-reassign-partitions.sh \
  --bootstrap-server 127.0.0.1:9092 \
  --reassignment-json-file reassign-plan.json \
  --verify
```

执行时建议分批进行：先迁移少量分区观察网络、磁盘和 produce 延迟，再逐步扩大范围。迁移做的是让新副本从 Leader 拉取完整数据，期间会占用网络带宽和磁盘 IO，分区的 Leader 和 ISR 也可能变化。限速值不能低于集群正常的写入速率，如果 `throttle` 小于 Broker 的 BytesInPerSec，新副本永远追不上 Leader，迁移会卡住；可以通过 FetcherLagMetrics 的 ConsumerLag 指标观察 lag 是否持续下降。迁移进行中想调整速率，可以用 `--additional` 带上同一份重分配 JSON 再执行一次 `--execute` 并指定新的 `--throttle`。需要中止时使用 `--cancel`（同样是 2.6 起提供的参数）。

验证完成后工具会清除 `--throttle` 设置的限速；如果中途取消、使用了 `--preserve-throttle`，或者走的是旧版 ZooKeeper 命令路径，记得用 `kafka-configs.sh` 检查 broker 上是否残留 `leader.replication.throttled.rate`、`follower.replication.throttled.rate` 以及 Topic 上的 `leader.replication.throttled.replicas`、`follower.replication.throttled.replicas`，否则后续正常复制会一直被限速。生成计划时输出里的 Current 段不要丢，迁移失败或结果不符合预期时，可以把它保存成 JSON 再用同一工具执行，退回原来的副本分布。

## 缩容与副本调整

下线 broker 的步骤和扩容相反：先列出该 broker 上所有分区所在的 Topic，用 `--generate` 或手写 JSON 把这些分区的副本迁移到剩余 broker，验证这台机器上不再有副本，再停止进程。Kafka 默认开启 `controlled.shutdown.enable`，正常停止时会先把该 broker 上的 Leader 主动交给其他副本；但如果副本没有提前迁走，剩余副本的数量会少于原副本因子，集群会一直处于 under-replicated 状态，冗余能力下降。直接杀掉 broker 而不迁移，它持有的每个副本会在停止拉取超过 `replica.lag.time.max.ms` 后被移出 ISR，若它是 Leader 会触发 Leader 切换；如果副本因子本来就是 1，分区直接不可用，副本因子为 3 而 `min.insync.replicas=2` 时虽然还能写，但再坏一个副本就会影响可用性。

同一个工具也能调整副本数。手写重分配计划时，`replicas` 列的是该分区的完整副本集合，不是增量，`log_dirs` 与 `replicas` 一一对应，不指定具体磁盘就写 `"any"`：

```json
{
  "version": 1,
  "partitions": [
    {
      "topic": "order-events",
      "partition": 0,
      "replicas": [4, 5, 6],
      "log_dirs": ["any", "any", "any"]
    }
  ]
}
```

增加副本会带来额外的复制流量和磁盘占用；减少副本时，数量不能低于 `min.insync.replicas`，否则所有副本都在线时 `acks=all` 也会因为 ISR 不足而失败。即使不失败，也要留出容错余量：`min.insync.replicas=2` 配合 2 个副本意味着不能再容忍任何副本离线，配合 3 个副本才能容忍一个副本故障。滚动运维时这一点比工具命令本身更容易被忽略。

## ISR 收缩与限速残留

```bash
# 查看 Topic 各分区的 Leader、ISR 和副本分布
kafka-topics.sh --bootstrap-server 127.0.0.1:9092 --describe --topic order-events

# 查看所有未同步的分区（老版本工具不支持 bootstrap-server 时换回 --zookeeper）
kafka-topics.sh --bootstrap-server 127.0.0.1:9092 \
  --describe --under-replicated-partitions

# 查看 broker 上的动态配置，确认没有残留的限速项
kafka-configs.sh --bootstrap-server 127.0.0.1:9092 \
  --describe --entity-type brokers --entity-name 1

# 手动触发 Preferred Leader 选举，让 Leader 分布重新均衡
kafka-leader-election.sh --bootstrap-server 127.0.0.1:9092 \
  --election-type preferred --all-topic-partitions
```

迁移过程中最值得盯的指标是 UnderReplicatedPartitions（`kafka.server:type=ReplicaManager,name=UnderReplicatedPartitions`）、OfflinePartitionsCount、ISR 收缩事件、请求 p99 延迟、磁盘使用率和 Fetcher lag。如果 ISR 频繁收缩，先看 broker 磁盘是否被迁移流量打满、限速是否仍然过高，再看 `num.replica.fetchers` 是否不足；继续调高迁移并发只会让情况更糟。`replica.fetch.max.bytes` 默认 1MB，如果 Topic 的 `max.message.bytes` 被调大，这个值也要一起调大，否则 Follower 拉不下大消息，会反复被踢出 ISR。`replica.lag.time.max.ms` 决定了副本多快被判定为落后，调大能减少抖动触发的 ISR 收缩，但也会让真正落后的副本更晚被剔除，需要结合 GC 暂停和网络抖动情况调整，不要照搬示例值。

分区重分配没有一键回滚按钮，能依赖的是提前保存的 Current 分配方案。迁移前想清楚目标分布，执行中控制速率，完成后用 `--verify` 和 `kafka-topics.sh --describe` 同时核对均衡和 ISR。

## 参考文档

- [Apache Kafka 2.7 Documentation — Replication](https://kafka.apache.org/27/design/design/#replication)
- [Apache Kafka 2.7 Documentation — Custom partition assignment and migration](https://kafka.apache.org/27/operations/basic-kafka-operations/#custom-partition-assignment-and-migration)
- [KIP-73: Replication Quotas](https://cwiki.apache.org/confluence/spaces/KAFKA/pages/65864833/KIP-73+Replication+Quotas)
- [Hands-Free Kafka Replication: A Lesson in Operational Simplicity (Confluent Blog)](https://www.confluent.io/blog/hands-free-kafka-replication-a-lesson-in-operational-simplicity/)
- [Scaling Kafka to 10+ GB/Second in Confluent Cloud (Confluent Blog)](https://www.confluent.io/blog/scaling-kafka-to-10-gb-per-second-in-confluent-cloud/)
