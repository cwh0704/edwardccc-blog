---
title: "Flink 状态与 Checkpoint：Exactly-Once 的实现"
date: 2022-06-21 12:34:00
description: "从 Keyed State、状态后端和 Barrier 对齐机制讲起，拆解 Flink Checkpoint 如何保存状态与位点，以及两阶段提交和幂等写入实现端到端 Exactly-Once 的条件与常见误区。"
categories:
  - 大数据
tags:
  - Flink
  - 流计算
cover: /img/covers/flink-state-checkpoint-exactly-once.svg
---

把 checkpoint 模式设为 `EXACTLY_ONCE`，仍可能在外部结果表看到重复。故障时，Flink 会回到某个一致的状态与输入位置，随后重放数据；先前已经写出的外部效果不会自动消失。理解精确一次，需要同时追踪状态切面、输入重放和输出提交。

<!-- more -->

## 状态后端与持久快照承担不同责任

Keyed State 属于 `keyBy` 后的键，运行时按 key group 分布，适合去重、累计和窗口。Operator State 属于算子实例，恢复与扩缩容时按约定重分布；源分片进度和 sink 未提交事务都可能在这里保存。状态名称、类型和算子标识是恢复协议的一部分。

Flink 1.15 默认使用 HashMapStateBackend，状态以堆内对象保存。EmbeddedRocksDBStateBackend 将序列化状态放在本地 RocksDB，支持增量 checkpoint，但读写需要序列化与本地存储访问。增量上传主要复用未改变的文件，不能简单理解为只传每个键的变化。

状态后端决定运行中的组织方式，checkpoint storage 决定快照保存位置。未配置持久目录时，JobManager 中的存储只适合受限的本地试验。节点失去本地磁盘后，仍必须从远端快照重建状态；本地恢复只是减少部分读取，不能替代可靠存储。

### TTL 不是事件时间去重承诺

状态 TTL 在这一版本按处理时间计算。`OnCreateAndWrite` 只在创建和写入时更新期限，读取不会续期；超过期限后的旧事件重放，可能重新被接纳。去重期限要覆盖日志回放和业务重复范围，不能只按正常流量间隔设置。

逻辑过期与物理空间回收不同。读取可以不再返回过期值，后台清理仍受状态访问与压缩进度影响；RocksDB 增量快照也不能靠全量快照清理选项直接删除所有过期条目。配置 TTL 前后改变状态描述，还需要验证恢复兼容性。

## Barrier 建立一致的恢复切面

checkpoint coordinator 触发快照，源记录输入位置并发送 barrier。对齐模式下，某条通道收到 barrier 后暂停该通道的后续记录，其他通道继续处理到对应 barrier。这样算子状态不会混入已经属于下一次切面的数据。

所有输入对齐后，算子捕获状态，向下游传播 barrier 并完成快照确认。远端写入可以异步进行，不能把快照上传理解为整个算子都持续停机。只有需要的算子都确认成功，协调器才能把该 checkpoint 标记为完成，失败的半份快照不能用于一致恢复。

```mermaid
sequenceDiagram
  participant S as 可重放源
  participant O as 有状态算子
  participant K as 事务输出
  participant C as 协调器
  C->>S: 触发 checkpoint n
  S->>O: 位点与 barrier n
  O->>K: 状态切面与 barrier n
  K->>K: 准备事务并保存句柄
  S-->>C: 快照确认
  O-->>C: 快照确认
  K-->>C: 快照确认
  C->>K: 完成通知
  K->>K: 提交事务使输出可见
```

反压会拉长对齐等待。非对齐 checkpoint 将部分在途缓冲数据也保存进快照，减少等待，却增加存储与恢复工作。Flink 1.15 使用它需要精确一次模式和单个并发 checkpoint。应同时观察开始延迟、对齐时间、快照大小与恢复时间，不能只比较完成耗时。

## 输出协议决定精确一次的范围

可重放源在恢复后从 checkpoint 位点继续读取，Kafka 上提交的消费位点不能替代这个位置。状态更新会被回滚并重算，因此同一事件可以执行多次，但最终状态应与无故障执行一致。非确定性的时间、随机值和外部查询会破坏这种比较。

