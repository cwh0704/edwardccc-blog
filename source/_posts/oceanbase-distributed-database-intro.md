---
title: "OceanBase 初体验：分布式数据库的兼容性"
date: 2022-03-08 22:37:00
description: "从 OceanBase 社区版 MySQL 模式的兼容性验证入手，梳理 Paxos 多副本、分区路由、LSM 存储和全局时间戳，总结隔离级别、自增与高级特性迁移时的注意点。"
categories:
  - 数据与存储
tags:
  - OceanBase
  - 分布式数据库
cover: /img/covers/oceanbase-distributed-database-intro.svg
---

把一套 MySQL 5.7 的建表脚本和常见查询搬到 OceanBase 社区版 3.x 的 MySQL 模式下，大部分 SQL 确实不用改就能执行。但有几处行为差异比语法更值得提前验证：默认隔离级别、分布式自增的连续性、分区表上的唯一约束，以及外键、触发器这些高级特性的支持边界。兼容 MySQL 协议和“像 MySQL 一样用”之间还隔着一段距离，把初次测试时遇到的点逐项记下来。

<!-- more -->

## Paxos 副本、分区与 OBProxy

OceanBase 集群由若干 OBServer 组成，按 Zone 划分故障域，每个租户拥有独立的资源规格和数据库，兼容模式在建租户时选择 MySQL 或 Oracle。用户表在底层被切成多个分区，每个分区默认有多个副本（常见是三副本部署），副本之间通过 Multi Paxos 协议复制 CLog 日志，写入必须得到多数派确认才算提交，因此已提交事务不会因为少数节点宕机而丢失。

每个分区都有一个 leader 负责强一致读写，默认情况下读请求也走 leader。备副本可以承担弱一致性读：在会话中执行 `SET ob_read_consistency = 'WEAK'`，或者在 SQL 里加 `/*+ READ_CONSISTENCY(WEAK) */` Hint，OBProxy 就会把读请求路由到同步进度满足要求的备副本。弱一致读有界旧保护，由 `max_stale_time_for_weak_consistency` 控制，默认 5 秒；落后超过阈值的副本不会被选中，两个备副本都超时则回退到主副本。

客户端一般不直连 OBServer，而是连接无状态的 OBProxy（默认端口 2883；OBServer 的 SQL 端口默认 2881），由它解析 SQL、根据表名和分区键把请求路由到目标分区的 leader 所在节点。这样做的好处是应用侧配置简单，扩容或副本迁移时路由变化对业务透明；代价是多了一跳网络开销，OBProxy 自身也需要多实例部署避免单点。

存储层是 LSM-Tree 思路：写入先写 Paxos 日志和内存中的 MemTable，后台把内存数据冻结转储为磁盘上的 SSTable，再定期合并消除重复数据、回收已删除版本。分布式事务依赖全局时间戳服务 GTS 分配快照版本，跨分区事务由协调者节点走两阶段提交，锁和提交日志同样通过 Paxos 复制。单分区事务走本地路径，性能接近单机数据库；跨分区事务的延迟和冲突概率取决于分区设计，这一点和分库分表很像。

## MySQL 兼容模式：哪些直接用，哪些要改

连接层可以先用 MySQL 驱动和 OBProxy 的 2883 端口做验证，JDBC URL 形式上与 MySQL 一致，后面再根据兼容性和 Oracle 模式需要决定是否换 OceanBase Connector/J（`jdbc:oceanbase://...`）：

```java
// 示例：MySQL 模式通过 OBProxy 连接；先用 MySQL Connector/J 验证兼容性
// 生产环境应开启 SSL，关闭 SSL 仅用于本地或测试环境排查
String url = "jdbc:mysql://obproxy.example.com:2883/app_db"
        + "?useUnicode=true&characterEncoding=UTF-8&useSSL=false";
```

建表和普通查询的兼容度很高，但分区的语义要提前设计。以一张按 `user_id` 哈希分区的订单表为例：

```sql
CREATE TABLE t_order (
  id BIGINT NOT NULL,
  order_no VARCHAR(64) NOT NULL,
  user_id BIGINT NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id, user_id),
  UNIQUE KEY uk_user_order (user_id, order_no)
) DEFAULT CHARSET = utf8mb4
PARTITION BY HASH(user_id) PARTITIONS 8;
```

主键和唯一键都带了分区键 `user_id`。在分区表上，主键和唯一约束必须包含分区键，否则建表直接失败；结果是“订单号全局唯一”但查询不带 `user_id` 时，单靠本地唯一索引保证不了，因为唯一约束只在 `(user_id, order_no)` 范围内生效，需要在应用层用全局唯一 ID、额外建映射表，或者接受同号不同用户的可能。这和 MySQL 分区表的限制类似，但从普通单表迁过来的人很容易忽略。

业务代码里的多行事务写法不需要改：

```sql
BEGIN;
UPDATE t_order SET amount = amount - 10.00
WHERE id = 1001 AND user_id = 1001;
UPDATE t_order SET amount = amount + 10.00
WHERE id = 1002 AND user_id = 2002;
COMMIT;

-- 确认访问路径是否裁剪到单个分区
EXPLAIN PARTITIONS SELECT * FROM t_order
WHERE user_id = 1001 AND order_no = 'A1001';
```

