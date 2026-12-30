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

新增 broker 后，旧分区不会自动搬到新节点。扩容需要明确副本目标、复制预算和退出条件，迁移副本与均衡 Leader 又是两件事。用两个分区的分配模型检查计划，可以提前发现重复副本、容量不足和限速无法追平；模型不替代真实集群的同步与可用性验证。

<!-- more -->

## 副本列表与 ISR 的不同职责

每个分区有一个 Leader，其他副本拉取日志。副本列表决定计划中的存储位置，首个副本是优先 Leader；实际 Leader 可能因故障选举而不同。副本被列入目标，不代表已经取得全部数据，也不代表能够立即承接领导职责，迁移时必须同时检查同步状态。

同步副本集合根据跟随情况动态调整，落后副本可能被移出。默认落后时间阈值为三十秒，磁盘、网络和长暂停都会影响追平。单纯调大阈值可以减少短暂抖动，却也会延迟发现真正落后副本，不能用参数掩盖迁移流量挤占正常复制的问题。

### 写入确认依赖当前同步集合

生产者等待全部同步副本确认时，还要满足最小同步副本数。三副本配最小二副本，可以承受一个副本不可用；减少到二副本后便失去同样余量。参数默认值不能自动提供业务所需容错，计划审查应同时考虑迁移期间和目标完成后的集合。

同步确认不等于每条消息在所有磁盘上同步刷盘，也不保证任意多节点同时故障都无损。不同步副本强行当 Leader 会扩大丢失风险，不能作为迁移卡住时的常规解法。优先 Leader 恢复或分布均衡，也不应以牺牲同步要求为代价。

## 先计算新增复制与峰值容量

重分配 JSON 中的副本数组是完整目标，不是增加节点的增量。目标中的 broker 不得重复，副本数量要符合容错要求，机架分布也需单独验证。生成工具给出的方案只是候选，不能只按副本数量均匀就接受，分区大小与读写热度可能高度不均。

迁移通常先增加新副本并复制，追平后再移除旧副本。峰值阶段可能同时保留新旧位置，所需空间高于最终容量。源节点、目标节点和跨机架链路都需要预算，不能只看整个集群还有多少空闲磁盘；某个目标节点装不下时，其他节点的空闲没有直接帮助。

```mermaid
flowchart LR
  A[保存当前分配与配置] --> B[校验目标和新增容量]
  B --> C[小批量限速复制]
  C --> D{新副本追平且同步集合健康}
  D -->|否| E[暂停扩大批次并定位瓶颈]
  E --> C
  D -->|是| F[验证目标分配与 Leader]
  F --> G[核对限速清理后再下线旧节点]
```

限速按受影响副本共享复制预算，实际可用于某个分区的速率还受磁盘和其他迁移任务限制。能否追平取决于该副本的有效复制速率与该分区新增日志速率，不能直接拿全 broker 的流入总量作一对一判断。限速太低会使积压持续增长，太高又会挤占正常请求。

### 机架与并发批次增加另一层约束

不同 broker 可能共享同一机架或供电域，副本编号不重复也可能在同一故障中一起失效。计划需要对照实际机架标签，确保迁移中与完成后都保留足够故障域。新增节点标签缺失时，工具生成的数量均衡不能代替人工核对，容错预算应按实际放置计算。

多个迁移批次会共享目标节点的磁盘和复制预算，逐个分区都看似可追平，合并执行却可能超出能力。可以先限定批次数量，观察目标节点积压与正常复制，再逐步放大；提高限速前确认瓶颈确实来自配额，磁盘已经饱和时继续加速只会增加排队。

热点分区的新增写入会在迁移期间持续扩大目标数据量，日志过期又可能改变要保留的范围。计划生成时的大小只适合初始预算，执行中仍需刷新观察。分区已经取得当前日志末端，也要等待同步资格与分配状态完成，不应立即停止旧节点。

## 本地模型审查两个分区

实验仅运行标准 Python，不连接 Kafka，不生成真实集群测量。合成分区大小为一百二十和八十兆字节，每个分区三副本，目标各新增一个副本到节点四。模型假设大小固定、没有压缩差异、没有日志过期，容量是完整复制的保守计算。

