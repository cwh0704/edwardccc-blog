---
title: "MySQL 分库分表实践：全局 ID、跨分片查询与扩容"
date: 2022-03-23 12:19:00
description: "以订单表拆分讲清分片键选择和基因法，给出 Snowflake 与号段模式的全局 ID 实现，拆解跨分片分页聚合的代价，并整理双写回填校验的平滑扩容流程与分库分表后的真实成本。"
categories:
  - 数据与存储
tags:
  - MySQL
  - 分库分表
cover: /img/covers/mysql-sharding-global-id-scale.svg
---

订单表做了读写分离、加了缓存、也归档了历史数据，写入延迟还是开始抖动，单表行数到了千万级（示例环境），DDL 和备份窗口越来越长。评估下来决定分库分表。真正动手才发现，把表拆开只是第一步，后面每一件事都要重新设计：主键怎么发、不带分片键的查询怎么走、深分页怎么翻、以后数据继续涨怎么扩。

<!-- more -->

## 分片键决定了后面所有问题

分片键要满足三个条件：基数足够大、数据分布均匀、大多数查询能带上它。对订单表来说，To C 查询几乎都带 `user_id`，按 `user_id` 分片最自然；但如果客服后台只按 `order_id` 查单，按 `user_id` 路由就找不到该去哪个分片。常见的两种解法是建一张 `order_id → user_id` 的映射表，或者用“基因法”把分片信息编进订单号。

基因法的做法是从 `user_id` 取低位算出分片号，再把它拼进订单 ID 的低位。例如分成 16 张表时，订单 ID 末 4 位等于 `hash(user_id) % 16`，生成订单时先算分片，再生成带这 4 位的 ID。这样按 `order_id` 查询时，直接取订单 ID 末 4 位就知道目标表，同时还能从订单号反推出 `user_id`。代价是订单号生成逻辑和分片数强绑定，以后改分片数就没法只靠取模了。

拆分粒度一般是“若干库 × 每库若干表”。库数决定连接数和单机资源上限，表数决定单表数据量。表不是拆得越多越好：32 张表意味着一次不带分片键的查询要发 32 条 SQL、合并 32 份结果，库数越多应用启动时创建的连接池也越多。一开始留出逻辑分片空间、后续把逻辑分片往新库迁移，通常比直接按 `user_id % 16` 硬编码要灵活。

## 全局唯一 ID：分片自增和 UUID 都不合适

每张分片表各自 `AUTO_INCREMENT`，不同表很快会出现相同的 ID。用 `auto_increment_increment` 和 `auto_increment_offset` 让不同库错开发号也能用，但配置一改就容易冲突，ID 也不带时间趋势。UUID 虽然全局唯一，却是无序的，会持续在 B+Tree 中间页插入导致页分裂，索引体积也大，不太适合做 InnoDB 的主键。

Snowflake 这类 64 位 ID 是更常见的方案：高位放毫秒时间戳，中间放机器标识，低位放同一毫秒内的序列号。ID 整体递增、写入局部性好，而且不依赖数据库。下面是一个去掉注释的简化实现：

```java
public class SnowflakeId {
    private static final long EPOCH = 1577836800000L; // 2020-01-01T00:00:00Z
    private static final long WORKER_BITS = 10L;
    private static final long SEQ_BITS = 12L;
    private static final long MAX_SEQ = ~(-1L << SEQ_BITS);

    private final long workerId;
    private long lastTs = -1L;
    private long seq = 0L;

    public SnowflakeId(long workerId) {
        if (workerId < 0 || workerId >= (1L << WORKER_BITS)) {
            throw new IllegalArgumentException("invalid workerId");
        }
        this.workerId = workerId;
    }

    public synchronized long nextId() {
        long now = System.currentTimeMillis();
        if (now < lastTs) {
            // 时钟回拨直接失败，由上层告警或等待，绝不能让 ID 变回旧时间
            throw new IllegalStateException("clock moved backwards: " + (lastTs - now));
        }
        if (now == lastTs) {
            seq = (seq + 1) & MAX_SEQ;
            if (seq == 0) {
                while ((now = System.currentTimeMillis()) <= lastTs) {
                    // 当前毫秒用尽，自旋等下一毫秒
                }
            }
        } else {
            seq = 0L;
        }
        lastTs = now;
        return ((now - EPOCH) << (WORKER_BITS + SEQ_BITS))
                | (workerId << SEQ_BITS) | seq;
    }
}
```

它有两个工程约束：`workerId` 必须全集群唯一，需要借助 ZooKeeper、数据库或者配置中心的租约来分配；机器时钟不能大幅回拨，NTP 校时最好平滑步进，代码里对回拨直接抛错比默默生成重复或倒退的 ID 更安全。

如果不接受时钟依赖，可以用号段模式，由一张表集中分配 ID 区间：

