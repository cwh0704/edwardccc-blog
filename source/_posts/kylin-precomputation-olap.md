---
title: "Kylin 与预计算：OLAP 引擎的另一种思路"
date: 2021-05-07 22:39:00
description: "在按需扫描的 MPP 引擎之外，Kylin 选择提前算好 Cube 换取低延迟与高并发。梳理模型、度量、cuboid 的表示，构建与查询路由过程，以及 Cube 膨胀、数据新鲜度与选型边界。"
categories:
  - 大数据
tags:
  - Kylin
  - OLAP
cover: /img/covers/kylin-precomputation-olap.svg
---

同一个多维报表查询，在按需计算的 MPP 引擎上可能要扫几秒到几十秒，而在 Kylin 里常常毫秒级就返回了。原因很直接：Kylin 不扫描明细数据，它在离线构建阶段就把各种维度组合的聚合结果算好了。预计算是一种用空间和构建时间换查询延迟的思路，理解它的代价，比记住它能“秒杀”多少查询更重要。

<!-- more -->

## 为什么预计算依然有市场

BI 报表的特点是查询模式相对固定：维度组合和度量基本可枚举，但要求高并发、低延迟，用户点一下筛选条件就期待立刻出结果。明细表动辄数十亿行，即使 MPP 引擎并行扫描能力很强，高并发下多个大查询互相争抢 CPU 和 IO，延迟很难稳定。预计算把最耗时的“扫描 + 聚合”搬到离线阶段，查询时退化为对聚合结果的查找和少量汇总，延迟和并发能力都能提升一个量级。

Kylin 的链路建立在 Hive 和 HBase 之上：从 Hive 表读取明细数据，按 Cube 定义计算各个 cuboid 的聚合，编码成 RowKey 写入 HBase；查询入口解析 SQL 后决定命中哪个 Cube、哪个 cuboid，再把查询翻译成 HBase 扫描。查询延迟基本取决于一次或几次 HBase 随机读，因此维度设计得当时可以做到几十毫秒级。

## 模型、Cube 与 cuboid

Kylin 3.x 把数据模型和 Cube 分成两份元数据。模型定义事实表、关联的查找表、可选维度列、度量列和分区日期列，一个模型可以被多个 Cube 复用；Cube 引用模型，进一步定义要使用的维度与度量、RowKey 编码、聚合组（Aggregation Group）和 HBase 列映射。

维度是分析视角，例如日期、店铺、品类、城市；度量是被聚合的数值，例如销售额求和、订单数计数、买家数去重。维度组合的所有子集称为 cuboid：A、B、C 三个维度的完整 Cube 会产生 `{A,B,C}`、`{A,B}`、`{A,C}`、`{B,C}`、`{A}`、`{B}`、`{C}` 和 `{}` 共 8 个 cuboid，每个 cuboid 存储该维度组合下各度量的聚合值。N 个维度的完整 Cube 有 2^N 个 cuboid，所以实际建模时会用几种规则裁剪：

- **必选维度（Mandatory）**：所有查询一定出现的维度，例如分区日期；不含它的 cuboid 都不用构建。
- **联合维度（Joint）**：总是成对或成组出现的维度，例如店铺 ID 和品类 ID，可以去掉只含其中一个的 cuboid。
- **层级维度（Hierarchy）**：存在从属关系的维度，如国家、省份、城市，只构建符合层级的维度前缀。
- **派生维度（Derived）**：由事实表外键关联的维表属性推导出来的维度，不需要在主表里冗余存储。

度量的可加性也要在设计时想清楚：SUM、COUNT 可以直接在 cuboid 之间上卷；AVG 需要拆成 SUM 和 COUNT 分别存储再相除；COUNT DISTINCT 最重，Kylin 提供两种实现，一种是用 HyperLogLog 做近似去重（精度/误差率可配，存储较小），另一种是用 Roaring Bitmap 做精确去重，需要借助全局字典把字符串映射成整数，存储和构建成本都更高，但跨 segment 合并能做到精确。确定要精确还是近似，往往比 Cube 本身更影响构建时间。

下面是从一个 Cube 描述文件里截取的简化片段，展示了维度、度量、RowKey 列和聚合组的关系：