如果两个订单分属不同分区，这条事务会自动走分布式两阶段提交；如果同属一个分区，则退化为本地事务。`EXPLAIN PARTITIONS` 里要确认两点：访问路径是否按 `user_id` 裁剪到一个分区，以及是否有跨节点的数据重分布。分区键选得不好，跨分区查询和事务会明显变多。

## 行为差异：隔离级别、自增和高级特性

最容易被忽略的是事务隔离级别。OceanBase MySQL 模式默认是读已提交，3.1.x 支持读已提交和可重复读两种隔离级别；部分较新版本的文档还列出了可串行化，但需要开启 GTS，而且语义更接近 Oracle 的 Serializable，并不等同于严格可串行化。MySQL 5.7 默认是可重复读，迁移后如果不显式设置，行为直接不同：同一事务内连续读两次同一行，中间另一个会话更新并提交，读已提交下第二次会看到新值。即使显式改成可重复读，也不要假设它与 InnoDB 的 MVCC 行为完全一致，涉及快照一致或防幻读的业务要单独跑回归。

自增列是另一处差异。分布式环境下多台 OBServer 都可能生成自增值，OceanBase 保证全局不重复，但值不保证连续，节点重启或缓存切换时会出现跳号；把自增列用作分区键时，文档也明确提示分区内不保证始终递增。如果业务把自增 ID 当作连续流水号或者依赖“后插入的一定更大”，需要重新检查；纯主键用途没有问题。

存储过程、触发器、函数和事件这些高级特性同样有落差。3.1.x 社区版对这些功能有不少限制，文档里明确不支持 procedure、trigger、function、event 相关操作；企业版 3.2 才在 MySQL 模式补上 DML 触发器，社区版在 3.1.x 阶段还没有对应能力。外键在 MySQL 模式是支持的，但对列类型、字符集和索引有要求，部分级联选项也有约束，不能简单等同于 MySQL 的完整外键行为。不同小版本之间的支持程度差异很大，以所用版本的兼容性列表为准，最稳妥的方式是把业务用到的 DDL、高频 SQL、事务场景整理成回归测试集，在 OceanBase 上跑一遍，不能只看“兼容 MySQL”的宣传。

## 超时参数与合并运维

OBProxy 和 OBServer 的会话变量跟 MySQL 不完全一样。业务里常见的 `wait_timeout`、`lock_wait_timeout` 之外，还要关注 `ob_query_timeout`、`ob_trx_timeout`，分别控制单条语句执行时间和事务总时长。它们的单位是微秒，不是 MySQL 超时变量常用的秒：3.x 中 `ob_query_timeout` 默认 10,000,000 微秒（10 秒），`ob_trx_timeout` 默认 100,000,000 微秒（100 秒）。可以用下面的方式查看和调整：

```sql
-- 单位是微秒：查询 30 秒、事务 300 秒
SET ob_query_timeout = 30000000;
SET ob_trx_timeout = 300000000;
SHOW VARIABLES LIKE '%timeout%';
```

连接池获取连接后的校验 SQL 用 `SELECT 1` 即可；如果有依赖 MySQL 特定 session 变量初始化的 ORM，比如修改 `sql_mode`、字符集或时区，建议在连接池初始化时显式执行并验证。超时设置也不要照搬 MySQL 的值，批量导入或大查询很容易先撞上 `ob_query_timeout`。

运维层面，OceanBase 把节点、租户资源规格、副本位置和合并策略都作为一等概念。磁盘水位、MemTable 内存比例、合并窗口、日志盘容量直接影响写入稳定性，和单机 MySQL 只看数据盘不是一回事；合并期间 CPU 和 IO 会上升，大表多的集群要避开业务高峰安排合并。它适合对多副本强一致、水平扩展和国产化兼容有明确要求的核心 OLTP 场景；如果只是普通 Web 业务，单机 MySQL 加半同步复制已经够用，引入 OceanBase 带来的学习成本和运维成本未必划算。兼容性做得再好，迁移决策也应该建立在真实 SQL 回放和压测结果上，不能只看语法能否跑通。

## 参考文档

- [OceanBase Database V3.1.2 — 与 MySQL 兼容性对比](https://www.oceanbase.com/docs/community-observer-cn-10000000000014829)
- [OceanBase Database V3.2.1 — 数据库连接和路由概述](https://www.oceanbase.com/docs/enterprise-oceanbase-database-cn-10000000000366045)
- [OceanBase Database V3.1.2 — 整体架构](https://www.oceanbase.com/docs/enterprise-oceanbase-database-cn-10000000000358774)
- [OceanBase Database V3.1.3 — Paxos 协议](https://www.oceanbase.com/docs/community-observer-cn-0000000000161665)
- [Leslie Lamport — Paxos Made Simple](https://lamport.azurewebsites.net/pubs/paxos-simple.pdf)
- [OceanBase 社区博客 — 实战教程第四章4.1：OceanBase 的 MySQL 兼容性简介](https://open.oceanbase.com/blog/8600173)