两阶段提交 sink 先准备事务，保存可恢复句柄，在 checkpoint 完成后提交。若提交成功但确认丢失，恢复还可能再次提交，外部协议必须能识别同一事务。准备成功但 checkpoint 失败的事务也要终止，不能留下永久占用资源的悬挂记录。

| 保证范围 | 必要条件 | 故障后的处理 |
| --- | --- | --- |
| 算子状态 | 一致快照与兼容状态类型 | 回滚到快照并重放 |
| Kafka 事务输出 | 可恢复事务与有效超时 | 提交或终止待处理事务 |
| 主键结果表 | 稳定键与确定的覆盖顺序 | 重复写入收敛到相同结果 |
| 通知与支付效果 | 外部幂等键及执行记录 | 重试识别旧动作，必要时补偿 |

KafkaSink 需要稳定且作业间不冲突的事务前缀，下游读取已提交事务。事务超时要覆盖最坏 checkpoint、重启和追赶耗时，并不超过 broker 限制。事务在 checkpoint 完成前不可见，缩短间隔能改善新鲜度，也可能增加事务与快照压力。

幂等 upsert 只有在同一键和版本得到同一结果时才成立。累计金额的“加一次”操作、自动生成主键的日志表，都不能靠简单重试消除重复。数据库支持某种事务，也不代表普通 JDBC sink 已经参加 Flink 的提交协议，需要按连接器配置验证。

## 本地实验把重放与提交拆开

### 确定性模型验证恢复后的重复范围

使用 Python 3，仅模拟 checkpoint、版本状态和两种输出。先提交两个事件，第三个事件已对外写出时崩溃，再从位点二重放。这个模型实测也只验证算法，不是 Flink、Kafka 或数据库的真实故障测试。

```python
from copy import deepcopy

records = [("a", 1, 100), ("b", 1, 50), ("a", 2, 120), ("c", 1, 30)]
state, pending, visible_append, visible_tx = {}, [], [], []

def process(row):
    key, version, amount = row
    old = state.get(key)
    if old is None or version > old[0]:
        state[key] = (version, amount)
        pending.append(row)
        visible_append.append(row)

for row in records[:2]:
    process(row)
checkpoint = (2, deepcopy(state))
visible_tx.extend(pending)
pending.clear()
process(records[2])
state = deepcopy(checkpoint[1])
pending.clear()
for row in records[checkpoint[0]:]:
    process(row)
visible_tx.extend(pending)
upsert = {}
for key, version, amount in visible_append:
    if key not in upsert or version > upsert[key][0]:
        upsert[key] = (version, amount)
assert len(visible_append) == 5 and len(visible_tx) == 4
assert upsert == state and sum(v[1] for v in state.values()) == 200
print("checkpoint_offset=", checkpoint[0], sep="")
print("state_sum=", sum(v[1] for v in state.values()), sep="")
print("append_records=", len(visible_append), sep="")
print("transaction_records=", len(visible_tx), sep="")
print("upsert_rows=", len(upsert), sep="")
```

真实框架的复现步骤使用 Flink 1.15.0、JDK 8、发行包自带 filesystem 与 CSV 连接器。单机 JobManager、TaskManager 和 SQL Client 共用 `/lab`，输入文件完整写好后放入目录。此处框架步骤尚未执行，目标仅是追加文件的 checkpoint 提交，不含有状态去重或 Kafka 事务。

```sql
SET 'execution.runtime-mode' = 'streaming';
SET 'parallelism.default' = '1';
SET 'execution.checkpointing.interval' = '2 s';
SET 'execution.checkpointing.mode' = 'EXACTLY_ONCE';
SET 'state.checkpoints.dir' = 'file:///lab/checkpoints';
CREATE TABLE events (
  order_id BIGINT, version BIGINT, amount BIGINT
) WITH (
  'connector' = 'filesystem', 'path' = 'file:///lab/input',
  'format' = 'csv', 'source.monitor-interval' = '1 s'
);
CREATE TABLE committed_files (
  order_id BIGINT, version BIGINT, amount BIGINT
) WITH (
  'connector' = 'filesystem', 'path' = 'file:///lab/output',
  'format' = 'csv', 'sink.rolling-policy.rollover-interval' = '1 s',
  'sink.rolling-policy.check-interval' = '1 s'
);
INSERT INTO committed_files SELECT order_id, version, amount FROM events;
```

