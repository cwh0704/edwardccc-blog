---
title: "MySQL 主从复制原理与实践"
date: 2020-04-22 21:07:00
description: "梳理 MySQL binlog 格式、主从复制线程模型、GTID 与半同步配置，分析复制延迟的常见成因和读写分离的一致性处理，并总结主从切换与重建时的边界问题。"
categories:
  - 数据与存储
tags:
  - MySQL
  - 高可用
cover: /img/covers/mysql-replication-principles.svg
---

凌晨收到从库延迟告警，主库 CPU 和 QPS 都正常，从库的延迟却从几秒涨到几十秒，`SHOW SLAVE STATUS` 里 `Seconds_Behind_Master` 时有时无，`Relay_Log_Space` 还在变大。业务侧已经在报列表数据比详情页旧。这类问题只有把复制链路拆开看，才能判断到底是网络、单线程回放、大事务还是从库自身负载的问题。

<!-- more -->

## 复制链路与 binlog 格式

MySQL 复制基于 binlog：主库的 dump 线程把 binlog 发给从库，从库的 IO 线程写入本地 relay log，SQL 线程再读取 relay log 回放。5.7 的主从默认按 `MASTER_LOG_FILE + MASTER_LOG_POS` 记录位点，也可以开启 GTID，直接用事务 ID 自动寻址。

binlog 有三种格式。`STATEMENT` 记录原始 SQL，体积小，但 `NOW()`、`UUID()`、不带 `ORDER BY` 的 `LIMIT` 这类不确定语句在从库执行结果可能不同，主从不一致风险高。`ROW` 记录每一行修改前后的镜像，回放确定，但批量更新会产生大量事件，`binlog_row_image` 影响记录的列，默认 FULL 能拿到完整行。`MIXED` 由 MySQL 按语句自行选择。5.7 默认已经是 `ROW`，新项目基本不需要改，但老实例升级时要检查这个全局变量，很多历史不一致的根因就是仍然跑着 STATEMENT。

## GTID、半同步与配置

开启 GTID 需要 `gtid_mode=ON`、`enforce_gtid_consistency=ON`，主从切换时不用再手算位点，只需指向新主库并设置 `MASTER_AUTO_POSITION=1`。半同步则是在主库提交路径上多等一步从库确认，5.7 支持 `rpl_semi_sync_master_wait_point` 选择 `AFTER_COMMIT` 或 `AFTER_SYNC`。默认的 AFTER_COMMIT 是在存储引擎提交之后等 ack，此时事务已经对其他会话可见；如果主库在这时崩溃，从库可能还没收到事务，切换到从库后就会出现“主库见过、新主没有”的丢事务窗口。AFTER_SYNC 把等待提前到提交引擎之前，能避免这种幽灵事务，代价是 ack 之前事务不可见。

另外半同步有超时降级：超过 `rpl_semi_sync_master_timeout`（默认 10 秒）没收到确认，主库会自动退回异步复制并在错误日志里告警。也就是说“开了半同步”不等于永远半同步，监控必须盯着半同步状态和降级次数。

```ini
# my.cnf（主从通用部分，server_id 每个实例必须不同）
[mysqld]
server_id=101
log-bin=mysql-bin
binlog_format=ROW
binlog_row_image=FULL
gtid_mode=ON
enforce_gtid_consistency=ON
sync_binlog=1
innodb_flush_log_at_trx_commit=1
```

```sql
-- 主库查看 binlog 与 GTID 状态
SHOW MASTER STATUS;
SHOW VARIABLES LIKE 'gtid_mode';

-- 从库基于 GTID 建立复制（密码用占位符）
CHANGE MASTER TO
  MASTER_HOST='10.0.0.12', MASTER_PORT=3306,
  MASTER_USER='repl', MASTER_PASSWORD='<password>',
  MASTER_AUTO_POSITION=1, MASTER_CONNECT_RETRY=10;
START SLAVE;
SHOW SLAVE STATUS\G
```

