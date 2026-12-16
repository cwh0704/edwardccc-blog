---
title: "MySQL 高可用：MHA、MGR 与 Orchestrator"
date: 2024-11-08 12:16:00
description: "比较 MHA、MGR 与 Orchestrator 的故障检测机制、选主切换流程和一致性保证，结合配置示例讨论复制延迟、半同步退化与脑裂防护等落地要点。"
categories:
  - 数据与存储
tags:
  - MySQL
  - 高可用
cover: /img/covers/mysql-high-availability-mha-mgr.svg
---

之前一次主库演练让我印象深刻：监控在十几秒后判定主库失联，自动把一台从库提升为主，业务恢复连接后却发现最近一批订单查不到。原因不复杂，异步复制下从库本来就有延迟，选主逻辑只看了“活着”，没看 relay log 落后多少。这也说明 MySQL 高可用不是装个切换工具就结束了，RPO 和 RTO 的上限由复制方式和切换策略共同决定。

MHA、MGR 和 Orchestrator 是这些年最常见的三类方案，但它们所处的年代和解决的问题并不相同，下面按机制和落地注意事项分别梳理。

<!-- more -->

## 复制基础与一致性的前提

MySQL 默认复制是异步的：主库写完 binlog 就返回，从库的 IO 线程拉 binlog 写 relay log，SQL 线程回放。主库宕机时，已提交但还没传到从库的事务会丢，这是 RPO 大于 0 的根源。半同步复制要求至少一个从库收到 binlog 并应答，主库才向客户端返回；但 `AFTER_SYNC` 和 `AFTER_COMMIT` 等待点不同，而且半同步超时后默认会退化成异步，监控里 `Rpl_semi_sync_master_status` 变成 OFF 时，其实已经进入有丢数据风险的窗口，必须告警。

复制延迟直接影响切换后的数据完整性。`Seconds_Behind_Master` 在并行复制下并不准确，更好的是基于 GTID 的心跳表或 `performance_schema` 里的事务延迟。开启 GTID 后从库可以用 `MASTER_AUTO_POSITION=1` 自动找位点，切换不必手工计算 binlog 文件名和偏移，这几乎是现代高可用方案的共同前提。另外，旧主库失联不代表进程死亡，网络分区时必须能通过 VIP 摘除、设置 `read_only` 或关机等方式隔离，否则会形成双主写入的脑裂。

## MHA：经典的异步主从切换

MHA 由 Manager 节点和每台 MySQL 上的 node 脚本组成，Manager 通过 SSH 检查节点健康，主库故障时从存活的从库中选出 relay log 差异最小的候选，利用其他从库补全它的 relay log，再提升为主并把其余从库重新指向新主，最后执行 VIP 切换脚本。它支持异步和半同步复制，架构简单，在 MySQL 5.7 时代大量使用。

但 MHA 的局限也很明确：项目多年前就基本停止维护，社区没有新版本适配 MySQL 8.0 的复制语法变化；Manager 依赖 SSH 免密和健康检查脚本，权限面大且本身是单点，通常还得配合额外工具做 Manager 高可用；切换靠外部脚本摘 VIP，如果脚本失败或网络分区判断不准，脑裂风险需要自行兜底。新项目我不会再选 MHA，老系统应把它列入替换计划。

## MGR：让复制自带仲裁和选主

MySQL Group Replication 把复制组内的成员通过组通信系统连接起来，事务提交前由组内多数派确认，采用类似 Paxos 的协议保证一致性；认证阶段还会检测并发事务冲突。常见的单主模式（`group_replication_single_primary_mode=ON`）下只有一个节点接受写，主节点故障由组内多数派自动选出新主，不需要外部 Manager 或 VIP 也能完成角色切换，客户端通过 MySQL Router 或接入层找到新主。

MGR 的边界也要认清：只支持 InnoDB，且表需要有主键或等价唯一键以支持行级认证；大事务受组通信和流控限制；要求多数派存活，三节点部署跨三个可用区能容忍一个区故障，但网络分区后少数派节点会变成只读而拒绝写入，这是防脑裂的正常行为，不是故障；跨机房的同步提交延迟等于到多数派节点的往返时间。日常更推荐用 InnoDB Cluster（MySQL Shell 管理 MGR，MySQL Router 做读写路由）把初始化、成员管理、备份路由串起来。

```ini
# MGR 单主模式，3 节点 my.cnf 关键项（server_id 与 local_address 各自不同）
[mysqld]
server_id=1
gtid_mode=ON
enforce_gtid_consistency=ON
binlog_format=ROW
log_replica_updates=ON
plugin_load_add='group_replication.so'
group_replication_group_name="aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
group_replication_start_on_boot=OFF
group_replication_local_address="10.0.0.1:33061"
group_replication_group_seeds="10.0.0.1:33061,10.0.0.2:33061,10.0.0.3:33061"
group_replication_single_primary_mode=ON
group_replication_bootstrap_group=OFF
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

## Orchestrator：拓扑感知的自动恢复

Orchestrator 通过轮询每台 MySQL 的复制状态发现主从拓扑，把拓扑和历史变更存到后端数据库；它支持 Raft 模式部署多个 Orchestrator 实例保证自身高可用。与 MHA 相比，它更强调“拓扑是动态的、可能很复杂”：支持多级级联复制、中间从库故障恢复（relocate）、优雅切换主库、通过 API 和 Web UI 查看拓扑，并且能配合 MGR 或普通主从使用。

自动故障转移由健康检查和恢复钩子驱动：检测到主库不可达后，按规则挑选候选从库，通常会过滤掉复制延迟过大、GTID 有 errant 事务或不在候选名单中的节点，然后执行提升和重定向，前后钩子可以接入 VIP 漂移、DNS 更新或负载均衡下线。它本身无法解决脑裂，必须配合可靠的 fencing 手段。

```bash
# 查看拓扑、集群列表和手动恢复前确认候选节点（示例主机名）
orchestrator-client -c topology -i db-1:3306
orchestrator-client -c clusters
orchestrator-client -c recover -i db-2:3306
orchestrator-client -c relocate -i db-3:3306 -d db-2:3306
```

## 怎么选与落地坑点

我的判断是：新建 MySQL 8.0 集群且能接受单主模式和多数派网络要求，优先用 InnoDB Cluster（MGR + Shell + Router），把选主和路由交给官方组合；已有异步或半同步主从架构、需要处理复杂拓扑和中间节点故障的，用 Orchestrator 配合 fencing、GTID 和半同步，注意只保留一套自动切换入口，不要让它和 Shell/其他平台同时控制同一组实例；MHA 仅用于存量过渡。

无论选哪种，落地时盯紧几件事：半同步状态和复制延迟要有告警，不能让自动切换选到落后太多的节点；备份从从库做并记录 GTID，避免恢复后 GTID 冲突；读写分离的读流量要能感知延迟；定期做故障演练，模拟主库断电、网络分区和从库故障，验证 VIP、连接池重连和候选节点规则。高可用的目标不是“永远不切”，而是切换可预期、数据损失可度量、故障后能验证。
