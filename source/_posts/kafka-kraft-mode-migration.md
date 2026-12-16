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

带 ZooKeeper 的 Kafka 集群通常有几类麻烦：ZooKeeper 是单独一套要巡检、要扩容的组件；修改 topic 配置卡住时，得先分辨是 broker 慢还是 ZK 会话有问题；集群规模上来后，Controller 切换要经过 ZK 选举，故障恢复时间不好估。KRaft 把元数据管理收回到 Kafka 自己手里，Kafka 3.5 起 ZooKeeper 已被标记为弃用，下一个大版本 4.0 计划彻底移除它。3.8 文档里的在线迁移流程已经比较完整，但迁移要经历两次 broker 滚动重启，中间有不可逆的收尾点，也有不少容易配错的细节。下面按 3.8 的流程梳理一遍。

<!-- more -->

## KRaft 的元数据机制

KRaft 集群里有两类进程角色：`broker` 和 `controller`，也可以在同一节点同时承担两者（`broker,controller`），但生产环境建议拆开部署。Controller 组成奇数个节点的仲裁组，通常 3 或 5 个：3 个节点能容忍 1 个控制器故障，5 个能容忍 2 个。它们通过 Raft 协议维护一个名为 `__cluster_metadata` 的元数据日志和定期快照，所有 topic、分区分配、ACL、broker 注册信息都以日志条目的形式存在这个日志里。Controller 把元数据放在内存中，并从本地日志和快照恢复；典型规模下这些元数据占用的内存和磁盘不大，但 Controller 对磁盘延迟非常敏感，元数据日志的刷盘直接影响整个集群的元数据操作响应。

Leader controller 负责处理元数据变更，Follower 同步日志，只有多数派确认后变更才提交。Broker 启动时不再向 ZooKeeper 写临时节点，而是通过 `controller.listener.names` 指定的监听器向 Controller 注册并定期发送心跳。Partition 的 leader 与 ISR 信息也由 Controller 维护，所以 Kafka 的数据面与控制面分离：元数据层短时间抖动时，已建立的写入和消费通常还能继续，但建 topic、分区重分配、扩缩容会失败。排查 KRaft 集群时，`kafka-metadata-quorum.sh --bootstrap-server ... describe --status` 可以看仲裁组 leader、voter 和复制进度，`kafka-dump-log.sh --cluster-metadata-decoder` 能直接解码元数据日志和快照，比只翻 Controller 日志直观。

## 迁移的五个阶段与前置条件

理解阶段比记命令重要。迁移大致经过：初始阶段所有 broker 都在 ZooKeeper 模式；KRaft Controller 仲裁组启动并从 ZooKeeper 加载元数据，写入自己的元数据日志；随后进入混合阶段，部分 broker 还是 ZK 模式、Controller 已经是 KRaft；把 broker 逐个切到 KRaft 后进入双写阶段，所有 broker 都是 KRaft，但 Controller 仍在向 ZK 同步写入元数据；收尾之后 Controller 不再写 ZK，迁移不可逆。

开始前，broker 要先升级到目标版本并保持 `inter.broker.protocol.version` 与当前版本一致，例如 3.8 文档以 3.8.1 为基线、IBP 设为 3.8。迁移期间不要同时调整元数据版本（ZK 模式下对应 IBP），文档把这一点列为限制，混着做可能把集群搞坏。还要确认集群没有使用 KRaft 尚未支持的功能；使用多个日志目录（JBOD）的 broker 也要先检查，3.7 起 KRaft 的 JBOD 仍处于 Early Access、不推荐生产使用，3.8 的迁移限制里也提到多日志目录场景下目录故障会直接让 broker 退出。迁移期间可以在 Controller 的 log4j 配置里临时打开 `log4j.logger.org.apache.kafka.metadata.migration=TRACE`，方便观察进度和卡点，迁移结束后记得关掉，否则日志量很大。

## 配置与两次滚动重启

先准备三个专用 Controller 节点，从 ZooKeeper 取集群现有的 cluster id，可以用 `zookeeper-shell.sh zk-1:2181 get /cluster/id`，或者查看 broker 数据目录里的 `meta.properties`。用这个 cluster id 格式化 Controller 的数据目录：

```bash
kafka-storage.sh format --cluster-id <现有-cluster-id> \
  --config /etc/kafka/controller.properties
```

Controller 的关键配置如下：

