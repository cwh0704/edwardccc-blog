---
title: "数据仓库分层：ODS、DWD、DWS 与 ADS"
date: 2022-07-21 22:37:00
description: "以订单场景说明 ODS、DWD、DWS、ADS 四层的职责边界、命名规范与建模过程，拆解去重、口径统一、拉链维表和指标可加性等常见问题及实践中的取舍。"
categories:
  - 大数据
tags:
  - 数据仓库
  - 数仓分层
cover: /img/covers/data-warehouse-layering-ods-dwd.svg
---

同一个 GMV，一个看板从订单明细表直接汇总，另一个从支付流水表计算，结果一个算了下单未支付，一个只算已支付，退款也没扣。数仓分层常被当成"命名规范"来背，实际起作用的是两件事：让口径只有一个出处，让上游表结构变化不会一夜之间传导到所有报表。

<!-- more -->

## 四层的职责划分

以电商交易为例，2022 年常见的离线数仓栈是 Hive 3.x + Spark SQL 3.x，ODS、DWD、DWS、ADS 四层加上维表层 DIM。有的团队会在 DWD 和 DWS 之间再加一层 DWM 做中间汇总，职责划分类似。

ODS（贴源层）保持源系统结构与粒度，只做字段类型统一、分区字段、抽取时间等必要加工。可以按天全量快照（`_df`）或按天增量（`_di`，来自 binlog/抽数），原则是尽量不写业务逻辑，方便溯源和重建。

DWD（明细层）面向业务过程做清洗和规范化：过滤测试/爬虫数据、处理空值与枚举标准化、去重、消除缓慢变化，必要时把常用维度退化进事实表。粒度和主键必须写清楚，例如一行一个订单、一行一个订单明细事件或一行一次支付流水。按粒度还可以分为事务事实表（记录某刻发生的事件）、周期快照事实表（每天固定时点的存量，如账户余额）和累积快照事实表（跟踪订单从下单到完成的生命周期，多个时间字段随状态更新）。

DIM（维度层）放用户、商家、商品、渠道等一致性维度，缓慢变化维用拉链表记录生效区间，多个主题共用同一份编码。

DWS（汇总层）按主题、粒度、周期（1d/7d/30d）做轻度聚合，保留常用分析维度，存放可复用的原子指标和可再聚合的组合结果，例如商家日汇总、类目日汇总。指标要区分可加性：金额、订单数可以任意维度相加；库存、余额这类半可加指标只能按部分维度汇总，跨时间累加没有意义；转化率、客单价这类比率型指标不可加，应该由可加组件在 ADS 或查询时计算。

ADS（应用层）面向具体报表、接口或大屏的结果宽表，一个应用一张表，尽量直接可查，不再被其他层反向依赖。

命名上可以统一成 `层_主题_实体_周期` 的形式，例如 `dwd_trade_order_di`、`dws_trade_shop_1d`、`ads_trade_gmv_board_1d`；`dt` 分区用 `yyyy-MM-dd`，金额统一 `DECIMAL(18,2)`，时间字段区分 `create_time`、`pay_time`、`update_time`，每张表和字段都写注释和负责人。

分层依赖只能单向：ODS → DWD → DWS → ADS，ADS 之间不互相引用，避免出现改一张表牵连一片。表名中的周期后缀需与数据口径一致：`di` 表示日增量，`df` 表示日全量，`_1d` 表示日粒度汇总；命名与实际含义不一致时，需同步修正表名和说明。

## 订单建模示例

假设 MySQL 有订单表 `orders`、订单明细表 `order_items`。ODS 每天抽一份全量快照 `ods_trade_order_df`，DWD 负责当天快照去重、清洗和状态标准化：

```sql
-- DWD：基于 ODS 全量快照，按订单号取最新一条，过滤测试数据
INSERT OVERWRITE TABLE dwd_trade_order_df PARTITION (dt = '${bizdate}')
SELECT order_id, user_id, shop_id, channel,
       CASE status WHEN '0' THEN 'CREATED'
                   WHEN '1' THEN 'PAID'
                   WHEN '2' THEN 'SHIPPED'
                   WHEN '3' THEN 'FINISHED'
                   WHEN '4' THEN 'CANCELLED' END AS order_status,
       CAST(pay_amount AS DECIMAL(18, 2)) AS pay_amount,
       create_time, pay_time, refund_time, update_time
FROM (
    SELECT o.*,
           ROW_NUMBER() OVER (PARTITION BY order_id
                              ORDER BY update_time DESC, etl_time DESC) AS rn
    FROM ods_trade_order_df o
    WHERE o.dt = '${bizdate}'
      AND NOT EXISTS (
          SELECT 1
          FROM dim_test_shop s
          WHERE s.shop_id = o.shop_id
      ) -- 示例：剔除测试店铺，避开子查询含 NULL 时 NOT IN 静默返回空集
) t
WHERE rn = 1;
```

