---
title: "MySQL 高可用：MHA、MGR 与 Orchestrator"
date: 2024-11-08 12:16:00
description: "比较 MHA、MGR 与 Orchestrator 的故障检测机制、选主切换流程和一致性保证，结合配置示例讨论复制延迟、半同步退化与脑裂防护等实践要点。"
categories:
  - 数据与存储
tags:
  - MySQL
  - 高可用
cover: /img/covers/mysql-high-availability-mha-mgr.svg
---

主库故障时，监控在十几秒内判定主库失联并完成切换，业务恢复连接后却发现最近一批订单查不到。这类事故的根因通常不复杂：异步复制下从库本来就有延迟，选主逻辑只看了节点是否存活，没看 relay log 落后多少。MySQL 高可用装一个切换工具解决不了问题，RPO 和 RTO 的上限由复制方式、选主规则和隔离手段共同决定。

MHA、MGR 和 Orchestrator 是这些年最常见的三类方案，所处年代和要解决的问题并不相同。先按机制梳理，再谈上生产要留意的地方。

<!-- more -->

## 复制基础与一致性的前提

MySQL 默认复制是异步的：主库写完 binlog 就返回，从库的接收线程拉取 binlog 写入 relay log，再由回放线程执行。主库宕机时，已提交但还没传到从库的事务会丢，这是 RPO 大于 0 的根源。半同步复制要求至少一个从库收到 binlog 并应答，主库才向客户端返回；默认等待点是 `AFTER_SYNC`，即主库同步 binlog 后等从库确认，再提交到存储引擎并返回，客户端看到提交时从库已经收到。`AFTER_COMMIT` 则是先提交本地存储引擎再等确认，其他会话可能已经看到提交结果，但事务还没得到从库确认，主库宕机时不仅可能丢数据，客户端可见性与恢复结果也会不一致。

半同步还有一个关键前提：`rpl_semi_sync_source_timeout` 默认 10000 毫秒，等待超时后主库会退化成异步复制。8.0.26 之后变量和状态名从 `master` 换成 `source`，状态变量是 `Rpl_semi_sync_source_status`，旧插件对应 `Rpl_semi_sync_master_status`；监控里该状态变成 OFF 时，已经进入有丢数据风险的窗口，需要告警。半同步的等待点、超时时间、期望应答副本数（默认 1）要和业务能接受的 RPO 对齐。

复制延迟直接影响切换后的数据完整性。`Seconds_Behind_Source`（旧名 `Seconds_Behind_Master`）在并行复制下并不准确，也可能因为回放线程空闲而给出误导结果，更可靠的是基于 GTID 的心跳表，或对比 `performance_schema.replication_applier_status_by_worker` 的进度。开启 GTID 后从库可以用 `SOURCE_AUTO_POSITION=1` 自动找位点，切换不必手工计算 binlog 文件名和偏移，这几乎是现代高可用方案的共同前提。另外，旧主库失联不代表进程死亡，网络分区时必须能通过 VIP 摘除、设置 `super_read_only=ON`、fencing 或关机等方式隔离，否则会形成双主写入的脑裂。

## MHA：经典的异步主从切换

MHA 由 Manager 节点和每台 MySQL 上的 node 脚本组成，Manager 通过 SSH 检查节点健康，主库故障时从存活的从库中选出 relay log 差异最小的候选，利用其他从库补全它的 relay log，再提升为主并把其余从库重新指向新主，最后执行 VIP 切换脚本。它支持异步和半同步复制，架构简单，在 MySQL 5.7 时代大量使用。

MHA 的局限也很明确：项目在 2018 年发布 0.58 后基本停止更新，对 MySQL 8.0 的新复制语法、GTID 场景和新的认证方式支持有限；Manager 依赖 SSH 免密和健康检查脚本，权限面大且本身是单点，通常还得配合额外工具做 Manager 高可用；切换靠外部脚本摘 VIP，如果脚本失败或网络分区判断不准，脑裂风险需要自行兜底。新项目不建议再选 MHA，存量系统应把它列入替换计划。

## MGR：让复制自带仲裁和选主

MySQL Group Replication 把复制组内的成员通过组通信系统（GCS/XCom）连接起来，事务提交前由组内多数派确认，采用类 Paxos 的共识协议保证一致性；认证阶段还会基于写集合检测并发事务冲突。常见的单主模式（`group_replication_single_primary_mode=ON`，也是默认值）下只有一个节点接受写，主节点故障由组内多数派自动选出新主，不需要外部 Manager 或 VIP，客户端通过 MySQL Router 或接入层找到新主。

MGR 的边界也要认清：只支持 InnoDB，表需要有主键或非空唯一键以支持行级认证；大事务受 `group_replication_transaction_size_limit`（默认约 150 MB）和流控限制，批量写入需要拆小；组内多数派存活才能选出主且接受写入，三节点部署跨三个可用区能容忍一个区故障，网络分区后少数派节点会变成只读并拒绝写入，这是防脑裂的正常行为，不是故障；跨机房的同步提交延迟等于到多数派节点的往返时间。`group_replication_consistency` 默认是 `EVENTUAL`，需要强一致读时可以按会话设置 `BEFORE` 或 `AFTER`，但要衡量延迟。日常更推荐用 InnoDB Cluster（MySQL Shell 管理 MGR，MySQL Router 做读写路由）把初始化、成员管理、备份路由串起来。

