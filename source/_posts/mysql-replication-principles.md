---
title: "MySQL 主从复制原理与实践"
date: 2020-04-22 21:07:00
description: "梳理 MySQL binlog 格式、主从复制线程模型、GTID 与半同步配置，分析复制延迟的常见成因和读写分离的一致性处理，并整理主从切换与重建时容易忽略的细节。"
categories:
  - 数据与存储
tags:
  - MySQL
  - 高可用
cover: /img/covers/mysql-replication-principles.svg
---

从库延迟告警很常见：主库 CPU 和 QPS 都正常，从库的延迟却从几秒涨到几十秒，`SHOW SLAVE STATUS` 里 `Seconds_Behind_Master` 时有时无，`Relay_Log_Space` 还在持续变大，业务侧已经能感觉到列表数据比详情页旧。这类问题要把整条复制链路拆开看，才能判断问题出在网络接收、单线程回放、大事务，还是从库自身负载过高。

<!-- more -->

## 复制链路与 binlog 格式

MySQL 复制基于 binlog：主库的 dump 线程把 binlog 推送给从库，从库的 IO 线程接收后写入本地 relay log，SQL 线程再读取 relay log 回放。5.7 默认按 `MASTER_LOG_FILE + MASTER_LOG_POS` 记录位点，也可以开启 GTID，用全局事务 ID 自动定位，切换时不需要手算文件名和偏移量。

binlog 有三种格式。`STATEMENT` 记录原始 SQL，体积小，但 `NOW()`、`UUID()`、不带 `ORDER BY` 和 `LIMIT` 的更新这类不确定语句在从库执行可能得到不同结果，主从不一致风险高。`ROW` 记录每一行修改前后的镜像，回放确定，但批量更新会产生大量事件；`binlog_row_image` 决定记录哪些列，默认 `FULL` 会带上完整前后镜像，改成 `MINIMAL` 虽然省空间，但回放时只带主键和变更列。

`MIXED` 由 MySQL 按语句选择记录格式，通常使用 STATEMENT，遇到不安全语句时切换为 ROW。MySQL 5.7.7 之后默认已经是 `ROW`，新建和升级实例都应核对实际配置，避免沿用旧的 STATEMENT 设置。

## GTID、半同步与配置

开启 GTID 需要 `gtid_mode=ON` 和 `enforce_gtid_consistency=ON`。复制时在从库设置 `MASTER_AUTO_POSITION=1`，从库会主动告诉主库自己已经执行过哪些 GTID，主库只补发缺失的事务，不用再手工维护文件名和位置。

从库如果未来可能被提升为主库，还应该打开 `log_slave_updates=ON`，把自己回放过的更新也写进本地 binlog，这样其他从库才能从新主库继续追数据；5.7 的 `slave_preserve_commit_order` 也依赖 `log_bin` 和 `log_slave_updates`。

半同步复制由插件实现，主从两端都要安装并启用：主库是 `semisync_master.so`，从库是 `semisync_slave.so`，对应的开关是 `rpl_semi_sync_master_enabled` 和 `rpl_semi_sync_slave_enabled`。主库在事务提交路径上等至少一个从库确认收到并写入 relay log 后才返回，等待点由 `rpl_semi_sync_master_wait_point` 控制。

MySQL 5.7.2 起默认是 `AFTER_SYNC`：主库把事务写进 binlog 并刷盘、等从库确认之后，才提交存储引擎并返回客户端结果，所以主库崩溃切换到从库时，已提交的事务不会丢，也不会出现其他会话提前看到未确认提交的情况。

`AFTER_COMMIT` 是旧版本的行为，也是在 5.7 里可以显式选回的模式：主库先提交存储引擎，再去等从库确认。提交之后到收到 ack 之前，事务已经对其他会话可见；如果主库在这个窗口崩溃，而事务又没能传到从库，切换后就会出现“旧主上有人看到过、新主上却没有”的幽灵事务。除非有兼容性要求，一般保留 5.7 默认的 `AFTER_SYNC`。

半同步还有超时降级：超过 `rpl_semi_sync_master_timeout`（默认 10000 毫秒，即 10 秒）没收到确认，主库会自动退回异步复制，并在错误日志里告警；等有半同步从库追上来后会自动恢复。“开了半同步”并不等于永远处于半同步状态，监控还要同时盯住 `Rpl_semi_sync_master_status`、确认次数和超时降级计数。