`sync_binlog=1` 和 `innodb_flush_log_at_trx_commit=1` 就是常说的“双一”，保证每次事务提交都刷 binlog 和 redo log，掉电不丢数据，但每次提交多了两次 fsync。对数据可靠性要求高的库基本是必选项，同时要接受它的写入延迟。

## 复制延迟从哪里来

回到开头的延迟。判断延迟先别只看 `Seconds_Behind_Master`：它比较的是 SQL 线程正在回放事件的源库时间戳与从库当前时间，IO 线程断了的时候它会是 NULL，SQL 线程空闲时又可能显示 0，而且受主从时钟偏差影响。真正端到端延迟一般用 `pt-heartbeat` 在主库定时写时间戳、从库读差值来测。

常见成因有几类。第一是单线程回放。5.7 默认只有一个 SQL 线程，主库多核并发写入，从库再快也只能串行追。5.7 支持并行复制，把 `slave_parallel_workers` 调大、`slave_parallel_type` 设为 `LOGICAL_CLOCK`，同一组提交的事务可以并行回放；后期小版本还能加 `slave_preserve_commit_order` 保证从库提交顺序与主库一致。不过单个大事务无法拆分，DDL 也只能单独等，所以并行复制救不了大事务。

第二就是大事务和 ROW 格式下没有索引的更新。主库一条 `UPDATE` 扫十万行，ROW 格式就会写十万行事件；从库回放时还要逐行检索，如果条件列没有索引，从库回放会触发全表扫描，一条 SQL 可能拖几分钟。处理方式是业务侧分批提交、补齐索引，同时控制单事务大小，把长事务拆成每批几千行。

第三是从库自身的负载。慢查询和大量分析 SQL 跟 SQL 线程抢 CPU、IO 和行锁，`Relay_Log_Space` 持续增长往往说明回放消费速度跟不上接收速度。需要把从库的慢查询管起来，必要时把报表查询迁到专门的只读实例。

针对读写分离的一致性，服务刚写完立刻读从库可能读到旧值。常见做法有两种：简单的是写后几秒内读主库；更精确的是在 GTID 模式下记下事务的 GTID，读从库前执行 `SELECT WAIT_FOR_EXECUTED_GTID_SET('gtid字符串', 1)`，返回 0 表示从库已经执行到这个点，超时就回退主库。这样读一致性和延迟解耦，比拍一个固定等待时间可靠。

## 故障切换与一致性边界

主库故障后的切换流程要保证两点：旧主不再接受写入，新主已经追平。手工切换时先对旧主设置 `super_read_only=ON` 阻止写入，再到目标从库确认 `Slave_SQL_Running=Yes` 且 `Seconds_Behind_Master=0` 与 relay log 已回放完，执行 `STOP SLAVE; RESET SLAVE ALL;` 后关闭 `read_only`，最后用 GTID 重新指向新主库，并把代理或配置里的写入地址切过去。生产上通常交给 MHA 或类似工具自动化，但脚本上的每一步都需要人工预演过。

几个容易忽略的边界：所有实例的 `server_id` 必须唯一，重复会导致 IO 线程报错或事件回环；`expire_logs_days` 设置过短时，从库停机超过保留期就缺少 binlog，GTID 也补不回来，只能用备份重建，所以备份要用 `mysqldump --single-transaction --master-data=2` 或物理备份记录一致位点；从库异常断电可能损坏 relay log，开启 `relay_log_recovery=ON` 可以在启动时丢弃损坏的 relay log 并从主库重拉；非事务表（MyISAM）在 ROW 模式下同样无法回滚，崩溃恢复后可能主从不一致，复制架构上应统一使用 InnoDB。

主从复制只能提供数据冗余和读扩展，并不等于高可用。故障检测、仲裁、代理切换、应用重连和脑裂防护都要补齐，才算一套能扛住主库故障的方案。