```properties
# controller 节点关键配置；node.id 不能与现有 broker.id 冲突，控制器和 broker 共用编号空间
process.roles=controller
node.id=1
controller.quorum.voters=1@controller-1:9093,2@controller-2:9093,3@controller-3:9093
controller.listener.names=CONTROLLER
listeners=CONTROLLER://0.0.0.0:9093
listener.security.protocol.map=CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT
zookeeper.connect=zk-1:2181,zk-2:2181,zk-3:2181/kafka
zookeeper.metadata.migration.enable=true
# Controller 需要通过 broker 的 inter-broker listener 向 broker 发送 RPC
inter.broker.listener.name=PLAINTEXT
```

先启动三个 Controller，确认仲裁组选出 leader；此时迁移还不会开始，要等所有 broker 都带上迁移配置重启后才会自动触发元数据加载。

接着进入第一轮 broker 滚动重启。这时 broker 仍然是 ZooKeeper 模式，保留 `broker.id` 和 `zookeeper.connect`，只增加与 Controller 通信和启用迁移的配置：

```properties
# 第一轮滚动：broker 仍处于 ZK 模式，不要写 process.roles 和 node.id
broker.id=101
listeners=PLAINTEXT://0.0.0.0:9092
advertised.listeners=PLAINTEXT://broker-1:9092
inter.broker.listener.name=PLAINTEXT
inter.broker.protocol.version=3.8
listener.security.protocol.map=PLAINTEXT:PLAINTEXT,CONTROLLER:PLAINTEXT
controller.quorum.voters=1@controller-1:9093,2@controller-2:9093,3@controller-3:9093
controller.listener.names=CONTROLLER
zookeeper.connect=zk-1:2181,zk-2:2181,zk-3:2181/kafka
zookeeper.metadata.migration.enable=true
```

注意这一轮 broker 配置里不能提前写 `process.roles=broker` 和 `node.id`，否则 broker 会按 KRaft 模式启动，找不到元数据目录或注册失败。最后一台 broker 用迁移配置重启完成后，迁移会自动开始，Controller 日志里会出现 `Completed migration of metadata from Zookeeper to KRaft`。

元数据加载完成后，broker 仍在 ZK 模式运行，Controller 继续通过 RPC 管理它们。接下来做第二轮滚动重启，把每个 broker 切成 KRaft 模式：把 `broker.id` 换成 `node.id`（数值保持不变），增加 `process.roles=broker`，删掉 `zookeeper.connect`、`zookeeper.metadata.migration.enable`、`inter.broker.protocol.version`，保持 `controller.quorum.voters`、`controller.listener.names` 和 listener 安全映射不变。之前若配置了 `control.plane.listener.name` 要移除；ACL 若使用 `kafka.security.authorizer.AclAuthorizer`，要换成 `org.apache.kafka.metadata.authorizer.StandardAuthorizer`，并核对 `super.users` 等授权配置。

```properties
# 第二轮滚动：切换为 KRaft broker
process.roles=broker
node.id=101
listeners=PLAINTEXT://0.0.0.0:9092
advertised.listeners=PLAINTEXT://broker-1:9092
inter.broker.listener.name=PLAINTEXT
listener.security.protocol.map=PLAINTEXT:PLAINTEXT,CONTROLLER:PLAINTEXT
controller.quorum.voters=1@controller-1:9093,2@controller-2:9093,3@controller-3:9093
controller.listener.names=CONTROLLER
# 删除 zookeeper.connect、zookeeper.metadata.migration.enable 和 inter.broker.protocol.version
```

所有 broker 切换到 KRaft 后，集群进入双写阶段：所有 broker 都是 KRaft，但 Controller 仍在向 ZooKeeper 写入元数据。这个阶段可以持续任意长时间，也是回滚窗口，很多人会在这里多观察几天再收尾。

## 验证、收尾与回滚

切换完成后先做只读检查，确认所有 broker 已被 Controller 接管、仲裁组健康、分区没有未复制或离线副本：

```bash
# 仲裁组状态：应有一个 leader、三个 voter，观察 HighWatermark 与复制进度
kafka-metadata-quorum.sh --bootstrap-server broker-1:9092 describe --status

# 查看元数据版本和功能版本，迁移期间不要中途变更 metadata.version
kafka-features.sh --bootstrap-server broker-1:9092 describe

# 确认没有 under-replicated 或 unavailable 分区，数据健康再收尾
kafka-topics.sh --bootstrap-server broker-1:9092 --describe --under-replicated-partitions
kafka-topics.sh --bootstrap-server broker-1:9092 --describe --unavailable-partitions
```

