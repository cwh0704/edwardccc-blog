---
title: "实时数仓入门：Kafka + Flink + ClickHouse"
date: 2022-08-07 21:25:00
description: "搭建从 MySQL CDC 到 Kafka、Flink 计算再到 ClickHouse 查询的实时链路，讨论事件时间乱序、维表关联、回撤处理以及 ClickHouse 写入幂等和分区去重的落地方式。"
categories:
  - 大数据
tags:
  - 实时数仓
  - ClickHouse
cover: /img/covers/realtime-warehouse-kafka-flink-clickhouse.svg
---

做大屏的人提了一个需求：想看五分钟前的实时成交额和热门店铺排行。离线数仓 T+1 满足不了，于是开始搭一条 MySQL binlog → Kafka → Flink → ClickHouse 的链路。组件都是现成的，Demo 两小时就跑通了，真正上线才遇到问题：订单状态更新后大屏金额没有回撤，迟到的事件被算进了错误的时间窗口，作业重启后 ClickHouse 里多出一批重复行。

<!-- more -->

## 链路分层与选型

2022 年比较常见的组合是：Canal 或 Debezium 监听 MySQL binlog 写入 Kafka 作为 ODS；Flink 1.14/1.15 消费 ODS，做清洗、维表关联和窗口聚合，产出 DWD/DWS 再写回 Kafka 或直接写 ClickHouse；ClickHouse 22.x 存明细或宽表，对外提供低延迟查询。Kafka 在这里不仅是管道，也是回放缓冲：下游逻辑变更或 ClickHouse 表结构升级时，可以从保留期内重放；多个下游（实时大屏、风控、推送）也能解耦。Flink CDC 2.x 可以直接从 MySQL 读增量快照省掉 Canal，但链路少了一层可回放存储，源库连接和全量阶段压力也耦合在 Flink 作业里，团队需要按场景取舍。

Kafka topic 设计上，按业务表或业务域划分即可，关键是 key 选业务主键（如 `order_id`），让同一实体的变更进入同一分区、保持局部有序；分区数决定 Flink Source 的最大并行度，预留余量但别过度。消息格式早期用 JSON 便于排查，字段多、上下游多时再考虑 Schema Registry + Avro/Protobuf 管理演进。

## Flink 计算：乱序、维表与回撤

流计算必须显式面对乱序。以事件时间做 1 分钟滚动窗口，需要设置合理的 watermark 容忍延迟，并给空闲分区设置超时，否则一个没有数据的 Kafka 分区会把整个作业的 watermark 卡住：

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
    order_cnt    BIGINT,
    PRIMARY KEY (window_start, shop_id) NOT ENFORCED
) WITH (
    'connector' = 'jdbc',
    'url' = 'jdbc:clickhouse://10.0.0.31:8123/rt',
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

比乱序更麻烦的是**回撤**。订单状态会从已支付变为退款、取消，如果 DWS 是按 `order_id` 持续更新的累计结果，Flink SQL 会产生 +I/-U/+U 的 changelog。窗口聚合在窗口关闭前更新、关闭后输出一次，相对好处理；持续聚合则要确认下游能表达删除或更新。ClickHouse 的 MergeTree 不支持行级更新，不能直接吃回撤流。

维表关联是另一个高频问题。Flink SQL 常用的 lookup join 在每条记录到达时查一次外部维表，靠 `lookup.cache.max-rows` 和 `lookup.cache.ttl` 做缓存；好处是维表变更在 TTL 后自动生效，坏处是缓存失效瞬间的并发查询会打到 MySQL，且 TTL 内的维度变化不可见。对于小维度，可以改成广播流或全量缓存；对于强一致的时点维度，则在事件里带上当时的维度快照，避免依赖当前维表值。

## ClickHouse 落地：用版本和去重换幂等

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
    version    UInt64,          -- 例如 update_time 毫秒 + 变更序号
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
           argMax(pay_amount, version) AS pay_amount
    FROM rt.dwd_order_event
    WHERE event_time >= now() - INTERVAL 1 HOUR AND is_deleted = 0
    GROUP BY shop_id, order_id
)
WHERE status = 'PAID'
GROUP BY shop_id;
```

`ReplacingMergeTree` 只在后台 merge 时合并相同排序键的数据，查询时直接用 `FINAL` 或像上面这样用 `argMax(..., version)` 才能看到稳定结果；分区键要选不会随时间变化、同一订单永远落在同一分区的字段，否则跨分区的同 key 数据永远不会被合并。对于只需要插入的日志类数据，可以给每条事件加唯一事件 ID，用 `ReplacingMergeTree` 或查询侧去重来处理重放重复。

写入端还有几个经验：批次不要太小，单表每秒多次零散 insert 会不断生成小 part，触发 `Too many parts` 并拖慢合并，Flink Sink 按几千行或秒级攒批；分区不要过细，按天已经足够；需要全局去重或聚合时在查询侧用 `uniqExact`/`argMax`，数据量更大再引入物化视图或预聚合表。Flink 侧可以给 JDBC Sink 配置重试和批量参数，但不要幻想它提供精确一次，接受至少一次并用版本号消除重复才是这套链路最稳的落地方式。

## 边界与监控

- **数据新鲜度不止是端到端延迟**：要看 MySQL binlog 采集延迟、Kafka consumer lag、Flink Checkpoint 时长与反压、ClickHouse 写入耗时和 part 数量。任一环节堆积都会让大屏数字停住。
- **迟到数据**：超过 watermark 的事件会被丢弃或需要配置侧输出流；允许迟到时间越大，结果越准但延迟越高；对账类场景要按天与离线数仓对账，发现口径或漏数差异。
- **回灌与修正**：Kafka 保留期决定能回放多久；修正历史数据通常另建新表回灌后切换查询表，避免在生产表上做大规模 mutation。
- **不要过度实时**：分钟级大屏用这套链路很合适，但复杂多表关联、历史回溯和强一致财务口径仍应交给离线数仓。实时和离线共用同一份指标定义、定期对账，才是实时数仓能长期可信的前提。
