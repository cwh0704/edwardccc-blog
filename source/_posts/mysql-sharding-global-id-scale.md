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

单表行数到了千万级，索引维护、DDL 和备份窗口开始变得难以接受，读写分离、缓存和归档都做过之后，分库分表往往被提上日程。但把表拆开只是第一步，后面每个问题都要重新设计：主键怎么发、不带分片键的查询怎么走、深分页怎么翻、数据继续涨怎么扩。拆之前先把这些成本算清楚。

<!-- more -->

## 分片键怎么选

分片键要满足三个条件：基数足够大、数据分布均匀、大多数查询能带上它。对订单表来说，To C 查询几乎都带 `user_id`，按 `user_id` 分片最自然；但如果客服后台只按 `order_id` 查单，按 `user_id` 路由就找不到该去哪个分片。常见的两种解法是建一张 `order_id → user_id` 的映射表，或者用“基因法”把分片信息编进订单号。

基因法的做法是从 `user_id` 的哈希值里取低位算出分片号，再把这几位拼进订单 ID 的固定位置。例如分成 16 张表时，取 `hash(user_id) & 0xF` 作为 4 位分片号，生成订单 ID 时把这 4 位放进 ID 的低位（通常从 workerId 或序列号里腾出 4 位，或者单独留出 4 位）。这样按 `order_id` 查询时，直接取出这 4 位就知道目标表，不用再查映射表。它只能还原分片号，不能从订单号反推出完整 `user_id`；代价是订单号生成逻辑和分片数强绑定，分片数翻倍时旧订单号的 4 位仍对应旧布局，需要路由兼容或数据迁移。

拆分粒度一般是“若干库 × 每库若干表”。库数决定连接数和单机资源上限，表数决定单表数据量。表不是拆得越多越好：32 张表意味着一次不带分片键的查询要发 32 条 SQL、合并 32 份结果，库数越多应用启动时创建的连接池也越多。一开始留出逻辑分片空间、后续把逻辑分片往新库迁移，通常比直接按 `user_id % 16` 硬编码要灵活。

## 全局唯一 ID：分片自增和 UUID 都不合适

每张分片表各自 `AUTO_INCREMENT`，不同表很快会出现相同的 ID。用 `auto_increment_increment` 和 `auto_increment_offset` 让不同库错开发号也能用，但配置一改就容易冲突，ID 也不带时间趋势。UUID 虽然全局唯一，但随机 UUID 是无序的，会持续在 B+Tree 中间页插入导致页分裂，索引体积也大，不太适合做 InnoDB 的主键；时间前缀的顺序 UUID 能缓解局部性，但仍是 16 字节且可读性差。

Snowflake 这类 64 位 ID 是更常见的方案：最高 1 位符号位，接着 41 位毫秒时间戳，10 位机器标识，最后 12 位同一毫秒内的序列号。41 位时间戳从自定义纪元起可用约 69 年，每个节点每毫秒最多生成 4096 个 ID。ID 整体递增、写入局部性好，而且不依赖数据库。简化后的实现是这样：

```java
public class SnowflakeId {
    private static final long EPOCH = 1577836800000L; // 2020-01-01T00:00:00Z
    private static final long WORKER_BITS = 10L;      // 最多 1024 个节点
    private static final long SEQ_BITS = 12L;         // 每毫秒 4096 个序列号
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

它有两个工程约束：`workerId` 必须全集群唯一，需要借助 ZooKeeper、数据库或者配置中心的租约来分配，节点重启后也不能随意复用冲突的 ID；机器时钟不能大幅回拨，NTP 校时最好平滑步进，代码里对回拨直接抛错比默默生成重复或倒退的 ID 更安全。如果允许短暂回拨，也可以等待时钟追平，超过阈值再失败。`workerId` 位数按实际节点规模调整时，要和序列号位数一起重新规划，否则容易和基因法预留的分片位打架。

如果不接受时钟依赖，可以用号段模式，由一张表集中分配 ID 区间：

```sql
BEGIN;
-- 业务侧在事务内锁定该行，取出当前 max_id（例如 1000）后回写 2000，
-- 应用缓存 (1000, 2000] 这段号码，用完再来领下一段
SELECT max_id FROM id_segment WHERE biz_tag = 't_order' FOR UPDATE;
UPDATE id_segment SET max_id = max_id + 1000 WHERE biz_tag = 't_order';
COMMIT;
```

号段模式把数据库的访问从“每生成一个 ID 一次”降到“每 1000 个 ID 一次”，还能结合时间戳做低位填充。工程上通常再加一层双缓冲：当前号段用完前异步预取下一段，避免流量尖峰时请求都卡在数据库行锁上。代价是数据库这一行成为写热点，需要控制并发和重试，实例重启会浪费一段未用完的号码；号码不连续在大多数业务里可以接受，但涉及连续流水号时要提前确认。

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
    bindingTables:
      - t_order,t_order_item
    shardingAlgorithms:
      db_inline:
        type: INLINE
        props:
          algorithm-expression: ds_${user_id % 2}
      table_inline:
        type: INLINE
        props:
          algorithm-expression: t_order_${user_id.intdiv(2) % 16}
```

