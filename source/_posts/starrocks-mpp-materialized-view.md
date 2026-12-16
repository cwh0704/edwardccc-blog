---
title: "StarRocks 入门：MPP 架构与物化视图"
date: 2025-06-25 20:16:00
description: "从 FE/BE 架构、列式存储与 CBO 优化器讲起，结合异步物化视图的创建、刷新和透明改写，总结 StarRocks 与 ClickHouse 的取舍及落地时的常见坑点。"
categories:
  - 大数据
tags:
  - StarRocks
  - OLAP
cover: /img/covers/starrocks-mpp-materialized-view.svg
---

最近给一个报表系统做查询加速，底层是一张按天分区的订单明细表，看板动辄要扫最近 90 天的数据。最早的办法是加几张预聚合表，定时任务每小时跑一遍，结果每次业务改口径，ETL 脚本和回刷任务都要跟着改，不到两个月就没人说得清哪张表对应哪个指标了。后来在测试环境搭了一套 StarRocks 3.x，重点验证了它的物化视图和透明改写能力。

<!-- more -->

## FE/BE 架构与数据是怎么存的

StarRocks 是典型的 MPP（Massively Parallel Processing）架构，节点分成 FE 和 BE 两类。FE 负责接收连接、解析 SQL、生成执行计划和管理元数据，多个 FE 之间是主从加选举的关系，元数据通过多数派复制保证高可用；BE 负责实际的数据存储和计算，查询计划会被切成多个 fragment 并发下发到各个 BE，再通过交换算子汇总结果。

数据在 BE 上按表、分区、分桶（Tablet）逐层拆分。每个 Tablet 默认三副本，是复制和调度最小单位；Tablet 内部以 Rowset 和 Segment 组织，按列存储，每列再按页做字典、RLE、bitmap 等编码压缩。表在写入时按排序键（sort key）有序，每个 Segment 有一千来行一条的前缀索引，读取时结合 ZoneMap、Bloom Filter、Bitmap 索引做文件级和页级裁剪。执行层是向量化加 pipeline 调度，算子之间以批为单位传递列式数据，这也是它在多表关联和聚合上比传统预聚合方案灵活的基础。

从 3.x 开始，StarRocks 还提供了存算分离模式：数据落在对象存储，BE 的角色换成无状态的 CN 节点，本地盘只做缓存。这个模式适合计算负载有明显波峰波谷、又不想为峰值常备资源的团队，代价是冷查询要走对象存储，延迟不如本地盘稳定。

## 物化视图：同步 Rollup 与异步 MV

StarRocks 里有两种物化视图，定位差别很大。**同步物化视图**更接近传统意义上的 rollup，只能建在单表上，写入时同步更新，支持有限的聚合函数，好处是优化器可以无条件透明改写。它适合“同一张明细表上固定几种维度组合”的简单场景。

**异步物化视图**用标准 SQL 定义，支持多表关联和较复杂的查询，刷新方式可以是定时、手动或按数据变化触发。它既可以自己建在单表上替代预聚合表，也能把多条明细表的关联结果固化下来。查询改写依赖优化器做语义匹配：原查询的过滤条件要能映射到视图定义上，聚合要能通过视图结果二次汇总。下面的例子在测试库里建了一张主键表，再定义一个按品类和日期聚合的异步视图：

```sql
CREATE TABLE dws_order_detail (
  order_id    BIGINT       NOT NULL,
  dt          DATE         NOT NULL,
  user_id     BIGINT       NOT NULL,
  category_id INT          NOT NULL,
  amount      DECIMAL(18,2) NOT NULL
)
PRIMARY KEY (order_id, dt)
DISTRIBUTED BY HASH(order_id) BUCKETS 16
PROPERTIES ("replication_num" = "3");

CREATE MATERIALIZED VIEW mv_category_daily
DISTRIBUTED BY HASH(category_id) BUCKETS 4
REFRESH ASYNC EVERY (INTERVAL 10 MINUTE)
AS
SELECT dt, category_id, COUNT(*) AS order_cnt, SUM(amount) AS gmv
FROM dws_order_detail
GROUP BY dt, category_id;
```

写完后用 `REFRESH MATERIALIZED VIEW mv_category_daily;` 手动刷一次，再对原始查询执行 `EXPLAIN`，计划里如果出现对 `mv_category_daily` 的扫描，说明透明改写生效了。改写不成功时，通常不是视图白建了，而是查询里多了视图没覆盖的列、过滤条件对列做了函数包裹，或者聚合表达式对不上。视图元数据里可以查上次刷新状态和刷新耗时，排查时先看这两项。

## CBO 优化器与统计信息

同步 MV 时代主要靠规则改写，异步 MV 和复杂关联则依赖基于代价的 CBO。StarRocks 的 CBO 会结合统计信息估算每个算子的行数和字节数，决定 join 顺序、使用 broadcast 还是 shuffle 分布、是否下推 runtime filter。Runtime filter 在执行时用探测侧的真实数据生成 Bloom Filter 或 min/max，直接过滤掉大量不匹配的扫描行，多表 join 时收益非常明显。

CBO 的效果高度依赖统计信息是否新鲜。表刚导入大批数据、或者新建了视图之后，如果没有触发统计收集，优化器很容易按旧基数选出错误的分布方式。生产上我会关注 FE 的自动统计收集任务是否正常，并在大批量导入后显式执行一次 `ANALYZE TABLE`。另外，低基数列（比如状态、渠道）可以开启全局字典优化，让字符串编码成整数后再参与比较和分组。

## 和 ClickHouse 怎么选，有哪些坑

两者都擅长海量数据的分析查询，但侧重点不同：

| 维度 | StarRocks | ClickHouse |
| --- | --- | --- |
| 多表关联与并发 | CBO 较成熟，runtime filter 和 colocate join 好用 | 单表扫描极强，复杂 join 更吃内存和调参 |
| 明细更新 | Primary Key 表支持按主键更新和部分列更新 | 以批量导入为主，更新走异步 mutation 或轻量更新 |
| 物化视图 | 支持透明改写和多表异步视图 | 更接近增量触发器，查询侧一般需自行改写 |
| 生态与社区 | MySQL 协议友好，管理界面较完整 | 社区大、函数丰富，运维工具链多 |

在本地测试环境（三台 16C/64G 节点，一千万行示例数据）里，命中物化视图后扫描行数下降了两个数量级，查询耗时从秒级降到百毫秒以内，但这只能说明改写生效，不能当作选型基准。实际落地时最容易踩的坑有三个：一是刷新太频繁，异步视图刷新任务和查询抢资源，甚至出现重叠刷新，需要错开高峰并按分区刷新；二是分桶数拍脑袋设得太大，导致 Tablet 过多、FE 元数据压力和 BE 打开文件数上涨；三是主键表的删除和更新会累积版本，需要确认 compaction 是否跟得上。

总体来看，如果需求是“多张表关联后的宽表分析、口径经常变、还希望 SQL 尽量标准”，StarRocks 的物化视图能省掉不少预聚合表的维护工作；如果是日志型宽表单表扫描、极少更新，ClickHouse 依然是很难绕开的选项。
