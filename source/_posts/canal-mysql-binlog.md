---
title: "Canal 监听 MySQL Binlog 的实践"
date: 2020-07-24 23:48:00
description: "讲清 Canal 模拟 MySQL 从库拉取 binlog 的工作原理、服务端与客户端配置方式，并分析位点管理、重复投递、顺序保证以及全量加增量同步中的一致性问题。"
categories:
  - 数据与存储
tags:
  - Canal
  - MySQL
cover: /img/covers/canal-mysql-binlog.svg
---

业务代码里双写 MySQL 和 ES 听起来简单，实际很快会遇到两个问题：一次 ES 抖动就会把商品编辑接口拖慢好几秒；运营直接改库、跑批脚本刷的数据又不经过业务代码，永远同步不过去。改成监听 binlog，用 Canal 把数据库变更统一投递到消息队列，再由消费端按需写 ES 和缓存，可以把同步链路从写路径里解耦出来。这条链路的原理、配置和常见问题可以分开看。

<!-- more -->

## Canal 模拟从库的方式

Canal 的核心思路很直接：MySQL 主从复制时，从库通过 dump 协议向主库请求 binlog，主库会持续推送事件。Canal 在 MySQL 看来就是一个从库，它会带一个唯一的 `server_id`，发送 `COM_BINLOG_DUMP` 命令，指定起始的 binlog 文件名和位点（也可以基于 GTID），然后接收并解析主库推送的事件流。

服务端内部大致分几层：EventParser 负责和 MySQL 交互并解析 binlog 原始事件，EventSink 做过滤和分发，EventStore 用一个环形缓冲区暂存解析结果供下游拉取，MetaManager 负责持久化消费位点和表结构信息。

消费形式有两种：客户端通过 Canal 协议（默认 TCP）拉取并确认位点，或者 1.1.x 的服务端直接把解析好的消息投递到 Kafka、RocketMQ 等消息队列；canal-adapter 则适配 ES、RDBMS 等常见目标。内存缓冲区的默认大小是 16384 个槽位、每槽 1KB，约 16MB，大事务或消费过慢时容易把缓冲区顶满，需要关注延迟监控。

前提是 MySQL 的 binlog 配置正确。必须使用 `ROW` 格式，推荐 `binlog_row_image=FULL`，否则 update/delete 事件里拿不到完整行镜像，同步搜索索引时无法还原整条文档。Canal 使用的账号至少需要 `REPLICATION SLAVE`、`REPLICATION CLIENT` 权限，以及访问业务库的读取权限。

```ini
# MySQL 侧 my.cnf 示例
[mysqld]
server_id=3001
log-bin=mysql-bin
binlog_format=ROW
binlog_row_image=FULL
expire_logs_days=7
```

```properties
# canal.properties（服务端全局配置）
canal.destinations=product_sync
canal.serverMode=tcp

# conf/product_sync/instance.properties（单个实例）
canal.instance.master.address=10.0.0.12:3306
canal.instance.dbUsername=canal
canal.instance.dbPassword=<password>
canal.instance.filter.regex=shop\\.t_product,shop\\.t_sku
canal.instance.mysql.slaveId=2101
canal.instance.tsdb.enable=true
# 明确指定起始位点；不配置时默认从主库当前位点（show master status）开始
canal.instance.master.journal.name=mysql-bin.000123
canal.instance.master.position=456789
# 使用 GTID 时改为 canal.instance.gtidon=true，并配置 canal.instance.master.gtid
```

每个 Canal 实例的 `slaveId` 必须和真实从库以及其他 Canal 实例错开，冲突时主库会拒绝连接或者实例之间互相踢掉；新版本不手工配置时也会自动生成，但排查多实例冲突时要记得检查。`filter.regex` 用 Perl 正则在服务端过滤库表，提前过滤掉无关表可以显著减少解析和网络开销。

起始位点也容易出错：没有已有位点文件、又没有配置 `journal.name`、`position`、`timestamp` 或 GTID 时，Canal 默认从主库当前位点开始，历史数据不会被扫一遍，做全量加增量同步时要把起点显式写进配置。

## 客户端消费示例

Java 客户端用 `CanalConnector` 拉取消息，拿到的是 protobuf 序列化的 `Entry`，行数据事件需要再解析成 `RowChange`。DDL 事件的 `isDdl` 为 true、`sql` 字段带原始 DDL，要和普通行事件分开处理：

```java
CanalConnector connector = CanalConnectors.newClusterConnector(
    "10.0.0.31:2181", "product_sync", "", "");
connector.connect();
connector.subscribe("shop\\.t_product,shop\\.t_sku");
try {
    while (running) {
        Message message = connector.getWithoutAck(200); // 最多拉 200 条
        long batchId = message.getId();
        if (batchId == -1 || message.getEntries().isEmpty()) {
            continue;
        }
        try {
            for (CanalEntry.Entry entry : message.getEntries()) {
                if (entry.getEntryType() != CanalEntry.EntryType.ROWDATA) {
                    continue; // 事务边界、心跳等非行数据事件直接跳过
                }
                RowChange rowChange = CanalEntry.RowChange.parseFrom(entry.getStoreValue());
                String table = entry.getHeader().getTableName();
                if (rowChange.getIsDdl()) {
                    // DDL 需要消费端显式处理，例如更新 ES mapping，不能当行数据套
                    indexService.applyDdl(table, rowChange.getSql());
                    continue;
                }
                for (CanalEntry.RowData rowData : rowChange.getRowDatasList()) {
                    indexService.apply(table, rowChange.getEventType(), rowData);
                }
            }
            connector.ack(batchId); // 整批处理成功后再确认位点
        } catch (Exception e) {
            connector.rollback(batchId); // 处理失败回滚，下次从批首重试
            throw e;
        }
    }
} finally {
    connector.disconnect();
}
```

