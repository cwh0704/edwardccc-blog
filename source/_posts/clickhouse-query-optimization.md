---
title: "ClickHouse 查询优化：索引、分区与物化视图"
date: 2021-04-24 20:16:00
description: "从按订单号点查却扫完整个分区的慢查询出发，分析 ClickHouse 稀疏主键索引与跳数索引的适用边界，讲清分区裁剪、PREWHERE、物化视图配合 AggregatingMergeTree 的用法和排查步骤。"
categories:
  - 大数据
tags:
  - ClickHouse
  - 性能优化
cover: /img/covers/clickhouse-query-optimization.svg
---

按订单号返回一行，读取量却接近整月数据，通常需要检查排序键和实际扫描块。MergeTree 的主键索引按粒度记录位置，点查不会天然变成逐行定位。分区、稀疏索引、提前读取过滤列和预聚合分别改变不同阶段，优化前应先确认读取放大发生在哪里。

<!-- more -->

## 分区与排序键各自裁剪

数据写入形成多个独立数据片段，每个片段按排序键组织。主键索引记录稀疏标记，默认每粒度最多八千一百九十二行，还受字节限制影响。命中索引通常缩小到若干粒度范围，仍然需要读取并过滤这些范围，返回一行不代表只读一行。

排序键的前导等值条件通常最容易收紧范围，后续列的作用取决于前缀分布和条件表达式。缺少前导条件时，后列可能仍有部分剪枝，不能简单写成完全失效。把常见过滤组合与排序列对齐，比为每个偶发点查增加摘要索引更容易控制长期成本。

### 月分区需要明确时间范围

分区裁剪独立于主键索引，按月表达式分区时，直接比较日期半开区间更清楚。业务时间与写入时间是不同列，条件落错列会扫描无关分区，甚至算错结果。分区过细会增加目录、片段和合并管理开销，不宜按高基数订单号逐值分区。

排查应同时看活跃片段数量、分区行数与查询日志中的读取行数。日志需要等待刷新，检查时限定数据库、表和查询标识，避免同名表混淆。读取量大还可能来自排序或聚合前的宽投影，不能看到慢查询就立即修改索引粒度。

## 摘要索引与提前过滤

跳数索引为若干粒度记录摘要，只在摘要能够排除匹配时跳过数据。最小最大值适合与排序相关的范围列，有限集合适合块内不同值较少的列，布隆过滤适合等值与集合查询。全局基数低不代表每个块都可排除，大多数块都含目标状态时，摘要索引可能没有收益。

| 手段 | 减少的工作 | 明确边界 |
| --- | --- | --- |
| 分区裁剪 | 无关分区 | 条件必须对应分区表达式 |
| 主键索引 | 无关粒度范围 | 稀疏标记不定位单行 |
| 跳数索引 | 摘要排除的数据块 | 有误判或摘要饱和 |
| PREWHERE | 后续宽列读取 | 不自动减少所有粒度 |
| 物化视图 | 重复聚合输入 | 只处理触发写入的数据 |

有限集合超过容量后不能继续可靠地排除块，布隆过滤可能误判存在，但不会以允许的误判率漏掉真实匹配。索引粒度越粗，文件越小，剪枝也越粗。新加索引只自动覆盖后续写入，历史物化需要资源预算；元数据中出现索引定义，不代表所有旧片段已经具备索引。

提前过滤先读过滤所需的窄列，筛掉不匹配行后再读取其他列，适合宽表和强选择性条件。它与粒度剪枝不同，可能读取同样数量的粒度但减少字节。查询还应限制投影，避免把不需要的文本列一起取出；自动移动条件的结果需要结合实际读取量验证。

### 点查与宽表需要不同布局

订单号点查若持续扫描大量粒度，可以评估独立的按订单号排序表，而非不断收紧全表粒度。它会多保存一份数据，并增加写入和一致性维护。低频点查可能接受扫描，高频点查才值得承担第二份布局，不能用同一排序键同时满足所有分析与交易式访问。

## 八行实验验证聚合与回填