```ini
# MGR 单主模式，3 节点 my.cnf 关键项（server_id 与 local_address 各自不同）
[mysqld]
server_id=1
gtid_mode=ON
enforce_gtid_consistency=ON
binlog_format=ROW
log_replica_updates=ON
disabled_storage_engines="MyISAM,BLACKHOLE,FEDERATED,ARCHIVE,MEMORY"
plugin_load_add='group_replication.so'
group_replication_group_name="aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
group_replication_start_on_boot=OFF
group_replication_local_address="10.0.0.1:33061"
group_replication_group_seeds="10.0.0.1:33061,10.0.0.2:33061,10.0.0.3:33061"
group_replication_single_primary_mode=ON
group_replication_bootstrap_group=OFF
# 8.0.20 及更早版本还需要 binlog_checksum=NONE；8.0.21 起可用默认 CRC32
```

```sql
-- 仅首次初始化时在第一个节点执行一次 bootstrap，切记随后关闭
SET GLOBAL group_replication_bootstrap_group=ON;
START GROUP_REPLICATION;
SET GLOBAL group_replication_bootstrap_group=OFF;

-- 成员全部 ONLINE 后确认只有一个 PRIMARY
SELECT member_host, member_port, member_state, member_role
FROM performance_schema.replication_group_members;
```

另外，组内成员失联后默认会在过期超时后被驱逐，网络抖动时间较长时可能触发成员反复加入退出，需要结合 `group_replication_member_expel_timeout` 和流控参数调整。

## Orchestrator：拓扑感知的自动恢复

Orchestrator 通过轮询每台 MySQL 的复制状态发现主从拓扑，把拓扑和历史变更存到后端数据库；它支持 Raft 模式部署多个 Orchestrator 实例保证自身高可用，也可以通过 Consul 做选主。与 MHA 相比，它更强调“拓扑是动态的、可能很复杂”：支持多级级联复制、中间从库故障恢复（relocate）、优雅切换主库，通过 API 和 Web UI 查看拓扑；它也能识别部分 MGR 拓扑用于展示，但 MGR 的选主本身由组内完成，不归它管。自动恢复默认是关闭的，需要按集群显式开启，同时有防抖动窗口避免同一集群短时间反复切换。

自动故障转移由健康检查和恢复钩子驱动：检测到主库不可达后，按规则挑选候选从库，通常会过滤掉复制延迟过大、GTID 有 errant 事务、被标记为不可提升的节点，然后执行提升和重定向；前后钩子可以接入 VIP 漂移、DNS 更新或负载均衡下线。它本身无法解决脑裂，必须配合可靠的 fencing 手段。

```bash
# 查看拓扑、集群列表，确认状态后再触发恢复或调整拓扑
orchestrator-client -c topology -i db-1:3306
orchestrator-client -c clusters
orchestrator-client -c recover -i db-2:3306
orchestrator-client -c relocate -i db-3:3306 -d db-2:3306
```

## 选型顺序与上线前的演练

新建 MySQL 8.0 集群且能接受单主模式和多数派网络要求的，优先用 InnoDB Cluster（MGR + Shell + Router），把选主和路由交给官方组合。已有异步或半同步主从架构、需要处理复杂拓扑和中间节点故障的，用 Orchestrator 配合 fencing、GTID 和半同步。这里有个容易忽略的前提：只保留一套自动切换入口，不要让 Orchestrator 和 Shell 或其他平台同时控制同一组实例。MHA 只用于存量过渡。

无论选哪种，上线前都要盯紧几件事：半同步状态和复制延迟要有告警，不能让自动切换选到落后太多的节点；备份从从库做并记录 GTID，恢复时要处理好 GTID 冲突；读写分离的读流量要能感知延迟；定期做故障演练，模拟主库断电、网络分区和从库故障，验证 VIP、连接池重连和候选节点规则。高可用追求的是切换可预期、数据损失可度量、故障后能验证，不必执着于“永远不切”。

## 参考文档

- [MySQL 8.0 Reference Manual — Group Replication](https://dev.mysql.com/doc/refman/8.0/en/group-replication.html)
- [MySQL 8.0 Reference Manual — Semisynchronous Replication](https://dev.mysql.com/doc/refman/8.0/en/replication-semisync.html)
- [MySQL 8.0 Reference Manual — Replication with Global Transaction Identifiers](https://dev.mysql.com/doc/refman/8.0/en/replication-gtids.html)
- [Orchestrator Documentation — Topology Recovery](https://github.com/openark/orchestrator/blob/master/docs/topology-recovery.md)
- [GitHub Blog — MySQL High Availability at GitHub](https://blog.github.com/engineering/infrastructure/mysql-high-availability-at-github/)