`kafka-metadata-quorum.sh describe --replication` 还能看到哪些 broker 作为 observer 在同步元数据日志。确认监控里请求延迟、元数据操作耗时和 Controller 日志正常，并观察一两个业务周期后，才进入收尾。收尾动作不是改功能开关，而是把 Controller 配置里的 `zookeeper.metadata.migration.enable` 去掉，同时移除 `zookeeper.connect`，然后逐台重启 Controller。活跃 Controller 会等仲裁组所有成员都进入收尾状态后才写一条状态记录并停止写 ZooKeeper。这个动作不可逆，之后再想回 ZooKeeper 只能从备份恢复或重建集群。

在收尾之前仍然可以回滚，步骤取决于迁移进行到哪一步。如果 broker 还没切到 KRaft，下线 Controller 仲裁组、清理 broker 上的迁移相关配置，再用 `zookeeper-shell.sh` 删除 ZooKeeper 里的 `/controller` 节点，让某个 ZK broker 重新成为控制器，滚动重启 broker 即可。如果 broker 已经切到 KRaft，回滚更繁琐：先把每个 broker 的 `node.id` 换回 `broker.id`、加回 `zookeeper.connect` 并去掉 `process.roles`，做一轮滚动重启（这一轮要保持 `zookeeper.metadata.migration.enable=true`）；然后下线 Controller，删除 `/controller` 节点让 ZK 重新选主；最后再清理 broker 上的迁移配置做第二轮滚动重启。删除 `/controller` 节点要尽快做，减少集群没有控制者的时间。正因为回滚代价高，预发演练和配置备份一定要在开始前做好。

## 容易踩的坑

- Controller 数量必须是奇数，并且跨机架或可用区分布；三个节点放在同一台宿主机或同一机架等于没有高可用。Controller 元数据日志最好放独立低延迟磁盘，通过 `metadata.log.dir` 指定。
- 控制器和 broker 共享 `node.id` / `broker.id` 编号空间，Controller 的 ID 绝不能和现有 broker 冲突；三个 Controller 的 `controller.quorum.voters` 必须完全一致，漏写或端口写错通常表现为启动日志里反复报连接或注册失败。
- 迁移期间避免批量创建 topic、分区重分配和 ACL 变更，减少双写路径上的竞态；只打开必要的迁移 TRACE 日志，迁移完成后关闭。
- StandardAuthorizer 切换后要验证 ACL 行为和超级用户权限；如果集群用了自定义授权器、外部插件或依赖 KRaft 缺失功能，先确认兼容性再迁移。
- 监控要关注 `ActiveControllerCount` 是否始终为 1、仲裁组是否出现多数派丢失、元数据日志增长和快照耗时。快照配置不合理会让 Controller 重启回放变慢；元数据日志积压时可以用 `kafka-dump-log.sh` 检查。
- 收尾后不要急着删 ZooKeeper 目录，先确认业务长期稳定、监控没有异常，再下线 ZooKeeper；在收尾之前更不要把 ZK 停掉，那是回滚的唯一退路。

迁移本身只是手段，目标还是让集群长期稳定运行；如果版本较老或功能依赖多，先升级到 3.8.x 并补齐兼容性检查，再规划迁移，比在旧版本上硬切省事得多。

## 参考文档

- [Apache Kafka 3.8 — KRaft Operations](https://kafka.apache.org/38/operations/kraft/)
- [KIP-866: ZooKeeper to KRaft Migration](https://cwiki.apache.org/confluence/spaces/KAFKA/pages/225153708/KIP-866+ZooKeeper+to+KRaft+Migration)
- [KIP-500: Replace ZooKeeper with a Self-Managed Metadata Quorum](https://cwiki.apache.org/confluence/spaces/KAFKA/pages/123898922/KIP-500+Replace+ZooKeeper+with+a+Self-Managed+Metadata+Quorum)
- [Confluent — Introducing Apache Kafka 3.6](https://www.confluent.io/blog/introducing-apache-kafka-3-6/)
- [Apache Kafka 3.6.0 Release Announcement](https://kafka.apache.org/blog/2023/10/10/apache-kafka-3.6.0-release-announcement/)