```ini
# my.cnf（主从通用部分，server_id 每个实例必须不同）
[mysqld]
server_id=101
log-bin=mysql-bin
binlog_format=ROW
binlog_row_image=FULL
gtid_mode=ON
enforce_gtid_consistency=ON
log_slave_updates=ON
# 半同步插件：主库用 semisync_master.so，从库用 semisync_slave.so
plugin-load=rpl_semi_sync_master=semisync_master.so;rpl_semi_sync_slave=semisync_slave.so
rpl_semi_sync_master_enabled=ON
rpl_semi_sync_slave_enabled=ON
sync_binlog=1
innodb_flush_log_at_trx_commit=1
```

```sql
-- 主库查看 binlog 与 GTID 状态
SHOW MASTER STATUS;
SHOW VARIABLES LIKE 'gtid_mode';
SHOW STATUS LIKE 'Rpl_semi_sync_master_status';

-- 从库基于 GTID 建立复制（密码用占位符）
CHANGE MASTER TO
  MASTER_HOST='10.0.0.12', MASTER_PORT=3306,
  MASTER_USER='repl', MASTER_PASSWORD='<password>',
  MASTER_AUTO_POSITION=1, MASTER_CONNECT_RETRY=10;
START SLAVE;
SHOW SLAVE STATUS\G
```

`sync_binlog=1` 和 `innodb_flush_log_at_trx_commit=1` 就是常说的“双一”，保证每次事务提交都刷 binlog 和 redo log，掉电不丢已提交数据，代价是每次提交多了两次 fsync。对数据可靠性要求高的库基本是必选项，同时要接受它带来的写入延迟。

`SHOW SLAVE STATUS` 里重点看 `Slave_IO_Running`、`Slave_SQL_Running`、`Last_IO_Error`、`Last_SQL_Error`、`Master_Log_File`/`Read_Master_Log_Pos`、`Relay_Log_File`/`Relay_Log_Pos` 以及 `Retrieved_Gtid_Set` 和 `Executed_Gtid_Set`，
这些字段能把“接收慢”和“回放慢”区分开。

## 复制延迟从哪里来

先别只看 `Seconds_Behind_Master`。它是源库事件时间戳与从库当前时间的差值：IO 线程或 SQL 线程停止时会是 NULL，SQL 线程追平后等待新事件时是 0；它还受主从时钟偏差影响，也无法反映网络中断前已经堆在 relay log 里没回放的部分。要测端到端延迟，更可靠的是在主库用一张心跳表定时写入当前时间，从库定期读取并计算差值，这种方式把网络、接收和回放都包含在内。

回放并发度不足会造成复制积压。5.7 默认只有一个 SQL 线程，主库并发写入的事务需要在从库串行回放。5.7 支持并行复制：增大 `slave_parallel_workers`，把 `slave_parallel_type` 设为 `LOGICAL_CLOCK`，同一组提交的事务可以并行回放；

如果还设置了 `slave_preserve_commit_order=ON`，从库会按主库提交顺序对外可见，避免并行回放产生提交顺序空洞，但它要求 `slave_parallel_type=LOGICAL_CLOCK` 且开启 `log-bin`、`log_slave_updates`。单个大事务无法拆分，DDL 也只能单独等待，增加回放并发度不能缩短这些串行工作。

大事务和 ROW 格式下没有合适索引的更新会把延迟放大。主库一条 `UPDATE` 扫十万行，ROW 格式就会写十万行事件；从库回放时要逐行定位对应记录，如果表没有主键，或者筛选列没有索引，可能退化成每行一次全表扫描，一条 SQL 能拖几分钟。

5.7 的 `slave_rows_search_algorithms` 默认是 `TABLE_SCAN,INDEX_SCAN`，可以改成 `INDEX_SCAN,HASH_SCAN`，让回放先建哈希表再匹配行，显著缓解无主键表的延迟；同时在业务侧分批提交、补齐索引，控制单事务大小。