```python
import copy
import json

current = {0: [1, 2, 3], 1: [2, 3, 1]}
sizes_mib = {0: 120, 1: 80}
plan = {"version": 1, "partitions": [
    {"topic": "lab-orders", "partition": 0, "replicas": [1, 2, 4]},
    {"topic": "lab-orders", "partition": 1, "replicas": [4, 3, 1]},
]}

def validate(value):
    seen = set()
    for entry in value["partitions"]:
        key = (entry["topic"], entry["partition"])
        replicas = entry["replicas"]
        if key in seen or len(replicas) != len(set(replicas)):
            raise ValueError("duplicate partition or replica")
        if len(replicas) < 3 or not set(replicas) <= {1, 2, 3, 4}:
            raise ValueError("invalid target durability or broker")
        seen.add(key)
    if seen != {("lab-orders", 0), ("lab-orders", 1)}:
        raise ValueError("incomplete assignment")

validate(plan)
added = sum(sizes_mib[e["partition"]] * len(set(e["replicas"]) - set(current[e["partition"]]))
            for e in plan["partitions"])
base = sum(sizes_mib[p] * len(current[p]) for p in current)
print("model new_copy_mib", added, "peak_cluster_mib", base + added)
print("model target", json.dumps(plan, sort_keys=True))
backlog, write_rate, copy_rate = 120, 2, 5
seconds = 0
while backlog > 0:
    backlog = max(0, backlog + write_rate - copy_rate)
    seconds += 1
print("model catchup_seconds", seconds)
print("model slow_copy_backlog_after_10s", 120 + 10 * (2 - 1))
broken = copy.deepcopy(plan)
broken["partitions"][0]["replicas"] = [4, 4, 1]
try:
    validate(broken)
except ValueError as error:
    print("model rejected", str(error))
assert added == 200 and base + added == 800 and seconds == 40
```

本地模型实际输出为：

```text
model new_copy_mib 200 peak_cluster_mib 800
model target {"partitions": [{"partition": 0, "replicas": [1, 2, 4], "topic": "lab-orders"}, {"partition": 1, "replicas": [4, 3, 1], "topic": "lab-orders"}], "version": 1}
model catchup_seconds 40
model slow_copy_backlog_after_10s 130
model rejected duplicate partition or replica
```

四十秒只来自固定速率模型，不是迁移耗时；真实系统还包含日志增长、请求调度和元数据切换。模型也没有判断 ISR、机架、Leader 可选状态与磁盘目录，需要在服务端单独验证。它的用途是拒绝明显错误的目标，并说明复制速率不足时积压不会自行消失。

## 工具执行与完成判据

二点七工具可以通过引导服务器生成候选计划。生成输出同时含当前分配与建议分配，应保存两段独立 JSON，并另存原始限速配置。执行前核对集群身份、目标主题和分区清单，不能把整段带说明文字的输出直接当成重分配文件。

限速执行后，小批次观察积压是否持续下降、同步集合是否稳定、请求延迟和目标磁盘是否超出预算。验证工具确认迁移完成，还要核对实际副本列表、Leader 分布和未同步分区。工具状态完成不代表新节点读写热度已经均衡，热点分区可能仍集中在旧 Leader。

### 限速清理需要前后对照

完成验证会清理该工具设置的限速，存在其他迁移或预先限速时，应核对影响范围。中途失败、取消或保留限速，都可能留下 broker 和主题级复制限制。恢复应与执行前配置比较，不能无条件删除全部限速，避免影响并行运维任务。

积压指标可能以消息数表达，容量以字节表达，二者不能直接互换。大消息、压缩率和日志保留会改变复制成本。跟随副本的单次拉取大小也不应被误当成绝对消息大小限制；定位同步问题需要检查实际错误与版本行为，不能仅凭某个默认值下结论。

## 缩容、失败与回滚边界

缩容必须先把待下线节点上的副本迁走，再确认没有分区仍依赖它。受控关闭可以转移部分 Leader，却不会自动恢复缺失的副本冗余。节点停止后集群还能写入，只说明当前同步条件满足，不代表后续还能承受一个副本故障。

迁移失败时，保存的旧分配可以作为恢复目标，但它仍是一轮重分配，可能需要重新复制。旧节点已经下线、旧日志被清理或资源不足时，不能指望瞬间返回原状态。应先恢复可用副本与容量，确认同步条件，再决定继续目标迁移还是执行旧目标。

保留当前计划、原始配置、分区大小与验证时间，便于对照每一步的容量和同步风险。实际运维的退出条件应覆盖可用性、同步、容量与配置残留，并逐项核对验证工具结果与服务端状态。

## 参考文档

- [Apache Kafka 2.7 Documentation — Replication](https://kafka.apache.org/27/design/design/#replication)
- [Apache Kafka 2.7 Documentation — Custom partition assignment and migration](https://kafka.apache.org/27/operations/basic-kafka-operations/#custom-partition-assignment-and-migration)
- [KIP-73: Replication Quotas](https://cwiki.apache.org/confluence/spaces/KAFKA/pages/65864833/KIP-73+Replication+Quotas)
- [Hands-Free Kafka Replication: A Lesson in Operational Simplicity (Confluent Blog)](https://www.confluent.io/blog/hands-free-kafka-replication-a-lesson-in-operational-simplicity/)
- [Scaling Kafka to 10+ GB/Second in Confluent Cloud (Confluent Blog)](https://www.confluent.io/blog/scaling-kafka-to-10-gb-per-second-in-confluent-cloud/)
