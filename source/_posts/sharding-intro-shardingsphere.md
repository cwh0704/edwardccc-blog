---
title: "分库分表入门：什么时候需要 ShardingSphere"
date: 2019-08-14 18:54:00
description: "从单表瓶颈判断、分片键选择、全局主键生成到跨库分页和扩容迁移，说明引入 ShardingSphere 分库分表前要算清的代价与常见坑点。"
categories:
  - 数据与存储
tags:
  - MySQL
  - 分库分表
cover: /img/covers/sharding-intro-shardingsphere.svg
---

最近组里讨论一个订单表要不要“上分库分表”，理由是数据量快要到两千万了。我的看法是先别急：单表两千万在合理的索引和查询下并非不能跑，真正该担心的是写入是否集中、查询是否总能带上索引、DDL 和备份恢复的窗口还够不够。分库分表解决的是容量和单点的线性扩展问题，但会立刻带来跨库查询、分布式事务、扩容迁移和运维复杂度，没到那一步就上，属于用架构复杂度换心理安慰。

<!-- more -->

## 先判断是不是真的到了瓶颈

InnoDB 的 B+ 树三层大概能放两千万行左右（按主键加行大小估算），所以“两千万”常常只是个心理门槛。我会先看几个更具体的信号：单表数据持续增长且没有归档路径；核心查询的 QPS 和写入已经让单机 CPU、IO 或连接数成为瓶颈；大表加字段、建索引、备份的时间影响到发布窗口；数据量增长曲线可预期，一年内还会翻几倍。

如果只是查询慢，先查执行计划和索引，再看要不要加缓存、读写分离、冷热数据分离。举个例子，订单表按 `user_id` 查历史订单，加好联合索引之后单表几百万行完全够用；真到千万级，把一年前的订单归档到历史表，往往能再撑一两年。

决定要分的时候，先想清楚是只分表还是分库。分表解决单表数据量和索引深度，分库解决单机连接、磁盘、写入瓶颈。只分表不分库，跨表 JOIN 没了，但库内事务还在，复杂度低不少。

## 分片键决定了一切

分片键选错，后面全是补丁。原则有两条：绝大多数核心查询都能带上分片键；数据分布要均匀，避免热点。

以订单为例，最常见的分片键是 `user_id` 或 `order_id`。按 `user_id` 分片，查“我的订单”能精准路由到一张表；按 `order_id` 分片，按订单号查很快，但 C 端“我的订单列表”无法直接路由，只能广播到所有分片再聚合。如果按时间范围分片，当月的数据都打到一个库上，写热点会非常明显；按 `user_id` 取模则分布均匀，但扩容时几乎要全量重新分布。

有些系统会让订单号末尾带上用户 ID 的若干位（常说的基因法），这样订单号和用户 ID 都能算出同一个分片，代价是 ID 生成规则不再通用。另一个实用办法是“绑定表”：订单表和订单明细表用同一个分片键和同一个分片算法，ShardingSphere 能把它们的关联查询改写成单分片内的 JOIN，避免跨库。小而稳定的字典表则配置成广播表，每个库放一份。

ShardingSphere 4.x 的 YAML 配置大致长这样，它同时提供直连数据库的 JDBC 客户端和独立部署的 Proxy：

```yaml
spring:
  shardingsphere:
    datasource:
      names: ds0,ds1
      ds0:
        type: com.zaxxer.hikari.HikariDataSource
        driver-class-name: com.mysql.jdbc.Driver
        jdbc-url: jdbc:mysql://10.0.0.1:3306/orders?useSSL=false
        username: app
        password: ${DB_PASSWORD}
      ds1:
        type: com.zaxxer.hikari.HikariDataSource
        driver-class-name: com.mysql.jdbc.Driver
        jdbc-url: jdbc:mysql://10.0.0.2:3306/orders?useSSL=false
        username: app
        password: ${DB_PASSWORD}
    sharding:
      tables:
        t_order:
          actual-data-nodes: ds$->{0..1}.t_order_$->{0..3}
          table-strategy:
            inline:
              sharding-column: user_id
              algorithm-expression: t_order_$->{user_id % 4}
          database-strategy:
            inline:
              sharding-column: user_id
              algorithm-expression: ds$->{user_id % 2}
          key-generator:
            column: order_id
            type: SNOWFLAKE
```

## 全局 ID 与跨库分页

分表之后数据库自增主键会在每个分片内重复，必须换全局唯一 ID。常见方案有几种：UUID 长度大、无序，作为 InnoDB 聚集索引会导致页分裂，不适合当主键；数据库号段模式一次取一批 ID 缓存到内存，重启会浪费一段但足够简单，也能通过双 buffer 预取避免取号抖动；雪花算法（Snowflake）生成 64 位趋势递增 ID，需要处理 workerId 分配和时钟回拨。

```java
// 省略类字段：lastTimestamp、sequence、workerId、EPOCH 以及各段位移常量
public synchronized long nextId() {
    long now = System.currentTimeMillis();
    if (now < lastTimestamp) {
        // 时钟回拨：小幅回拨等待追平，大幅回拨应拒绝服务
        long offset = lastTimestamp - now;
        if (offset > 5) {
            throw new IllegalStateException("clock moved backwards, offset=" + offset);
        }
        now = waitUntil(lastTimestamp);
    }
    if (now == lastTimestamp) {
        sequence = (sequence + 1) & SEQUENCE_MASK;
        if (sequence == 0) {
            now = waitUntil(lastTimestamp + 1);
        }
    } else {
        sequence = 0L;
    }
    lastTimestamp = now;
    return ((now - EPOCH) << TIMESTAMP_SHIFT)
            | (workerId << WORKER_SHIFT) | sequence;
}
```

跨库分页是另一个容易低估的点。业务写 `SELECT * FROM t_order ORDER BY order_id DESC LIMIT 100000, 20`，ShardingSphere 得把每个分片的前 100020 条取出来，在内存里归并排序后再截取，分片越多、页越深，内存和延迟越夸张。列表页通常不允许用户一直翻到十万页，可以改成游标分页：记住上一页最后一条的 `order_id`，下一页查 `WHERE order_id < ? ORDER BY order_id DESC LIMIT 20`，每个分片只取 20 条。跨分片的 `COUNT(*)` 同样会广播到所有分片再求和，统计报表最好放到离线或专门的查询引擎，不要在在线接口里硬查。

## 扩容与常见坑

用 `hash(user_id) % N` 分片，从 4 个库扩到 8 个库需要迁移一半数据。常见做法是成倍扩容方便迁移，或者用一致性哈希、按号段路由，减少搬迁量。无论哪种，都要有“双写 + 数据校验 + 灰度切读 + 切写”的迁移流程，别指望停机一夜导完。老数据迁移期间还要处理新写入和旧数据的冲突，必须有校验脚本对账。

接入之前还要接受这些边界：本地唯一约束只在单个分片内有效，全局唯一要靠全局 ID 或独立的唯一性校验；Sharding-JDBC 支持本地事务，跨库事务要靠 XA 或最终一致性方案，性能和可用性都有取舍；SQL 兼容性不是 100%，复杂子查询、部分函数和多表 JOIN 可能被拒绝或退化成广播；分页排序字段如果不是分片键，所有分片都会被扫描。另外，ShardingSphere 的 JDBC 版本需要改数据源和依赖，Proxy 版本对多语言友好但多了一跳网络和一套部署运维成本，选哪个要看团队规模。

我的结论是：先把索引、缓存、归档、读写分离用到位，确认单表确实扛不住，再根据查询模式选分片键，把全局 ID 和迁移方案先想好。分库分表是最后一张牌，不是第一张。
