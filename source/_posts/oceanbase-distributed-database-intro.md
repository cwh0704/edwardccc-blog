---
title: "OceanBase 初体验：分布式数据库的兼容性"
date: 2022-03-08 22:37:00
description: "从 OceanBase 社区版 MySQL 模式的兼容性测试入手，梳理 Paxos 多副本、分区与 OBProxy 路由、LSM 存储和全局时间戳，总结隔离级别、自增、外键与分布式事务迁移时的注意点。"
categories:
  - 数据与存储
tags:
  - OceanBase
  - 分布式数据库
cover: /img/covers/oceanbase-distributed-database-intro.svg
---

OceanBase 开源之后，我在本地用三台虚拟机搭了一个 3.x 社区版集群，把手头一套 MySQL 5.7 的建表脚本和常见查询直接跑了一遍。大部分 SQL 不用改就能执行，但真正让我停下来的不是语法，而是几处行为差异：事务隔离级别的默认值、分布式自增的连续性、分区表唯一键的限制，以及执行计划的变化。兼容 MySQL 协议和“像 MySQL 一样用”之间还隔着一段距离，这篇记录一下初次接触时踩到的点。

<!-- more -->

## 架构速览：Paxos、分区和 OBProxy

OceanBase 集群由若干 OBServer 组成，按 Zone 划分故障域，每个租户拥有独立的资源规格和数据库，兼容模式在建租户时选择 MySQL 或 Oracle。用户表在底层被切成多个分区，每个分区默认有多个副本，副本之间通过 Paxos 协议复制日志，写入必须得到多数派确认才算提交，因此已提交事务不会因为少数节点宕机而丢失。

每个分区都有一个 leader 负责强一致读写，follower 可以承担弱一致读。客户端一般不直连 OBServer，而是连接无状态的 OBProxy（默认端口 2883），由它解析 SQL、根据表名和分区键把请求路由到目标分区的 leader 所在节点。这样做的好处是应用侧配置简单，扩容或副本迁移时路由变化对业务透明；代价是多了一跳网络开销，OBProxy 自身也需要多实例部署避免单点。

存储层是 LSM-Tree 思路：写入先进内存中的 MemTable 和日志，后台把内存数据转储为磁盘上的 SSTable，再定期合并消除重复和删除标记。分布式事务依赖全局时间戳服务 GTS 分配快照版本，跨分区事务由协调者节点走两阶段提交，锁和提交日志同样通过 Paxos 复制。单分区事务走本地路径，性能接近单机数据库；跨分区事务的延迟和冲突概率取决于分区设计，这一点和分库分表很像。

## MySQL 兼容模式：哪些直接用，哪些要改

连接层可以先用 MySQL 驱动和 OBProxy 的 2883 端口做验证，JDBC URL 形式上与 MySQL 一致，后面再根据兼容性需要决定是否换官方驱动：

```java
// 示例：MySQL 模式通过 OBProxy 连接；先用 MySQL Connector/J 验证兼容性
String url = "jdbc:mysql://obproxy.example.com:2883/app_db"
        + "?useUnicode=true&characterEncoding=UTF-8&useSSL=false";
```

建表和普通查询的兼容度很高，但分区的语义要提前设计。下面是一个按 `user_id` 哈希分区的订单表示例：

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

注意主键和唯一键都带了分区键 `user_id`。在分区表上，唯一约束必须包含分区键，否则建表直接失败；这意味着“订单号全局唯一”但查询不带 `user_id` 时，单靠本地唯一索引保证不了，需要在应用层用全局唯一 ID 或者额外建映射表。这和 MySQL 分区表的限制类似，但从普通单表迁过来的人很容易忽略。

业务代码里的多行事务写法不需要改：

```sql
BEGIN;
UPDATE t_order SET amount = amount - 10.00
WHERE id = 1001 AND user_id = 1001;
UPDATE t_order SET amount = amount + 10.00
WHERE id = 1002 AND user_id = 2002;
COMMIT;

EXPLAIN SELECT * FROM t_order
WHERE user_id = 1001 AND order_no = 'A1001';
```

如果两个订单分属不同分区，这条事务会自动走分布式两阶段提交；如果同属一个分区，则退化为本地事务。`EXPLAIN` 里要确认两点：访问路径是否按 `user_id` 裁剪到一个分区，以及是否有跨节点的数据重分布。分区键选得不好，跨分区查询和事务会明显变多。

## 行为差异：隔离级别、自增和外键

最容易踩的是事务隔离级别。OceanBase 的 MySQL 模式默认是读已提交，并且主要支持读已提交和可串行化两种隔离级别，而 MySQL 5.7 默认是可重复读。迁移前我写了一段测试：同一事务内连续读两次同一行，中间另一个会话更新并提交，两种数据库给出了不同结果。依赖可重复读避免幻读或保证快照一致的业务，要么改隔离级别为可串行化，要么在业务层调整逻辑，不能假设默认行为和 MySQL 相同。

第二个差异是自增列。分布式环境下多台 OBServer 都可能生成自增值，OceanBase 保证不重复，但值不保证连续，也不保证严格按请求顺序递增，节点重启或缓存切换时会出现跳号。如果业务把自增 ID 当作连续流水号或者依赖“后插入的一定更大”，需要重新检查；纯主键用途没有问题。

第三个是外键、存储过程、触发器等高级特性。当时我把业务库的建表脚本直接导入，笔记里逐条标出了不兼容或被忽略的语法。这些特性在不同小版本之间的支持程度不同，以所用版本的兼容性列表为准，最稳妥的方式是把业务用到的 DDL、高频 SQL、事务场景整理成回归测试集，在 OceanBase 上跑一遍而不是只看官方宣称的“兼容 MySQL”。

## 超时参数与运维边界

OBProxy 和 OBServer 的会话变量跟 MySQL 不完全一样。业务里常见的 `wait_timeout`、`lock_wait_timeout` 之外，还要关注 `ob_query_timeout`、`ob_trx_timeout`，分别控制单条语句执行时间和事务总时长，默认值和 MySQL 的体系不同。连接池获取连接后的校验 SQL 用 `SELECT 1` 即可；如果有依赖 MySQL 特定 session 变量初始化的 ORM，比如修改 `sql_mode` 或字符集，建议在连接池初始化时显式执行并验证。

运维层面，OceanBase 把节点、租户资源规格、副本位置和合并策略都作为一等概念。磁盘水位、MemTable 内存比例、合并窗口、日志盘容量直接影响写入稳定性，和单机 MySQL 只看数据盘不是一回事。它适合对多副本强一致、水平扩展和国产化兼容有明确要求的核心 OLTP 场景；如果只是普通 Web 业务、单机 MySQL 加半同步复制已经够用，引入 OceanBase 带来的学习成本和运维成本未必划算。兼容性做得再好，迁移决策也应该建立在真实 SQL 回放和压测结果上，而不是语法能跑通就签收。
