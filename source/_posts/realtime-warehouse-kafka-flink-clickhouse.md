---
title: "实时数仓入门：Kafka + Flink + ClickHouse"
date: 2022-08-07 21:25:00
description: "从 MySQL CDC 经 Kafka、Flink 计算到 ClickHouse 落地的实时数仓链路，讨论事件时间乱序、维表关联、回撤处理，以及 ClickHouse 写入幂等、版本去重与分区合并的边界。"
categories:
  - 大数据
tags:
  - 实时数仓
  - ClickHouse
cover: /img/covers/realtime-warehouse-kafka-flink-clickhouse.svg
---

实时大屏需要看到分钟级的成交额和店铺排行，离线 T+1 满足不了，常见链路是 MySQL binlog → Kafka → Flink → ClickHouse。功能验证之外，还需检查订单状态更新后的金额回撤、迟到事件的窗口归属，以及作业重启后的重复写入；三类问题分别涉及变更语义、事件时间和写入一致性。

<!-- more -->

## 链路分层与选型

2022 年比较常见的组合是：Canal 或 Debezium 监听 MySQL binlog 写入 Kafka 作为 ODS；Flink 1.14/1.15 消费 ODS，做清洗、维表关联和窗口聚合，产出 DWD/DWS 再写回 Kafka 或直接写 ClickHouse；ClickHouse 22.x 存明细或宽表，对外提供低延迟查询。

Kafka 在这里不仅是管道，也是回放缓冲：下游逻辑变更或 ClickHouse 表结构升级时，可以从保留期内重放；多个下游（实时大屏、风控、推送）也能解耦。Flink CDC 2.x 可以直接从 MySQL 读增量快照省掉 Canal，全量阶段分块并行读并且不加全局读锁，但链路少了一层可回放存储，源库连接和全量阶段压力也耦合在 Flink 作业里，团队需要按场景取舍；

使用 Flink CDC 时还要注意每个并行 reader 的 `server-id` 范围和 MySQL 账号权限。

Kafka topic 设计上，按业务表或业务域划分即可，关键是 key 选业务主键（如 `order_id`），让同一实体的变更进入同一分区、保持局部有序；分区数决定 Flink Source 的最大并行度，预留余量但别过度。消息格式早期用 JSON 便于排查，字段多、上下游多时再考虑 Schema Registry + Avro/Protobuf 管理演进，至少也要给消息加上明确的 schema 版本字段，避免改字段后下游静默解析成 null。

## Flink 计算：乱序、维表与回撤

流计算必须显式面对乱序。以事件时间做 1 分钟滚动窗口，需要设置合理的 watermark 容忍延迟，并给空闲分区设置超时（`table.exec.source.idle-timeout`），否则一个没有数据的 Kafka 分区会把整个作业的 watermark 卡住：

```sql
-- Flink SQL 示例（1.15）：读取订单变更，按事件时间开窗聚合
CREATE TABLE kafka_orders (
    order_id BIGINT,
    shop_id  INT,
    user_id  BIGINT,
    status   STRING,
    pay_amount DECIMAL(18, 2),
    event_time TIMESTAMP(3),
    WATERMARK FOR event_time AS event_time - INTERVAL '5' SECOND
) WITH (
    'connector' = 'kafka',
    'topic' = 'ods_trade_order',
    'properties.bootstrap.servers' = '10.0.0.21:9092',
    'properties.group.id' = 'rt-dws-shop',
    'scan.startup.mode' = 'group-offsets',
    'format' = 'json'
);

CREATE TABLE ch_shop_minute (
    window_start TIMESTAMP(3),
    window_end   TIMESTAMP(3),
    shop_id      INT,
    pay_amount   DECIMAL(18, 2),
    order_cnt    BIGINT
) WITH (
    -- Flink 1.15 的 JDBC connector 没有内置 ClickHouse dialect，需自行提供或换社区 ClickHouse connector
    'connector' = 'jdbc',
    'url' = 'jdbc:clickhouse://10.0.0.31:8123/rt',
    'driver' = 'ru.yandex.clickhouse.ClickHouseDriver',
    'table-name' = 'dws_shop_minute',
    'sink.buffer-flush.max-rows' = '5000',
    'sink.buffer-flush.interval' = '2s'
);

INSERT INTO ch_shop_minute
SELECT
    window_start, window_end, shop_id,
    SUM(pay_amount) AS pay_amount,
    COUNT(*) AS order_cnt
FROM TABLE(TUMBLE(TABLE kafka_orders, DESCRIPTOR(event_time), INTERVAL '1' MINUTE))
WHERE status = 'PAID'
GROUP BY window_start, window_end, shop_id;
```

