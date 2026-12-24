---
title: "分库分表入门：什么时候需要 ShardingSphere"
date: 2019-08-14 18:54:00
description: "从单表瓶颈判断、分片键选择、全局主键到跨库分页与扩容迁移，梳理引入 ShardingSphere 前要算清的代价和适用条件。"
categories:
  - 数据与存储
tags:
  - MySQL
  - 分库分表
cover: /img/covers/sharding-intro-shardingsphere.svg
---

订单表快到两千万行时，讨论往往直接跳到“要不要分库分表”。索引合理、查询能稳定命中索引的话，单表两千万仍然能跑，先要评估的是写入是否集中在少数行、大表 DDL 和备份恢复的窗口还够不够用。分库分表解决的是单库单表的容量和线性扩展，代价是跨库查询、分布式事务、扩容迁移和运维复杂度一起上来。没到那一步就上，多半是在拿复杂度换安心。

<!-- more -->

## 单表多大算瓶颈

InnoDB 的聚簇索引是一棵 B+ 树。按主键 bigint 加普通行大小估算，三层树大致能放两千万行上下；行里带较大的 varchar、text 或 blob，叶子页能放的行数会明显下降，这个门槛跟着下移。“两千万”只是经验数字，不是硬阈值。更值得看的信号有几类：单表持续增长却没有归档路径；核心查询的 QPS 和写入把单机 CPU、IO 或连接数打满；加字段、建索引、备份恢复的时间开始挤占发布窗口；按业务增长曲线估算，一年内还要翻几倍。

只是查询慢，先看执行计划和索引，再考虑缓存、读写分离和冷热数据分离。读写分离解决读压力，不解决写入和单表容量；按时间把一年前的订单归档到历史表，常常还能再撑一两年。索引上做覆盖索引减少回表、避免在索引列上做函数运算和隐式类型转换，收益通常比马上分片大得多。

确定要分之后，还得决定分表还是分库。分表解决单表数据量和索引深度，分库解决单机连接数、磁盘和写入瓶颈。只分表不分库时，JOIN 可以在同库内重写，本地事务也还在，复杂度低不少；一旦分库，跨库 JOIN 和事务都要重新设计。

## 分片键怎么选

分片键选错，后面全是补丁。判断标准两条就够：绝大多数核心查询都能带上分片键；数据分布均匀，不产生明显热点。字段本身还要不可变、非空。订单状态这类会变化的枚举列一旦参与路由，迁移数据时得连路由结果一起改。

以订单为例，常见的分片键是 `user_id` 或 `order_id`。按 `user_id` 分片，查“我的订单”能精准路由到一张表；按 `order_id` 分片，按订单号查很快，但 C 端订单列表无法直接路由，只能广播到所有分片再聚合。按时间范围分片会让当月数据全落到同一个库，写热点很明显；按 `user_id` 取模分布均匀，但扩容时几乎要全量重分布。

有些系统会让订单号尾部带上用户 ID 的若干位（常说的基因法），让订单号和用户 ID 都能算出同一个分片，代价是 ID 生成规则不再通用。另一个实用配置是绑定表：订单表和订单明细表用同一个分片键和分片算法，ShardingSphere 能把两表的关联查询改写成单分片内的 JOIN，避免跨库。字典表这类小而稳定的表可以配成广播表，每个库放一份。

ShardingSphere 4.x 同时提供嵌入应用的 JDBC 客户端和独立部署的 Proxy，Spring Boot 下用 JDBC 客户端时，配置大致是这种形式：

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

几个容易忽略的细节：HikariDataSource 的连接参数键是 `jdbc-url`，换成 DBCP 等连接池时是 `url`；行表达式在 Spring 配置里用 `$->{}`，因为 `${}` 会和 Spring 占位符冲突。4.x 内置的 SNOWFLAKE 生成器 `worker.id` 默认是 0，多实例不显式配置就会生成相同的 ID，需要在 `key-generator.props` 里为每个实例分配不同的 `worker.id`。它还有 `max.vibration.offset`（默认 1），同一毫秒生成的序列抖动很小；如果把生成的主键直接当分片键，取模结果只会落在 0 和 1 两个分片，需要按分片数把它调成 `(2^n) - 1`。另外 MySQL 8 的 JDBC 驱动类应改成 `com.mysql.cj.jdbc.Driver` 并补上 `serverTimezone`。

## 全局 ID 与跨库分页

分表之后自增主键会在每个分片内重复，必须换全局唯一 ID。UUID 无序且长，作为 InnoDB 聚集索引主键会导致插入时频繁页分裂，不建议直接用；数据库号段模式一次取一批 ID 缓存在内存，重启会浪费一段但实现简单，配合双 buffer 预取可以避免取号抖动；雪花算法生成 64 位趋势递增 ID，需要解决 workerId 分配和时钟回拨。

