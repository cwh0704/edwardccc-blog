---
title: "Kafka KRaft 模式迁移实践"
date: 2024-09-27 21:25:00
description: "解析 KRaft 控制器仲裁与元数据日志原理，梳理从 ZooKeeper 迁移到 KRaft 的配置步骤、收尾操作、回滚窗口与常见踩坑边界，并总结预发演练与监控要点。"
categories:
  - 架构与分布式
tags:
  - Kafka
  - KRaft
cover: /img/covers/kafka-kraft-mode-migration.svg
---

维护过带 ZooKeeper 的 Kafka 集群，大概都经历过这些事：ZooKeeper 是单独一套要巡检、要扩容的组件；修改 topic 配置卡住时，得先分辨是 broker 慢还是 ZK 会话有问题；集群规模上来后，Controller 切换要经过 ZK 选举，故障恢复时间不好估。KRaft 把元数据管理收回到 Kafka 自己手里，在 3.7 和 3.8 版本里，从 ZooKeeper 迁移到 KRaft 的流程也终于完整可用，官方也明确下一个大版本会移除 ZooKeeper。

不过迁移不是改几行配置重启那么简单，中间有不可逆的收尾点，也有不少版本相关细节。我在预发环境完整演练了两遍，把过程和坑记下来。

<!-- more -->

## KRaft 的元数据机制

KRaft 集群里有两类进程角色：`broker` 和 `controller`，也可以在同一节点同时承担两者，但生产环境建议拆开部署。Controller 组成奇数个节点的仲裁组（通常 3 或 5 个），通过 Raft 协议维护一个名为 `__cluster_metadata` 的元数据日志和定期快照，所有 topic、分区分配、ACL、broker 注册信息都以日志条目的形式存在这个日志里。

Leader controller 负责处理元数据变更，Follower 同步日志；只有多数派确认后变更才提交。Broker 启动时不再向 ZooKeeper 写临时节点，而是通过 `controller.listener.names` 指定的监听器向 Controller 注册，并定期发送心跳。Partition 的 leader 与 ISR 信息也由 Controller 维护，所以 Kafka 的数据面与控制面彻底分离：元数据层抖动时，已建立的写入和消费在短时间内仍可继续，但建 topic、分区重分配、扩缩容都会失败。

和 ZooKeeper 相比，最大的变化是元数据变更的吞吐和恢复方式：Controller 从本地日志和快照恢复，不用像以前那样逐个从 ZK 读节点；但也要注意 Controller 节点对磁盘延迟敏感，元数据日志的刷盘会影响整个集群的元数据操作响应。

## 迁移模式与服务端配置

迁移分三个阶段：先把所有 broker 滚动升级到支持迁移的目标版本（3.7/3.8 均为稳妥选择），再启动 Controller 进入迁移模式，最后把 broker 逐步切换到通过 Controller 访问元数据，确认稳定后收尾。迁移期间 ZooKeeper 和 KRaft 同时存在，Controller 会把元数据同步到 ZK，保留回滚的可能。

先准备三个专门的 Controller 节点，用 ZooKeeper 里现有的 cluster id 格式化元数据目录，然后配置控制器角色：

```properties
# controller 节点关键配置（node.id 与 controller.quorum.voters 按实际节点调整）
process.roles=controller
node.id=1
controller.quorum.voters=1@controller-1:9093,2@controller-2:9093,3@controller-3:9093
listeners=CONTROLLER://0.0.0.0:9093
controller.listener.names=CONTROLLER
listener.security.protocol.map=CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT
zookeeper.connect=zk-1:2181,zk-2:2181,zk-3:2181/kafka
zookeeper.metadata.migration.enable=true
```

Broker 端保留原有监听器配置，增加控制器位置和迁移相关项，然后先启动三个 Controller，确认仲裁组选出了 leader，再逐台滚动重启 broker：

```properties
# broker 节点新增的关键配置
process.roles=broker
node.id=101
listeners=PLAINTEXT://0.0.0.0:9092
inter.broker.listener.name=PLAINTEXT
controller.listener.names=CONTROLLER
controller.quorum.voters=1@controller-1:9093,2@controller-2:9093,3@controller-3:9093
listener.security.protocol.map=CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT
zookeeper.connect=zk-1:2181,zk-2:2181,zk-3:2181/kafka
```

不同小版本的迁移参数名可能略有差异，动手前应对照目标版本的官方升级文档逐项核对。三个 Controller 的 `controller.quorum.voters` 必须完全一致，`node.id` 不能与现有 broker 冲突，controller 的 `node.id` 和 broker 的 `node.id` 共享编号空间，这些错误通常表现为启动日志里反复报连接或注册失败。

## 验证与收尾

滚动切换完成后先做只读检查，确认所有 broker 已被 Controller 接管、分区没有未复制的副本：

```bash
# 查看仲裁组状态：应有一个 leader、三个 voter，观察高水位与 log end offset 是否接近
kafka-metadata-quorum.sh --bootstrap-server broker-1:9092 describe --status

# 查看当前功能版本，迁移阶段 kraft.version 还不是 1
kafka-features.sh --bootstrap-server broker-1:9092 describe

# 确认没有 under-replicated 分区，避免在数据不健康时收尾
kafka-topics.sh --bootstrap-server broker-1:9092 --describe --under-replicated-partitions
```

观察一两个业务周期，同时确认监控里请求延迟、元数据操作耗时和 Controller 指标正常后，才进入收尾。收尾动作是升级 `kraft.version` 功能开关，然后滚动重启 broker 去掉 `zookeeper.connect` 和迁移相关配置，最后停止旧的 ZooKeeper 集群：

```bash
kafka-features.sh --bootstrap-server broker-1:9092 upgrade --feature kraft.version=1
# 注意：该命令执行后进入不可逆阶段，broker 重启不再同步元数据到 ZooKeeper
```

## 回滚窗口与容易踩的坑

**收尾前可以回滚，收尾后不行。** 在升级 `kraft.version` 之前，如果要放弃迁移，应停止 Controller，把 broker 配置恢复到原来的 ZooKeeper 模式并滚动重启，ZK 中的元数据仍是完整的。一旦完成收尾并让 broker 脱离 ZK，再想回去只能从备份恢复或重建集群，所以收尾前一定要有配置备份和演练记录。

其他常见坑点：Controller 数量必须是奇数且跨机架分布，三个节点放在同一台宿主或同一机架等于没有高可用；迁移期间暂停大范围的 topic 创建、分区重分配和 ACL 批量变更，减少双写路径上的竞态；监控要关注 `ActiveControllerCount` 是否始终为 1、仲裁组是否出现多数派丢失。元数据日志增长也值得关注，快照配置不合理会让 Controller 重启回放变慢。最后，旧 ZooKeeper 里的数据在确认业务长期稳定后再下线，别急着在迁移当天就删掉 ZK 目录，那相当于把唯一的退路自己关了。