```sql
BEGIN;
-- 业务侧在事务内锁定该行，取出 max_id = 1000 后回写 2000，
-- 应用缓存 [1001, 2000] 这段号码，用完再来领下一段
SELECT max_id FROM id_segment WHERE biz_tag = 't_order' FOR UPDATE;
UPDATE id_segment SET max_id = max_id + 1000 WHERE biz_tag = 't_order';
COMMIT;
```

号段模式把数据库的访问从“每生成一个 ID 一次”降到“每 1000 个 ID 一次”，还能结合时间戳做低位填充；代价是数据库这一行成为写热点，需要控制并发和重试，实例重启会浪费一段未用完的号码。

## 跨分片查询、分页和聚合的代价

带了分片键的查询可以精确路由到一张表，这是分库分表后唯一便宜的路径。不带分片键的查询会广播到所有表，再在中间件层归并。用 ShardingSphere 5.x 配置时，规则就是把路由表达式交给中间件：

```yaml
rules:
  - !SHARDING
    tables:
      t_order:
        actualDataNodes: ds_${0..1}.t_order_${0..15}
        databaseStrategy:
          standard:
            shardingColumn: user_id
            shardingAlgorithmName: db_inline
        tableStrategy:
          standard:
            shardingColumn: user_id
            shardingAlgorithmName: table_inline
    shardingAlgorithms:
      db_inline:
        type: INLINE
        props:
          algorithm-expression: ds_${user_id % 2}
      table_inline:
        type: INLINE
        props:
          algorithm-expression: t_order_${user_id % 16}
```

分页是最容易出问题的场景。`SELECT * FROM t_order ORDER BY created_at DESC LIMIT 100000, 20` 在单表上只是慢，分片后要让每张表都先取出前 100020 条参与归并再取 20 条，分片越多、偏移越大，扫描和网络开销增长越明显；中间件一般用流式归并控制客户端内存，但省不掉各分片的前置扫描。深分页应该改成游标方式，以上一页最后一条记录的 `(created_at, id)` 作为下一页条件，每个分片各取 `LIMIT 20` 后归并。报表类的 `COUNT(*)`、`GROUP BY`、`SUM` 同样需要各分片预聚合再合并；数据量大或维度多时，更适合通过 binlog 同步到 Elasticsearch 或 ClickHouse 专门做查询，MySQL 分片只负责交易主链路。

还要处理关联查询。两张表都按 `user_id` 分片时，同一用户的订单和明细落在同一库的同一规则表里，中间件可以通过绑定表配置做本地 join；不同分片维度的表不要做跨库 join，要么冗余宽表，要么在应用层分批查询再组装。事务也是同理：同分片内是本地事务；跨用户转账这类跨分片写，要么用 TCC、Saga 和本地消息表做最终一致，要么把资源归到同一分片键下，尽量在模型上避开分布式事务。

## 平滑扩容：双写、回填与切换

取模分片最怕扩容：从 2 库扩到 4 库，大约一半数据要重新分布，直接改路由会导致查不到旧数据。平稳的做法是给新分片留过渡期：先开启双写，新写入同时落到旧库和新库；然后按主键或时间范围从旧库回填历史数据到新库，回填任务记录位点、限速执行，并且按主键幂等写入；接着做数据校验，按分片和日期抽样对比行数与汇总值；再开启影子读，把部分读请求同时发到新旧两边比对结果；确认无差异后切读、停旧写，旧库保留一段时间作为回滚手段。双写阶段没有跨库原子性，失败的那一边要靠重试和定时对账补齐，不能假设两边一定一致。

另一种思路是尽量避免取模扩容：一开始就建较多逻辑表，用一张路由表记录每个逻辑表落在哪个物理库，扩容时以逻辑表为单位搬迁，一次只动一部分逻辑表；或者改用范围分片按时间切分，新数据写入新分片，老分片自然只读归档，代价是热点都集中在新分片。取模、一致性哈希、范围分片各有适用场景，但一定要在动手前想清楚未来两三次扩容怎么走。

## 拆完之后才知道的成本

分库分表解决的是单点容量，换来的是全局约束的缺失：没有跨库自增、没有跨库唯一索引、没有跨库外键，跨分片事务和聚合都要业务自己承担。运维上，应用实例数乘以库数就是连接池可能占用的连接总数，连接数翻倍很容易打满数据库的 `max_connections`；每次 DDL 要逐库逐表执行，还可能出现部分成功部分失败的中间状态；慢 SQL 排查要汇总所有分片的日志；备份恢复也要按库编排。分库分表是单向门，分片键一旦上线再想换，基本等于一次全量数据迁移。所以在真正拆分之前，先问自己索引、分区表、读写分离、归档和缓存是不是都做透了；确定要走这条路，就把全局 ID、跨分片查询清单和扩容方案和分片键一起设计好，而不是拆完再补。
