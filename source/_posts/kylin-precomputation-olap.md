---
title: "Kylin 与预计算：OLAP 引擎的另一种思路"
date: 2021-05-07 22:39:00
description: "在 MPP 引擎靠扫描取胜的时代，Kylin 选择提前算好 Cube 换取毫秒级响应。讲清维度、度量与 cuboid 的模型、构建和查询路由过程，以及 Cube 膨胀、数据新鲜度等代价与选型边界。"
categories:
  - 大数据
tags:
  - Kylin
  - OLAP
cover: /img/covers/kylin-precomputation-olap.svg
---

同一个多维报表查询，在按需计算的 MPP 引擎上可能要扫几秒到几十秒，而在 Kylin 里常常毫秒级就返回了。原因很直接：Kylin 不扫描明细数据，它早在离线构建阶段就把各种维度组合的聚合结果算好了。预计算是一种用空间和构建时间换查询延迟的思路，理解它的代价，比记住它能“秒杀”多少查询更重要。

<!-- more -->

## 为什么预计算依然有市场

BI 报表的特点是查询模式相对固定：固定的维度组合、固定的度量聚合，但要求高并发、低延迟，用户点一下筛选条件就期待立刻出结果。明细表动辄数十亿行，即使 MPP 引擎并行扫描能力很强，高并发下也会互相争抢资源。预计算把最耗时的“扫描 + 聚合”搬到离线阶段，查询时退化为对聚合结果的查找和少量汇总，延迟和并发能力都提升一个量级。

Kylin 的模型建立在 Hive 表之上：从 Hive 读取明细数据，按 Cube 定义计算聚合，写入 HBase 存储，查询引擎解析 SQL 后决定命中哪个 Cube、哪个 cuboid。

## Cube 模型：维度、度量与 cuboid

Cube 由维度（Dimension）和度量（Measure）组成。维度是分析视角，例如日期、店铺、品类、城市；度量是被聚合的数值，例如销售额求和、订单数计数、买家数去重。维度组合的所有子集称为 cuboid：假如有 A、B、C 三个维度，就会产生 `{A,B,C}`、`{A,B}`、`{A,C}`、`{B,C}`、`{A}`、`{B}`、`{C}` 以及 `{}` 共 8 个 cuboid，每个 cuboid 存该维度组合下各度量的聚合值。N 个维度的完整 Cube 有 2^N 个 cuboid，实际建模时会通过聚合组（Aggregation Group）、联合维度（Joint Dimension）、派生维度（Derived Dimension，由外键关联的维表属性推导）和必选维度把数量剪到可接受的程度。

度量里的去重计数（COUNT DISTINCT）是构建成本较高的部分：高基数字段需要 bitmap 或 HyperLogLog 之类的数据结构，内存占用和构建时间都会上升。度量的可加性也要注意：SUM、COUNT 可以直接在 cuboid 之间上卷；AVG 需要拆成 SUM 和 COUNT 分别存储再相除；非可加度量（如去重数）只能从明细或预聚合的中间状态合并得到。

```json
{
  "name": "order_sales_cube",
  "dimensions": ["order_date", "shop_id", "category_id", "city_id"],
  "measures": [
    {"name": "gmv", "function": "SUM", "column": "amount"},
    {"name": "order_cnt", "function": "COUNT", "column": "order_id"},
    {"name": "buyer_cnt", "function": "COUNT_DISTINCT", "column": "user_id"}
  ],
  "aggregation_groups": [
    {
      "includes": ["order_date", "shop_id", "category_id", "city_id"],
      "select_rule": {"hierarchy": [], "mandatory": []}
    }
  ]
}
```

（上面是简化后的模型定义片段，真实 cube 描述文件还包含 rowkey 编码、字典和聚合组规则。）

构建时，Kylin 从 Hive 读取数据，按维度编码拼出 RowKey 存入 HBase，度量列作为 value。查询入口通过 JDBC 或 REST 接收 SQL，Query Server 解析 SQL、匹配 Cube，再从 cuboid 中找维度集合等于查询维度或为其超集的候选；如果命中超集，还需要在查询时做一次上卷聚合。

```sql
-- SQL 针对模型中的事实表编写，Kylin 会匹配到 order_sales_cube
SELECT order_date, city_id,
       SUM(amount) AS gmv,
       COUNT(DISTINCT user_id) AS buyers
FROM dwd_order
WHERE order_date BETWEEN '2021-05-01' AND '2021-05-06'
GROUP BY order_date, city_id;
```

## 增量构建与数据新鲜度

按天分区的表通常使用增量构建：每天只构建新增分区的 segment，再定期把相邻 segment 合并，避免大量小 segment 拖慢查询。历史数据修正或维度调整时，需要触发对应时间范围的重新构建（refresh）。Kylin 也尝试过流式构建，但组件链路复杂、运维成本高，当时的主流用法仍是离线 T+1 或小时级。

这意味着数据的延迟取决于构建调度：凌晨跑完离线任务才能构建当天的 Cube，BI 上午才能看到昨天的数据。实时分析需求不适合压在 Kylin 上。

## Cube 膨胀与典型坑点

- **维度组合爆炸**：维度一多，cuboid 数量指数增长，构建时间和 HBase 存储都会失控。建模时要区分高频查询维度和低频维度，用聚合组隔离，避免把明细维表的所有字段都做成维度。
- **高基数维度**：用户 ID、订单号这类列作为维度会让 cuboid 行数接近明细，失去预计算意义；通常做成度量（去重计数）而不是维度。
- **模型变更成本高**：新增一个维度或修改度量，往往需要重新构建整个 Cube 或创建新 Cube 并回刷历史数据。上线前要尽量和业务确认分析口径。
- **查询不命中**：SQL 用了未定义的维度、或者过滤条件跨了多个 Cube，查询可能回退到 Hive 明细表，耗时陡增。监控查询命中的 Cube 和 cuboid 很重要。
- **组件依赖多**：Hadoop/Hive、HBase、ZooKeeper、Kylin 本身，任意一环抖动都影响构建或查询，排查链路长。

## 和 MPP 引擎怎么取舍

ClickHouse、Presto 这类引擎近年来发展很快，按需计算、灵活支持临时 SQL、数据延迟低，配合物化视图和预聚合也能做高性能报表。Kylin 的优势在于把固定查询模式压到极致：维度稳定、并发高、延迟要求苛刻的报表场景仍然很合适；劣势是灵活性差、运维组件多、数据延迟高。很多团队的实际选择是组合：实时或 ad-hoc 查询走 ClickHouse，固定报表和看板走预计算层。选型时先问清楚“查询模式是否稳定、延迟和并发要求有多高、数据能接受多长的延迟”，答案自然就出来了。