```json
{
  "name": "order_sales_cube",
  "model_name": "order_sales_model",
  "dimensions": [
    {"name": "ORDER_DATE", "table": "DWD_ORDER", "column": "ORDER_DATE", "derived": null},
    {"name": "SHOP_ID", "table": "DWD_ORDER", "column": "SHOP_ID", "derived": null},
    {"name": "CATEGORY_ID", "table": "DIM_SHOP", "column": "CATEGORY_ID", "derived": null},
    {"name": "CITY_ID", "table": "DIM_SHOP", "column": "CITY_ID", "derived": null}
  ],
  "measures": [
    {
      "name": "GMV",
      "function": {
        "expression": "SUM",
        "parameter": {"type": "column", "value": "DWD_ORDER.AMOUNT"},
        "returntype": "decimal(19,4)"
      }
    },
    {
      "name": "BUYER_CNT",
      "function": {
        "expression": "COUNT_DISTINCT",
        "parameter": {"type": "column", "value": "DWD_ORDER.USER_ID"},
        "returntype": "hllc(10)"
      }
    }
  ],
  "rowkey": {
    "rowkey_columns": [
      {"column": "DWD_ORDER.ORDER_DATE", "encoding": "date", "encoding_version": 1, "isShardBy": false},
      {"column": "DWD_ORDER.SHOP_ID", "encoding": "integer:4", "encoding_version": 1, "isShardBy": false},
      {"column": "DIM_SHOP.CATEGORY_ID", "encoding": "integer:4", "encoding_version": 1, "isShardBy": false},
      {"column": "DIM_SHOP.CITY_ID", "encoding": "dict", "encoding_version": 1, "isShardBy": false}
    ]
  },
  "aggregation_groups": [
    {
      "includes": [
        "DWD_ORDER.ORDER_DATE", "DWD_ORDER.SHOP_ID",
        "DIM_SHOP.CATEGORY_ID", "DIM_SHOP.CITY_ID"
      ],
      "select_rule": {
        "hierarchy_dims": [],
        "mandatory_dims": ["DWD_ORDER.ORDER_DATE"],
        "joint_dims": [["DWD_ORDER.SHOP_ID", "DIM_SHOP.CATEGORY_ID"]]
      }
    }
  ]
}
```

真实的 Cube 描述还包含 `hbase_mapping`、自动合并区间、`isShardBy` 等字段。RowKey 由维度编码拼接而成，每个 cuboid 在 HBase 里的行键大致是“cuboid 标识 + 各维度编码值”，维度列的编码方式（`date`、`integer`、`dict` 等）直接影响扫描范围和存储大小；标记为 `isShardBy` 的维度会参与行键打散，避免构建写入和热点查询集中在少数 HBase Region。RowKey 中靠前的维度应放必选维度和过滤最频繁的维度，这样查询时能用前缀缩小 HBase 扫描范围。

查询时 SQL 针对模型中的事实表编写，例如：

```sql
SELECT order_date, city_id,
       SUM(amount) AS gmv,
       COUNT(DISTINCT user_id) AS buyers
FROM dwd_order
WHERE order_date BETWEEN '2021-05-01' AND '2021-05-06'
GROUP BY order_date, city_id;
```

## 构建过程与查询路由

构建时 Kylin 从 Hive 抽取事实表和维表数据，维表会生成快照并用映射表关联；随后对维度编码、构建字典（精确去重还需要全局字典），再计算所有需要的 cuboid，输出成 HBase 的 HFile 后 bulk load 到 HBase，这一整套结果对应一个 segment。构建引擎可以是 MapReduce，也可以是 Spark：简单度量（SUM、COUNT、MIN、MAX）用 Spark 更快，带 COUNT DISTINCT、TOP_N 这类复杂度量时 MapReduce 更稳。cuboid 的计算算法分两类，`layer` 是逐层从父 cuboid 聚合子 cuboid，省内存但多轮落盘；`inmem` 把数据载入内存一次算出全部 cuboid，速度快但吃内存。Kylin 默认 `auto`，按维度数阈值选择，维度少时用内存算法，维度多时回退到逐层算法，也可以通过 `kylin.cube.algorithm` 强制指定。

查询入口通过 JDBC 或 REST 接收 SQL，Query Server 用 Calcite 解析 SQL，根据 FROM 表、过滤列、分组维度和聚合函数匹配可用的 Cube 与 cuboid。查询维度必须被某个 cuboid 的维度集合覆盖；如果选中的 cuboid 维度比查询多，就要在查询时做一次上卷聚合，Kylin 会尽量选择额外维度最少的 cuboid。命中后把维度值按相同编码拼成扫描前缀，向 HBase 发范围扫描，再在内存中完成聚合、排序和分页。