```java
public final class SnowflakeIdGenerator {
    private static final long EPOCH = 1565000000000L;
    private static final long WORKER_BITS = 10L;
    private static final long SEQUENCE_BITS = 12L;
    private static final long SEQUENCE_MASK = ~(-1L << SEQUENCE_BITS);
    private static final long WORKER_SHIFT = SEQUENCE_BITS;
    private static final long TIMESTAMP_SHIFT = SEQUENCE_BITS + WORKER_BITS;

    private final long workerId;
    private long lastTimestamp = -1L;
    private long sequence = 0L;

    public SnowflakeIdGenerator(long workerId) {
        if (workerId < 0 || workerId >= (1L << WORKER_BITS)) {
            throw new IllegalArgumentException("workerId out of range: " + workerId);
        }
        this.workerId = workerId;
    }

    public synchronized long nextId() {
        long now = System.currentTimeMillis();
        if (now < lastTimestamp) {
            // 时钟回拨：小幅回拨等待追平，大幅回拨直接拒绝服务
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

    private long waitUntil(long target) {
        long now = System.currentTimeMillis();
        while (now < target) {
            now = System.currentTimeMillis();
        }
        return now;
    }
}
```

跨库分页常被低估。业务写 `SELECT * FROM t_order ORDER BY order_id DESC LIMIT 100000, 20`，如果路由不到单个分片，ShardingSphere 要从每个分片取出前 100020 条，在内存里归并排序后截掉前 100000 条；页越深、分片越多，内存和延迟越难看。列表页一般不该让用户翻到那么深，改成游标分页：拿上一页最后一条的 `order_id` 做条件，下一页查 `WHERE order_id < ? ORDER BY order_id DESC LIMIT 20`，每个分片只取 20 条。查询带了分片键、排序字段又和分片键一致时，SQL 能路由到单分片，没有归并成本。跨分片 `COUNT(*)` 同样广播后求和，报表统计最好交给离线任务或单独的查询引擎。

## 扩容与迁移

用 `hash(user_id) % N` 分片，从 4 个库扩到 8 个库要迁走一半数据；成倍扩容只能减少单次搬迁量，省不掉搬迁本身。一致性哈希或按号段路由能少搬一些，代价是路由规则和运维更复杂。哪种方案都绕不开“双写、数据校验、灰度切读、切写”的流程：迁移期间新老分片同时写，定时对账，读流量按比例切过去验证，确认没有差异再切写、下线旧库。数据量大时，指望着停机一夜导完基本不现实。

接入前还有几处边界要提前接受：唯一约束只在单个分片内有效，全局唯一要靠全局 ID 或额外的唯一性校验；ShardingSphere-JDBC 支持本地事务，跨库事务需要 XA 或最终一致性方案，性能和可用性都有取舍；SQL 兼容性不是 100%，复杂子查询、部分函数和跨分片 JOIN 可能被拒绝或退化成广播执行；分页排序字段不带分片键时会扫描所有分片。JDBC 版本对应用侵入小，但每个实例都要加载分片逻辑；Proxy 版本对多语言友好，但多了一跳网络和一套独立部署运维成本，按团队规模和接入语言选。

这几项都确认过再动手：索引、缓存、归档、读写分离已经用到位，核心查询都能带上分片键，全局 ID、跨库分页和扩容迁移也有确定方案。缺任何一项，先把缺的那块补上，比急着引入分片中间件划算。分库分表适合当成扩容手段里的最后一招，新项目的默认架构里通常不该出现它。

## 参考文档

- [ShardingSphere 4.0.0-RC1 文档 — Sharding](https://shardingsphere.apache.org/document/4.0.0-RC1/en/features/sharding/concept/sharding/)
- [ShardingSphere 4.0.0-RC1 文档 — Distributed Primary Key](https://shardingsphere.apache.org/document/4.0.0-RC1/en/features/sharding/concept/key-generator/)
- [ShardingSphere 4.0.0-RC1 文档 — Pagination](https://shardingsphere.apache.org/document/4.0.0-RC1/en/features/sharding/use-norms/pagination/)
- [MySQL 8.0 Reference Manual — Clustered and Secondary Indexes](https://dev.mysql.com/doc/refman/8.0/en/innodb-index-types.html)
- [Twitter Snowflake — Architecture & Design (snowflake-2010)](https://github.com/twitter-archive/snowflake/blob/snowflake-2010/README.mkd)
- [Vitess Blog — Choosing a Primary Vindex](https://vitess.io/blog/2019-02-07-choosing-a-vindex/)