DWD 里的 `order_status` 是标准化枚举，金额做了类型规整，重复数据在这里收敛。静态分区 `INSERT OVERWRITE` 保证同一 `dt` 重跑幂等；如果表很大，也可以把 `dt` 作为动态分区，但要注意 Hive 动态分区默认参数 `hive.exec.max.dynamic.partitions` 和每个分区产生的小文件。接下来 DWS 做商家日粒度汇总，只放可加的原子指标，并保留渠道等常用维度：

```sql
-- DWS：商家日粒度支付汇总，一行一个商家+渠道
INSERT OVERWRITE TABLE dws_trade_shop_1d PARTITION (dt = '${bizdate}')
SELECT shop_id, channel,
       COUNT(DISTINCT order_id) AS pay_order_cnt,
       SUM(pay_amount)         AS pay_amount,
       COUNT(DISTINCT user_id) AS pay_user_cnt
FROM dwd_trade_order_df
WHERE dt = '${bizdate}'
  AND order_status IN ('PAID', 'SHIPPED', 'FINISHED')
  AND pay_time IS NOT NULL
  AND to_date(pay_time) = '${bizdate}'
GROUP BY shop_id, channel;
```

ADS 再按看板需要关联维度和计算比率，例如把 DWS 与 DIM 里的商家信息关联，算客单价、环比等派生指标。口径定义要落成文档或指标字典：比如"GMV"明确为已支付订单金额、按支付时间归属、是否扣除退款、是否含运费；"支付用户数"明确是 `COUNT(DISTINCT user_id)`。同名指标如果在不同看板使用不同退款口径，仍会产生结果分歧；需统一指标定义与计算出口，再由各层引用。

指标字典里最好把原子指标、派生指标的构成写清楚，例如客单价 = 支付金额 / 支付订单数，下游只能引用这个定义，不能各自重写。

## 时间口径、去重与回补

时间口径最容易出问题。下单、支付、完成、退款发生在不同时间，全量快照按当天状态计算时，昨天支付的订单今天退款，今天的当日指标会回退，历史分区却不会自动变。要明确报表是"按支付日期的次日快照"还是"按当前状态回溯"，涉及退款回撤时通常要保留事实流水或每日重算最近 N 天。

去重指标不可加。`COUNT(DISTINCT)` 跨天不能简单相加，跨店、跨渠道的用户数也会重复。DWS 要么保留明细用于下钻，要么用 bitmap/近似去重结构，并在指标说明里写清近似误差；半可加指标如库存余额也不能按日期 SUM，要看期末值或日均值。

拉链维表的关联时点同样要卡死。订单要关联下单当时的商家等级或类目，不能直接取当前最新值，关联条件必须带生效区间 `dim.valid_from <= order.create_time AND order.create_time < dim.valid_to`，当前有效行的 `valid_to` 用 `9999-12-31` 占位。拉链的关链和开链要和业务变更时间对齐，否则边界当天会出现两条有效记录或查不到维度。

汇总粒度、依赖关系和存储成本要一起权衡。DWS 建得太宽太细，行数接近明细，存储和计算没省多少；建得太粗又会丢失下钻维度，最后被迫从 DWD 重算，经验是按查询模式选粒度，把最常用的维度放进粒度里。为了赶报表让 ODS 直接拼 ADS、或让另一个报表复用 ADS，短期快但会迅速失控；两个报表需求相近时，应该把公共逻辑沉到 DWS，在 ADS 之间互相抄只会越来越难维护。

ODS 每天存一份全量 `_df` 实现简单、回补方便，数据量大时存储增长很快，可以对稳定分区做归档，或改成增量 `_di` 加合并，权衡点在于回补历史和存储成本，不能为了省空间把 ODS 存成已经清洗过的中间结果。

重跑和数据质量要前置。所有加工任务要能按分区幂等重跑（`INSERT OVERWRITE`），上游延迟时要有前置校验和补数机制；对主键唯一性、金额非负、行数波动设置稽核规则，比出问题后人工对数省事得多。

分层有没有用，看新增一个报表要改几层、改几处：每次都要从 ODS 重写一遍 SQL，说明公共汇总沉得不够；源表一处字段变动就要改十几个下游，说明边界没有守住。

## 参考文档

- [Alibaba Cloud DataWorks Documentation — Data Warehouse Layering](https://www.alibabacloud.com/help/en/dataworks/user-guide/data-warehouse-layering)
- [Alibaba Cloud MaxCompute Documentation — Data Warehouse Layers and Architecture](https://www.alibabacloud.com/help/en/maxcompute/user-guide/divide-a-data-warehouse-into-layers)
- [Alibaba Cloud MaxCompute Documentation — Rules for Data Access Between Data Warehouse Layers](https://help.aliyun.com/en/maxcompute/user-guide/specify-the-principles-for-using-data-at-different-layers)
- [Alibaba Cloud MaxCompute Documentation — Common Summary Fact Layer (DWS) Data Model](https://www.alibabacloud.com/help/en/maxcompute/user-guide/data-warehouse-service-layer)
- [Kimball Group — A Dimensional Modeling Manifesto](https://www.kimballgroup.com/1997/08/a-dimensional-modeling-manifesto/)