保存模型为 `replay.py`、SQL 为 `/lab/checkpoint.sql`。输入使用四行 CSV，分别为 `1,1,100`、`2,1,50`、`1,2,120`、`3,1,30`。启动本地集群后提交，并从 REST 接口读取完成状态；只统计普通完成文件，不读取隐藏的在写文件。

```bash
python3 replay.py
/opt/flink/bin/start-cluster.sh
/opt/flink/bin/sql-client.sh -f /lab/checkpoint.sql
curl --fail http://127.0.0.1:8081/jobs/overview
```

本地 Python 模型实测输出是确定性的。真实 Flink 完成状态必须由实际 REST 结果确认，不能用这段模型输出代替。

```text
checkpoint_offset=2
state_sum=200
append_records=5
transaction_records=4
upsert_rows=3
```

追加输出保留了故障前的第三条记录，所以重放后有五条；事务模型丢弃未提交部分，最终有四条事件；主键视图保留三个键的最新版本。三种数量对应不同数据产品，不能把主键行数减少当成所有外部效果都恰好执行一次。

## 发版、恢复与回滚保留条件

稳定的算子 UID、状态名称、序列化类型和最大并行度要纳入发布检查。Savepoint 用于受控迁移与升级，格式和目标版本仍有兼容边界；不能因为拿到了一个快照目录，就假定可以任意换后端、状态结构或并行度。

改变普通并行度时，键状态按键组重新分配，算子状态按各自的分配策略移动。键组数量与最大并行度关系固定，随意改变这个边界可能使旧状态无法对应新实例。事务输出还要检查未提交事务如何归属新实例，不能只验证上游状态恢复。

恢复允许丢弃无法映射的状态时，需要逐项确认被丢弃的含义。去重表或源位点丢失，会改变后续重放和外部结果；把不兼容状态全部忽略，可能让作业启动成功却丢失业务连续性。迁移应使用明确的状态转换和可检查的结果对照。

恢复前检查源日志是否还覆盖快照位点，事务是否仍有效，以及远端状态文件是否完整。日志已过期会直接切断重放路径；旧事务被终止后继续恢复，需要连接器提供正确的失败处理，不能跳过异常后把结果当成无损恢复。

提高可容忍 checkpoint 失败数可以吸收短暂抖动，也会使作业长期运行在过旧快照上。告警应包含最近成功时间与回放预算，不能只看进程存活。持久化失败时继续向外部系统产生不可回滚效果，风险会随时间累积。

回滚保留旧二进制、快照、源保留期与事务配置，先用影子输出验证恢复。新版本若改变了输出键或版本顺序，旧程序可能无法覆盖已写出的新结果，需要独立修复记录。精确一次的验收应覆盖故障、恢复与结果可见性，正常运行没有重复只是一条很弱的证据。

## 参考文档

- [Apache Flink 1.15 Documentation — Working with State](https://nightlies.apache.org/flink/flink-docs-release-1.15/docs/dev/datastream/fault-tolerance/state/)
- [Apache Flink 1.15 Documentation — Checkpointing](https://nightlies.apache.org/flink/flink-docs-release-1.15/docs/dev/datastream/fault-tolerance/checkpointing/)
- [Apache Flink 1.15 Documentation — Stateful Stream Processing](https://nightlies.apache.org/flink/flink-docs-release-1.15/docs/concepts/stateful-stream-processing/)
- [Apache Flink 1.15 Documentation — State Backends](https://nightlies.apache.org/flink/flink-docs-release-1.15/docs/ops/state/state_backends/)
- [Apache Flink Blog — An Overview of End-to-End Exactly-Once Processing in Apache Flink](https://flink.apache.org/2018/02/28/an-overview-of-end-to-end-exactly-once-processing-in-apache-flink-with-apache-kafka-too/)