实验面向本地二十一点三版本，新建专用数据库，金额按整数分保存。先写四行历史数据，再创建视图并写四行新数据。查询同一个店铺日期，验证视图只收到新写入；使用固定历史编号回填后，再与明细聚合交叉校验。末尾只删除本次测试库。

```sql
CREATE DATABASE lab_clickhouse_2021;
CREATE TABLE lab_clickhouse_2021.events (
  event_date Date, shop_id UInt32, order_no String,
  amount UInt64, user_id UInt64,
  INDEX idx_order_no order_no TYPE bloom_filter(0.01) GRANULARITY 1
) ENGINE = MergeTree
PARTITION BY toYYYYMM(event_date)
ORDER BY (shop_id, event_date, order_no)
SETTINGS index_granularity = 2, index_granularity_bytes = 0;
INSERT INTO lab_clickhouse_2021.events VALUES
  ('2021-04-01',1,'o1',1000,10),('2021-04-01',1,'o2',2000,11),
  ('2021-04-02',2,'o3',3000,12),('2021-03-31',2,'o4',4000,12);
CREATE TABLE lab_clickhouse_2021.gmv_by_shop_day (
  event_date Date, shop_id UInt32,
  gmv AggregateFunction(sum, UInt64),
  buyers AggregateFunction(uniq, UInt64)
) ENGINE = AggregatingMergeTree ORDER BY (event_date, shop_id);
CREATE MATERIALIZED VIEW lab_clickhouse_2021.mv_gmv
TO lab_clickhouse_2021.gmv_by_shop_day AS
SELECT event_date, shop_id, sumState(amount) AS gmv, uniqState(user_id) AS buyers
FROM lab_clickhouse_2021.events GROUP BY event_date, shop_id;
INSERT INTO lab_clickhouse_2021.events VALUES
  ('2021-04-01',1,'o5',5000,10),('2021-04-01',1,'o6',6000,13),
  ('2021-04-02',2,'o7',7000,14),('2021-03-31',2,'o8',8000,12);
SELECT sumMerge(gmv) AS gmv, uniqMerge(buyers) AS buyers
FROM lab_clickhouse_2021.gmv_by_shop_day
WHERE event_date = '2021-04-01' AND shop_id = 1;
INSERT INTO lab_clickhouse_2021.gmv_by_shop_day
SELECT event_date, shop_id, sumState(amount), uniqState(user_id)
FROM lab_clickhouse_2021.events
WHERE order_no IN ('o1','o2','o3','o4') GROUP BY event_date, shop_id;
SELECT sumMerge(gmv) AS gmv, uniqMerge(buyers) AS buyers
FROM lab_clickhouse_2021.gmv_by_shop_day
WHERE event_date = '2021-04-01' AND shop_id = 1;
SELECT count() AS orders, sum(amount) AS gmv, uniq(user_id) AS buyers
FROM lab_clickhouse_2021.events
PREWHERE shop_id = 1
WHERE event_date >= '2021-04-01' AND event_date < '2021-04-02';
DROP DATABASE lab_clickhouse_2021;
```

本地测试环境预期输出为：

```text
新写入的视图：gmv=11000，buyers=2
回填后的视图：gmv=14000，buyers=3
明细交叉校验：orders=4，gmv=14000，buyers=3
```

实验没有连接 ClickHouse 服务，输出不包含未测量的读取量或耗时。关闭字节粒度限制、每两行一个标记仅用于小样本展示，不是生产配置。两个写入批次可能形成不同片段，后台合并也会改变布局，因此不能从八行结果推断真实索引扫描数量。

## 用粒度模型检查剪枝假设

可以把四月六行记录排序后每两行分组，检查店铺过滤理想情况下覆盖多少行。模型假设只有一个片段、固定粒度、没有自适应字节限制，不实现真正的主键区间算法。它只帮助区分分区行数与候选粒度覆盖量，不能作为数据库性能证据。