从库自身的负载也常被忽略。慢查询、报表和大量分析 SQL 会跟 SQL 线程抢 CPU、IO 和行锁，`Relay_Log_Space` 持续增长往往说明回放消费速度跟不上接收速度。需要管住从库的慢查询，必要时把报表查询迁到专门的只读实例，或者给从库单独调配资源。

另一个容易漏掉的是网络和磁盘：主库 binlog 生成速度超过带宽，或者从库写 relay log 的磁盘跟不上，会表现为 `Master_Log_File` 与 `Relay_Log_File` 差距越来越大，而 SQL 线程并没有积压。

读写分离的一致性要靠应用配合。服务刚写完立刻读从库可能读到旧值，简单做法是写后短时间内强制读主库；更精确的做法是开启 GTID 后记下这次写事务的 GTID，读从库前执行 `SELECT WAIT_FOR_EXECUTED_GTID_SET('gtid字符串', 1)`，返回 0 表示从库已经执行到该事务，返回 1 表示等待超时，再回退主库读取。

这个函数从 5.7.5 开始提供，超时参数单位是秒；它等的是从库 `gtid_executed` 包含给定集合，所以要传事务对应的 GTID 集合，不能随意拼一个。读请求按目标 GTID 是否已执行来决定是否读取从库，避免仅凭固定等待时间判断复制进度。

## 主库故障切换与重建注意点

主库故障后的切换要保证两点：旧主不再接受写入，新主已经追平。手工切换时先对旧主执行 `SET GLOBAL super_read_only=ON`，拦住包括 SUPER 权限在内的所有写入；再到目标从库确认 `Slave_IO_Running` 和 `Slave_SQL_Running` 都是 Yes，`Seconds_Behind_Master=0`，`Executed_Gtid_Set` 已经包含已接收的 GTID。

然后在目标从库执行 `STOP SLAVE; RESET SLAVE ALL;`，关闭 `super_read_only` 和 `read_only`（`SET GLOBAL super_read_only=OFF; SET GLOBAL read_only=OFF;`，只关前者可能还会残留只读），再把其他从库和代理指向新主库。生产上通常交给 MHA 或类似工具自动化，但脚本里的每一步都要提前演练，尤其是旧主恢复后如何以从库身份重新加入。

还有几个容易忽略的限制：所有实例的 `server_id` 必须唯一，重复会导致 IO 线程报错或事件回环。`expire_logs_days` 设置过短时，从库停机超过保留期就会缺少 binlog，GTID 也补不回来，只能用备份重建；

所以备份要么用 `mysqldump --single-transaction --master-data=2`（`--single-transaction` 在 InnoDB 下提供一致性快照，`--master-data` 会短暂加全局读锁记录位点），要么用物理备份记录一致位点。

GTID 模式下 mysqldump 默认还会写入 `SET @@GLOBAL.GTID_PURGED`，导入前要确认目标实例的 `gtid_executed` 状态符合预期，否则应使用 `--set-gtid-purged=OFF` 并自行配置复制起点，避免快照里已有的事务被重复执行。

从库异常断电可能损坏 relay log，开启 `relay_log_recovery=ON` 可以在启动时丢弃损坏的 relay log 并从主库重新拉取，减少手工修复。非事务表（MyISAM）在 ROW 模式下同样无法回滚，从库崩溃恢复后可能出现部分应用；复制架构上应统一使用 InnoDB。主从复制提供数据冗余和读扩展，高可用还需配套故障检测、多数派仲裁、代理切换、应用重连和脑裂防护，并验证主库故障后的恢复流程。

## 参考文档

- [MySQL 8.0 Reference Manual: Setting Up Binary Log File Position Based Replication](https://dev.mysql.com/doc/refman/8.0/en/replication-howto.html)
- [MySQL 8.0 Reference Manual: Semisynchronous Replication](https://dev.mysql.com/doc/refman/8.0/en/replication-semisync.html)
- [MySQL 8.0 Reference Manual: Statement-Based and Row-Based Replication](https://dev.mysql.com/doc/refman/8.0/en/replication-sbr-rbr.html)
- [MySQL 8.0 Reference Manual: Replication with Global Transaction Identifiers](https://dev.mysql.com/doc/refman/8.0/en/replication-gtids.html)
- [Percona Blog: How Does MySQL Replication Really Work?](https://www.percona.com/blog/how-does-mysql-replication-really-work/)
