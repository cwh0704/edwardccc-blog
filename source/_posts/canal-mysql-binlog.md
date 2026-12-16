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

给搜索服务同步商品数据时，最早是在业务代码里双写：更新完 MySQL 再调一次 ES 接口。上线后遇到两个问题：一次 ES 抖动把商品编辑接口拖慢了好几秒，而且运营人员直接改库修的数据、跑批脚本刷的数据永远同步不过去。后来改成监听 binlog，用 Canal 把数据库变更统一投递到消息队列，再由消费端按需写 ES 和缓存。这篇整理一下它的原理、配置和实际使用中的边界。

<!-- more -->

## Canal 是怎么假装成从库的

Canal 的核心思路很朴素：MySQL 主从复制时，从库通过 dump 协议向主库请求 binlog，主库会持续推送事件。Canal 在 MySQL 看来就是一个从库，它会分配一个唯一的 `server_id`，发送 `COM_BINLOG_DUMP` 命令，指定起始的 binlog 文件名和位点（也可以基于 GTID），然后接收并解析主库推送的 binlog 事件流。

服务端内部大致分几层：EventParser 负责和 MySQL 交互并解析 binlog 原始事件，EventSink 做过滤和分发，EventStore 用一个环形缓冲区暂存解析结果供下游拉取，MetaManager 负责持久化消费位点和表结构信息。消费形式有两种：客户端通过 Canal 协议（默认 TCP）拉取并确认位点，或者 1.1.x 的服务端直接把解析好的消息投递到 Kafka 等消息队列；官方也提供 canal-adapter 适配 ES、RDBMS 等常见目标。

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
```

每个 Canal 实例的 `slaveId` 必须唯一，不能和真实从库或其他 Canal 实例冲突，否则主库会拒绝或互相踢掉连接。`filter.regex` 用正则在服务端过滤库表，提前过滤掉无关表可以显著减少解析和网络开销。

## 客户端消费示例

Java 客户端用 `CanalConnector` 拉取消息，拿到的是 protobuf 序列化的 `Entry`，行数据事件需要再解析成 `RowChange`：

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
        for (CanalEntry.Entry entry : message.getEntries()) {
            if (entry.getEntryType() != CanalEntry.EntryType.ROWDATA) {
                continue; // 事务边界、心跳等非行数据事件直接跳过
            }
            RowChange rowChange = CanalEntry.RowChange.parseFrom(entry.getStoreValue());
            String table = entry.getHeader().getTableName();
            for (CanalEntry.RowData rowData : rowChange.getRowDatasList()) {
                indexService.apply(table, rowChange.getEventType(), rowData);
            }
        }
        connector.ack(batchId); // 整批处理成功后再确认位点
    }
} finally {
    connector.disconnect();
}
```

`getWithoutAck` 加 `ack` 的组合意味着至少一次投递：如果处理完还没来得及 ack 进程就退出，下次会从上次已确认的位置重新拉取，这一批消息会被再消费一遍。所以下游的写入必须是幂等的，比如 ES 按文档 ID 做覆盖写，或者按更新时间、版本号拒绝旧事件覆盖新值。

## 位点、顺序和一致性边界

Canal 服务端默认会把位点保存在实例目录的 `meta.dat` 等文件中，集群模式则借助 ZooKeeper 协调主备和位点。服务端和客户端都要正确 ack，位点才会稳步推进。主备切换时，备用节点可能从稍早的位点开始投递，重复是常态，丢数据反而少见得多。

顺序方面，binlog 的记录顺序就是事务提交顺序，单实例内 Canal 也是按顺序解析和投递的，大体能保证同一行变更的先后关系。但一旦进入消费端多线程处理，或者投递到多分区 MQ，就必须按主键或业务键做分区，否则同一个商品的创建、更新、删除可能乱序执行。DDL 则需要特别注意：Canal 会解析 DDL 来更新内部表结构快照，但 DDL 本身不会自动同步到下游索引或数仓表；加字段后历史数据不会重新回放，通常要单独处理 schema 变更并补跑全量。

几个常见的坑：一是无主键表。没有主键时，update/delete 的行事件无法可靠映射到下游文档，尤其是重复行场景，基本要求所有同步表都有主键或唯一键；二是大事务。一个事务更新几十万行会生成很长的 binlog 事件序列，Canal 解析和缓冲时会占用大量内存，可能触发缓冲上限或造成延迟，业务上要拆批提交；三是 binlog 保留时间。Canal 停机或卡住超过 `expire_logs_days`，需要的 binlog 已经被清理，只能走全量重建，所以位点延迟和 Canal 进程状态必须监控告警；四是 `binlog_row_image=MINIMAL` 时 update 事件只带主键和变更列，下游拿不到完整行，做文档覆盖会丢字段，这也是要求 FULL 的原因。

## 全量加增量的衔接

新接一个表时，历史数据不能只靠 binlog，需要先做一次全量导入，再平滑切到增量。常见流程是用 `mysqldump --single-transaction --master-data=2` 导出快照，导出的 SQL 注释里会记录一致位点：

```bash
mysqldump -h 10.0.0.12 -u backup -p \
  --single-transaction --master-data=2 --set-gtid-purged=OFF \
  shop t_product t_sku > product_base.sql

# 查看记录下的 binlog 文件与位点，Canal 从这里开始订阅
grep 'CHANGE MASTER TO' product_base.sql
```

`--single-transaction` 在 InnoDB 下提供一致性快照，`--master-data=2` 把位点以注释形式写进备份文件。把快照导入下游后，再让 Canal 从这个位点开始消费增量，两者在理论上能接上：快照反映的是位点时刻的状态，之后的变更由 binlog 补齐。实际要注意导出窗口内避免 DDL，以及下游写入同样幂等，防止全量导入和早期增量消息交错时互相覆盖。相比业务双写，监听 binlog 解耦了写路径、能覆盖所有改库方式，代价是多了一套需要监控的中间链路和最终一致的延迟；对搜索索引、缓存失效、数据仓库这类允许秒级延迟的场景，这套取舍非常划算，而对需要强一致的交易主流程，仍然应该以数据库本身为准。