这里故意不给 JDBC 表声明主键：Flink 的 JDBC Sink 一旦有主键就切到 upsert 模式，而 ClickHouse 不支持标准 UPDATE，作业会生成写不进去的语句；窗口聚合输出的是只追加结果，按 append 模式写入即可。`ru.yandex.clickhouse.ClickHouseDriver` 是 2022 年常用的旧版驱动类名，换用新版驱动时类名是 `com.clickhouse.jdbc.ClickHouseDriver`。

**回撤**涉及旧状态从聚合结果移除，需要与乱序的时间边界分别处理。订单状态会从已支付变为退款、取消，如果直接把 MySQL CDC 的 changelog 塞进窗口聚合，Debezium/Canal 会先发一条 PAID 的插入事件，后面再发一条退款的更新事件；`WHERE status = 'PAID'` 只能过滤掉新事件，之前已经进入窗口的 PAID 记录仍然会被统计，大屏金额不会回撤。

更稳的做法是先按 `order_id` 在 Flink 状态里维护订单最新状态，或把 CDC 转成带 `+I/-U/+U` 的 changelog 流，再基于当前状态做窗口计算和更新。持续聚合的 DWS 结果会产生更新消息，ClickHouse 的 MergeTree 不支持行级更新，不能直接吃回撤流，需要把结果写成更新带版本号的表，由下游查询按版本取最新。

维表关联是另一个高频问题。Flink SQL 常用的 lookup join 在每条记录到达时查一次外部维表，靠 `lookup.cache.max-rows` 和 `lookup.cache.ttl` 做缓存；好处是维表变更在 TTL 后自动生效，坏处是缓存失效瞬间的并发查询会打到 MySQL，且 TTL 内的维度变化不可见。对于小维度，可以改成广播流或全量缓存；对于强一致的时点维度，则在事件里带上当时的维度快照，避免依赖当前维表值。

维表查询的 QPS、缓存命中率和 TTL 设置应该一起看，TTL 设得太短等于没缓存，太长又会导致关联到过期维度。

## ClickHouse 侧：版本号与查询去重

ClickHouse 写入链路没有事务。Flink 的 JDBC Sink 在 Checkpoint 完成前失败重试时，已经写入 ClickHouse 的批次会被重复写入；ClickHouse 无法回滚。务实的方案是**至少一次写入 + 写入幂等 + 查询去重**：

```sql
-- 明细表：同一 order_id 可能有多条状态变更，按 version 保留最新
CREATE TABLE rt.dwd_order_event
(
    order_id   UInt64,
    shop_id    UInt32,
    status     LowCardinality(String),
    pay_amount Decimal(18, 2),
    event_time DateTime64(3),
    version    UInt64,          -- 例如 update_time 毫秒 + 变更序号，全局单调
    is_deleted UInt8 DEFAULT 0
)
ENGINE = ReplacingMergeTree(version)
PARTITION BY toYYYYMM(event_time)
ORDER BY (shop_id, order_id);

-- 查询时用 argMax 取每个订单最新版本，不依赖后台 merge 是否已完成
SELECT shop_id,
       uniqExact(order_id) AS order_cnt,
       sum(pay_amount)     AS pay_amount
FROM (
    SELECT shop_id, order_id,
           argMax(status, version)     AS status,
           argMax(pay_amount, version) AS pay_amount,
           argMax(is_deleted, version) AS is_deleted
    FROM rt.dwd_order_event
    WHERE event_time >= now() - INTERVAL 1 HOUR
    GROUP BY shop_id, order_id
)
WHERE status = 'PAID' AND is_deleted = 0
GROUP BY shop_id;
```