分库与分表共用同一个 `user_id` 时要避开非互质取模陷阱：如果分库写 `user_id % 2`、分表又直接写 `user_id % 16`，偶数 `user_id` 只会落进 `ds_0` 的偶数表、奇数 `user_id` 只会落进 `ds_1` 的奇数表，32 张物理表里有一半永远为空；先整除库数再对表数取模（Groovy 行表达式里 `/` 返回浮点数，需用 `intdiv(2)` 做整数除法，等价于 `(user_id / 2) % 16`）才能把数据均匀打散到全部 32 张表。如果按基因法生成的 `order_id` 查询，就需要另配一条按订单号解析分片位的路由规则，不能继续用 `user_id` 表达式；`bindingTables` 则告诉中间件订单主表和明细表使用同一套分片规则，关联查询可以在单库内完成。没有配置绑定关系的表做 join，中间件只能广播后再归并，代价很高。

分页是最容易出问题的场景。`SELECT * FROM t_order ORDER BY created_at DESC LIMIT 100000, 20` 在单表上只是慢，分片后要让每张表都先取出前 100020 条参与归并再取 20 条，分片越多、偏移越大，扫描和网络开销增长越明显；中间件一般用流式归并控制客户端内存，但省不掉各分片的前置扫描。另外排序字段如果没有唯一键兜底，多个分片归并时相同 `created_at` 的顺序不稳定，翻页可能出现重复或漏行，至少要带上 `id` 作为次级排序。深分页应该改成游标方式，以上一页最后一条记录的 `(created_at, id)` 作为下一页条件，每个分片各取 `LIMIT 20` 后归并。

报表类的 `COUNT(*)`、`GROUP BY`、`SUM` 同样需要各分片预聚合再合并；`AVG` 不能直接对分片结果再平均，要拆成 `SUM` 和 `COUNT` 合并；`COUNT(DISTINCT)` 也不能简单相加，往往需要把去重字段拉回中间件合并或下沉到分析库。数据量大或维度多时，更适合通过 binlog 同步到 Elasticsearch 或 ClickHouse 专门做查询，MySQL 分片只负责交易主链路。

还要处理关联查询和事务。两张表都按 `user_id` 分片时，同一用户的订单和明细落在同一库的同一规则表里，中间件可以通过绑定表配置做本地 join；不同分片维度的表不要做跨库 join，要么冗余宽表，要么在应用层分批查询再组装。事务也是同理：同分片内是本地事务；跨用户转账这类跨分片写，ShardingSphere 虽然支持本地、XA 和 BASE 等事务类型，但 XA 的两阶段提交会带来性能和可用性代价，能用 TCC、Saga 和本地消息表做最终一致，或者把资源归到同一分片键下，尽量在模型上避开分布式事务。

## 平滑扩容：双写、回填与切换

取模分片最怕扩容：从 2 库扩到 4 库，大约一半数据要重新分布，直接改路由会导致查不到旧数据。平稳的做法是给新分片留过渡期：先开启双写，新写入同时落到旧库和新库；然后按主键或时间范围从旧库回填历史数据到新库，回填任务记录位点、限速执行，并且按主键幂等写入；接着做数据校验，按分片和日期抽样对比行数与汇总值；再开启影子读，把部分读请求同时发到新旧两边比对结果；确认无差异后切读、停旧写，旧库保留一段时间作为回滚手段。双写阶段没有跨库原子性，失败的那一边要靠重试和定时对账补齐，不能假设两边一定一致。

另一种思路是尽量避免取模扩容：一开始就建较多逻辑表，用一张路由表记录每个逻辑表落在哪个物理库，扩容时以逻辑表为单位搬迁，一次只动一部分逻辑表，风险可控；或者改用范围分片按时间切分，新数据写入新分片，老分片自然只读归档，代价是热点都集中在新分片。取模、一致性哈希、范围分片各有适用场景，但最好在动手前想清楚未来两三次扩容怎么走，路由表和双写方案也要提前预留。

## 分库分表之后的额外成本

分库分表解决的是单点容量，换来的是全局约束的缺失：没有跨库自增、没有跨库唯一索引、没有跨库外键，跨分片事务和聚合都要业务自己承担。运维上，应用实例数乘以库数就是连接池可能占用的连接总数，连接数翻倍很容易打满数据库的 `max_connections`；每次 DDL 要逐库逐表执行，还可能出现部分成功部分失败的中间状态；慢 SQL 排查要汇总所有分片的日志；备份恢复也要按库编排。

分库分表基本没有回头路，分片键一旦上线再想换，差不多就是一次全量数据迁移。所以在真正拆分之前，先确认索引、分区表、读写分离、归档和缓存是不是都做透了；确定要走这条路，就把全局 ID、跨分片查询清单、扩容方案和分片键一起设计好，别等拆完再补。

## 参考文档

- [MySQL 8.0 Reference Manual — Partitioning](https://docs.oracle.com/cd/E17952_01/mysql-8.0-en/partitioning.html)
- [ShardingSphere 5.0.0 — Sharding](https://shardingsphere.apache.org/document/5.0.0/en/features/sharding/concept/sharding/)
- [ShardingSphere 5.0.0 — Distributed Primary Key](https://shardingsphere.apache.org/document/5.0.0/en/features/sharding/concept/key-generator/)
- [Percona Blog — Horizontal Scaling in MySQL: Sharding Followup](https://www.percona.com/blog/horizontal-scaling-in-mysql-sharding-followup/)
- [Square Developer Blog — Cross-Shard Queries & Lookup Tables](https://developer.squareup.com/blog/cross-shard-queries-lookup-tables/)