```python
rows = [
    ("202104", 1, "o1"), ("202104", 1, "o2"),
    ("202104", 2, "o3"), ("202103", 2, "o4"),
    ("202104", 1, "o5"), ("202104", 1, "o6"),
    ("202104", 2, "o7"), ("202103", 2, "o8"),
]
partition = sorted(row for row in rows if row[0] == "202104")
granules = [partition[i:i + 2] for i in range(0, len(partition), 2)]
selected = [group for group in granules if any(row[1] == 1 for row in group)]
covered = sum(map(len, selected))
assert (len(partition), len(selected), covered) == (6, 2, 4)
print("model partition_rows", len(partition), "granules", len(selected), "covered_rows", covered)
```

本地模型实际输出为：

```text
model partition_rows 6 granules 2 covered_rows 4
```

真实片段边界可能让目标店铺与其他店铺共享粒度，候选范围还会包含不匹配行。验证优化时需要固定查询条件，比较读取行数、读取字节和片段状态，结果数量必须一致。高基数聚合与排序还要关注中间状态内存，不能把剪枝成功当成整个查询已经便宜。

## 物化视图的维护与回退

物化视图对插入块执行转换，将聚合状态写入目标表。目标表中的多个状态需要用对应合并函数读取，后台合并不应成为查询正确性的前提。源表历史更新或删除不会自动撤销已写状态，重复回填会重复累计金额，去重买家与金额累计也有不同的重复敏感性。

### 回填边界应按写入批次定义

实验用固定编号区分历史批次，真实系统需要稳定的写入水位、暂停窗口或可靠的增量衔接。仅按业务日期划分，迟到数据可能落入已回填区间，造成重复或遗漏。回填前记录来源与范围，完成后对照明细；发现错误时，按受影响范围重建目标区间，避免无边界地追加修正。

带连接的视图还要区分触发表和维度表。维度更新不会自动重算此前已经输出的聚合，迟到维度也可能让同一业务事件在不同写入批次得到不同结果。需要稳定历史口径时，可以保存事件时的维度快照，或安排明确范围的重建，不能依赖查询时连接来修复所有旧状态。

金额累计需要定义退款、撤销和重复事件的处理。聚合状态只能合并已输入的数据，不会自动理解业务冲正；重复金额会累计，去重买家却可能不变，因此买家数正确不能证明金额正确。验收应同时检查事件唯一性、金额总和与日期归属，出现偏差时保留明细作为重算来源。

重建目标表时应限制历史扫描和写入并发，避免与正常合并争抢磁盘。新表完成后再切换查询，旧表保留到增量追平且口径验收通过；删除旧目标无法撤销已经产生的查询结果，回退还需要确认新写入仍可从明细重新计算。

新增视图会增加写入转换与目标表维护，失败可能影响写入链路，不能只评估查询收益。使用新目标表灰度，保留原查询作为回退路径；切换失败时恢复读取旧表，停止新视图前确认增量不会丢失。排序键改变需要重写数据，摘要索引和视图也应分阶段验收，避免一次改动引入多种资源压力。

## 参考文档

- [ClickHouse 21.3 — MergeTree 与稀疏索引](https://raw.githubusercontent.com/ClickHouse/ClickHouse/v21.3.3.14-lts/docs/en/engines/table-engines/mergetree-family/mergetree.md)
- [ClickHouse 21.3 — CREATE VIEW](https://raw.githubusercontent.com/ClickHouse/ClickHouse/v21.3.3.14-lts/docs/en/sql-reference/statements/create/view.md)
- [ClickHouse 21.3 — AggregatingMergeTree](https://raw.githubusercontent.com/ClickHouse/ClickHouse/v21.3.3.14-lts/docs/en/engines/table-engines/mergetree-family/aggregatingmergetree.md)
- [ClickHouse Primary Keys (Altinity Blog)](https://altinity.com/blog/2017-11-27-clickhouse-primary-keys)
- [ClickHouse Materialized Views Illuminated, Part 1 (Altinity Blog)](https://altinity.com/blog/clickhouse-materialized-views-illuminated-part-1)