如果 SQL 找不到任何匹配的 Cube，默认会直接报错；Kylin 支持配置查询下推（Query Pushdown），在 `kylin.properties` 里配置 `kylin.query.pushdown.runner-class-name` 和 Hive/Spark SQL 的 JDBC 连接后，未命中 Cube 的查询可以转交给备份引擎执行。下推是兜底手段，延迟会回到秒级甚至更慢，不能把它当作预计算链路的一部分。监控查询命中了哪个 Cube、哪个 cuboid，以及下推比例，是发现模型漏配维度的有效办法。

## 增量构建与数据新鲜度

按天分区的表通常使用增量构建：每天只构建新增日期范围的 segment，再按自动合并策略把小 segment 合成中等、大的 segment，避免 segment 太多拖慢查询规划。自动合并、`volatile_range`（最近几天不参与合并）和 `retention_range`（只保留最近多少天）都在 Cube 级别配置。历史数据修正或维表数据变更时，需要按时间范围重新构建或刷新对应 segment；由于维表是在构建时做快照的，维表字段更新后，旧 segment 里仍是旧值，必须刷新对应时间范围才能看到新维度值。

这意味着数据延迟取决于构建调度：凌晨跑完离线任务才能构建当天的 segment，报表上午才能看到昨天的数据。Kylin 3.x 提供过基于 Kafka 的实时 OLAP 方案，由 Streaming Receiver 在内存里构建 cuboid、定期上传并落成 segment，查询时把实时部分与 HBase 历史部分合并；但这条链路要额外部署 Receiver、Coordinator 等组件，运维复杂度高，主流用法仍然是离线 T+1 或小时级。

## Cube 膨胀与典型坑点

- **维度组合爆炸**：维度一多，cuboid 数量指数增长，构建时间和 HBase 存储都会失控。建模时区分高频和低频查询维度，用聚合组隔离，善用必选、联合、层级维度；不要把所有维表字段都做成维度。
- **高基数维度**：用户 ID、订单号这类列作为维度会让 cuboid 行数接近明细行数，失去预计算意义；通常把它们做成去重度量而不是维度。
- **模型变更成本高**：新增维度、修改度量或调整聚合组，往往需要重建 Cube 并回刷全部历史 segment，上线前要和业务尽量确认分析口径。
- **查询不命中 Cube**：SQL 用了未定义的维度、不支持的函数组合，或过滤了非维度的明细列，都可能无法匹配 Cube；没配下推时直接报错，配了下推则回退到 Hive 明细扫描，耗时陡增。上线前把核心报表 SQL 全部跑一遍，确认命中的 cuboid 符合预期。
- **组件依赖多**：Hadoop/Hive、HBase、ZooKeeper、Kylin 本身，任意一环抖动都会影响构建或查询，排查链路比单机 MPP 引擎长。

## 和 MPP 引擎怎么取舍

ClickHouse、Presto 这类引擎近年来发展很快，按需计算、灵活支持临时 SQL、数据延迟低，配合物化视图和预聚合也能做高性能报表，但高并发扫描受集群资源约束，临时查询和重度报表往往互相影响。Kylin 的优势在于把固定查询模式压到极致：维度稳定、并发高、延迟要求苛刻的报表场景仍然很合适；劣势是灵活性差、运维组件多、数据延迟高、模型变更成本大。

很多场景的实际选择是组合：实时查询和 ad-hoc 分析走 ClickHouse，固定报表和看板走预计算层。选型前先回答三个问题：查询模式是否稳定可枚举，延迟和并发要求有多高，数据能接受多长的延迟。如果报表 SQL 经常临时加维度、业务口径一周改几次，预计算的维护成本可能比收益更高；反之，几百个固定报表同时在线、要求亚秒级响应的场景，预计算的价值就很直接。

## 参考文档

- [Apache Kylin Documentation — Model](https://kylin.apache.org/docs/model/intro/)
- [Apache Kylin Documentation — Aggregate Index](https://kylin.apache.org/docs/model/manual/aggregation_group/)
- [Apache Kylin Documentation — Manual Modeling](https://kylin.apache.org/docs/model/manual/modeling/)
- [Architecture of Kylin 4.X (Apache Kylin Wiki)](https://cwiki.apache.org/confluence/spaces/KYLIN/pages/158868256/Architecture+of+Kylin+4.X)
- [Apache Kylin: Architecture, Challenges & Optimization (Tiger Analytics)](https://www.tigeranalytics.com/perspectives/blog/unlocking-data-insights-what-you-must-know-about-apache-kylin/)