`getWithoutAck` 加 `ack` 的组合意味着至少一次投递：如果处理完还没来得及 ack 进程就退出，下次会从上次已确认的位置重新拉取，这一批消息会被再消费一遍；异常时主动 `rollback` 能让位点不要越过失败批次。因此下游写入需要幂等，比如 ES 按文档 ID 做覆盖写，或者按更新时间、版本号拒绝旧事件覆盖新值，ES 的 external version 也能帮忙挡住倒退版本。

## 位点、顺序与重复投递

Canal 服务端会把解析位点和最终被客户端 ack 的消费位点分开持久化：默认的生产实例配置通过 ZooKeeper 保存并协调主备，单机快速启动可以用内存或本地文件模式，重启后位点会不会丢取决于选用的 instance 配置。服务端和客户端都要正确 ack，位点才会稳步推进；主备切换时，备用节点可能从稍早的位点开始投递，重复事件由下游的业务键或版本号幂等逻辑处理。

如果使用 serverMode 直接投递到 Kafka，则不再有 Canal 客户端的 ack，可靠性取决于 MQ 生产者的确认配置和下游消费者的位点管理。

顺序方面，binlog 的记录顺序就是事务提交顺序，单实例内 Canal 也是按顺序解析和投递的，大体能保证同一行变更的先后关系。但一旦进入消费端多线程处理，或者投递到多分区 MQ，就必须按主键或业务键做分区：Canal 1.1.3 之后可以用 `canal.mq.partitionHash` 配置散列规则，例如 `shop\\..*:$pk$` 表示按表主键哈希。

这里有个细节，开启哈希分区后，某些无法识别库表或约束的语句，以及部分 MQ Sender 实现里的 DDL 事件，会被固定投递到 0 号分区，所以如果业务依赖 DDL 与数据事件的严格顺序，要专门设计变更流程，不能假设它们一定在同一分区按序到达。

DDL 还有一层限制：Canal 会解析 DDL 来更新内部表结构快照，但 DDL 本身不会自动同步到下游索引或数仓表；加字段后历史数据不会重新回放，通常要单独处理 schema 变更并补跑全量。下游同步还有几类问题需要提前处理。无主键表没有可靠的行标识，update/delete 的行事件无法映射到下游文档，存在重复行时更麻烦，所以同步表都要有主键或唯一键；开启主键分区后，无主键表还会全部落到 0 号分区造成倾斜。

大事务会生成很长的 binlog 事件序列，Canal 解析和缓冲会占用大量内存，事务事件超过配置阈值时还可能被拆分成多次提交，业务上要拆批提交。binlog 保留时间也要留足：Canal 停机或卡住超过 `expire_logs_days`，需要的 binlog 已经被清理，只能走全量重建，所以位点延迟和 Canal 进程状态必须监控告警。

另外 `binlog_row_image=MINIMAL` 时 update 事件只带主键和变更列，下游拿不到完整行，做文档覆盖会丢字段，这也是要求 FULL 的原因。

## 全量加增量的衔接

新接一个表时，历史数据不能只靠 binlog，需要先做一次全量导入，再平滑切到增量。常见流程是用 `mysqldump --single-transaction --master-data=2` 导出快照，导出的 SQL 注释里会记录一致位点：

```bash
mysqldump -h 10.0.0.12 -u backup -p \
  --single-transaction --master-data=2 --set-gtid-purged=OFF \
  shop t_product t_sku > product_base.sql

# 查看记录下的 binlog 文件与位点，Canal 从这里开始订阅
grep 'CHANGE MASTER TO' product_base.sql
```

`--single-transaction` 在 InnoDB 下提供一致性快照，`--master-data=2` 会短暂加全局读锁记录位点，并把位点以注释形式写进备份文件。把快照导入下游后，再让 Canal 从这个位点开始消费增量，两者在理论上能接上：快照反映的是位点时刻的状态，之后的变更由 binlog 补齐。

实际要注意：导出窗口内避免 DDL；快照导完到消费端正常跟上之间产生的早期增量消息要和全量导入的写入做好幂等，最好按主键版本号比较，避免旧快照覆盖新增量，或者全量导入期间暂停消费、导入完成后从快照位点继续追；开启 GTID 时备份文件默认还会带上 `SET @@GLOBAL.GTID_PURGED`，导入前要确认目标库的 `gtid_executed` 状态匹配，否则用 `--set-gtid-purged=OFF` 并手工处理起点。

如果 Canal 配置了 GTID 模式，起点可以直接用 `canal.instance.master.gtid` 指定，省去文件位点名和偏移量的换算。

监听 binlog 将同步逻辑移出业务写路径，也能接收直接改库和跑批产生的变更；代价是额外的监控链路与异步同步延迟；对搜索索引、缓存失效、数据仓库这类允许秒级延迟的场景，这套取舍更合适，而对需要强一致的交易主流程，仍然应该以数据库本身为准。

## 参考文档

- [Canal Wiki: Introduction](https://github.com/alibaba/canal/wiki/Introduction)
- [Canal Wiki: ClientExample](https://github.com/alibaba/canal/wiki/ClientExample)
- [Canal Wiki: QuickStart](https://github.com/alibaba/canal/wiki/QuickStart)
- [MySQL 8.0 Reference Manual: The Binary Log](https://dev.mysql.com/doc/refman/8.0/en/binary-log.html)
- [Perkins4j2 的技术博客: Canal 日志增量订阅和消费](https://perkins4j2.github.io/posts/53545/)