这里有两个细节容易写错。`is_deleted` 和 `status` 必须先在子查询里按 `version` 聚合，再在外层过滤：如果在内层就写 `WHERE is_deleted = 0`，最新版本是删除标记时会把旧的未删除版本捞出来，结果反而多算。

`ReplacingMergeTree` 只在后台 merge 时合并相同排序键的数据，查询时直接用 `FINAL` 或像上面这样用 `argMax(..., version)` 才能看到稳定结果；分区键要选不会随时间变化、同一订单永远落在同一分区的字段，否则跨分区的同 key 数据永远不会被后台合并。

这里按 `toYYYYMM(event_time)` 分区时，同一订单的跨月更新会落在不同分区，`argMax` 查询仍然正确，但不能依赖 `FINAL` 去重；如果要用 `FINAL`，分区键就要改成和实体绑定，比如对订单表按 `cityHash64(order_id) % N` 分区。

写入端还有几个经验：批次不要太小，单表每秒多次零散 insert 会不断生成小 part，触发 `Too many parts` 并拖慢合并，Flink Sink 按几千行或秒级攒批；分区不要过细，按天已经足够；需要全局去重或聚合时在查询侧用 `uniqExact`/`argMax`，数据量更大再引入物化视图或预聚合表。Flink 侧为 JDBC Sink 配置重试和批量参数时，交付语义仍按至少一次处理；故障重放保留同一业务键与版本号，查询侧按版本消除重复，不能将 Sink 重试成功等同于精确一次。

如果用 Kafka 作为结果缓冲，也可以把 Flink 的两阶段提交能力用在 Kafka 上，再由 Kafka 到 ClickHouse 的下游做幂等写入，把一致性边界前移。

## 数据新鲜度与迟到处理

数据新鲜度要看整条链路，不能只看端到端延迟。MySQL binlog 采集延迟、Kafka consumer lag、Flink Checkpoint 时长与反压、ClickHouse 写入耗时和 part 数量，任一环节堆积都会让大屏数字停住。

迟到数据要在设计时定好边界。超过 watermark 的事件会被丢弃或需要配置侧输出流；允许迟到时间越大，结果越准但延迟越高。对账类场景要按天与离线数仓对账，发现口径或漏数差异。

回灌与修正依赖保留期和表设计。Kafka 保留期决定能回放多久；修正历史数据通常另建新表回灌后切换查询表，避免在生产表上做大规模 mutation。

该链路面向分钟级大屏。复杂多表关联、历史回溯与强一致财务口径仍由离线数仓承担；实时与离线共用指标定义，并定期按天对账，核对订单回撤、迟到事件和重放重复是否造成结果差异。

## 参考文档

- [Debezium 1.9 Documentation — Debezium Connector for MySQL](https://debezium.io/documentation/reference/1.9/connectors/mysql.html)
- [Apache Flink 1.15 Documentation — Joins](https://nightlies.apache.org/flink/flink-docs-release-1.15/docs/dev/table/sql/queries/joins/)
- [ClickHouse Documentation — ReplacingMergeTree Table Engine](https://clickhouse.com/docs/reference/engines/table-engines/mergetree-family/replacingmergetree)
- [Alibaba Cloud Community — Open-Source Real-Time Data Warehouse Solution Based on EMR OLAP](https://www.alibabacloud.com/blog/598583)
- [eBay Tech Blog — Block Aggregator: Real-time Data Ingestion from Kafka to ClickHouse with Deterministic Retries](https://innovation.ebayinc.com/stories/block-aggregator-real-time-data-ingestion-from-kafka-to-clickhouse-with-deterministic-retries/)
