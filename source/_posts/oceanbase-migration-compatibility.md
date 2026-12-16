---
title: "OceanBase 迁移实践：兼容性与 SQL 改造"
date: 2024-11-14 12:34:00
description: "梳理 Oracle 与 MySQL 迁移到 OceanBase 时的兼容性差异、分区表设计和 SQL 改写方法，结合双写与分桶校验方案总结数据迁移流程和常见落地坑点。"
categories:
  - 数据与存储
tags:
  - OceanBase
  - 迁移
cover: /img/covers/oceanbase-migration-compatibility.svg
---

一个老系统准备从 Oracle 迁到 OceanBase，第一轮评估时团队以为“兼容模式一开、数据导过去就完事”，结果在测试环境跑回归时遇到分页结果不一致、唯一索引建不上、批量更新变慢等一串问题。OceanBase 4.x 的 Oracle 模式和 MySQL 模式确实覆盖了大量语法，但兼容性不等于 100%，迁移真正花时间的是逐条 SQL 的语义核对、分区设计和数据一致性校验。

下面按我们踩坑的顺序整理一套可落地的方法。

<!-- more -->

## 兼容模式与高频差异

OceanBase 通过租户的兼容模式区分 Oracle 和 MySQL，连接层分别兼容对应协议：MySQL 模式可以直接用 MySQL 驱动和语法习惯，Oracle 模式需要适配 Oracle 的 SQL 语义和驱动方式。两种模式共享分布式内核，但细节差异决定了 SQL 要不要改。

Oracle 模式里容易出问题的几类：`''` 仍然等同于 `NULL`，依赖空串语义的应用要检查；`DATE` 包含时分秒；`ROWNUM` 分页在嵌套排序时要保证排序稳定，原 SQL 如果只按创建时间排序且存在相同时间值，分页可能漂移，迁移时应补上唯一键作为次级排序字段；序列的 `CACHE` 在分布式环境下各节点独立预取，重启或切换后会出现跳号，业务不能假设 ID 连续；PL/SQL 存储过程、触发器和一些高级分析函数要对照目标版本的兼容清单逐项回归，不能只靠编译通过。

```sql
-- Oracle 风格分页在大部分场景可以保留，但排序必须补上唯一键保证稳定
SELECT order_id, amount, created_at FROM (
  SELECT a.*, ROWNUM rn FROM (
    SELECT order_id, amount, created_at
    FROM orders
    WHERE status = 'PAID'
    ORDER BY created_at DESC, order_id DESC
  ) a WHERE ROWNUM <= 120
) WHERE rn > 100;

-- 若目标版本支持 OFFSET/FETCH，可写成更直观的形式
SELECT order_id, amount, created_at
FROM orders
WHERE status = 'PAID'
ORDER BY created_at DESC, order_id DESC
OFFSET 100 ROWS FETCH NEXT 20 ROWS ONLY;
```

MySQL 模式常见差异集中在字符集与排序规则、`sql_mode`、隐式类型转换、JSON 字段和自增分配。自增主键在分布式环境下按批次缓存，节点切换或实例重启后 ID 会出现空洞，依赖连续 ID 做分页或对账的代码要改。另外，`GROUP BY` 非聚合列、`ORDER BY` 无 `LIMIT` 时的返回顺序在不同执行计划下可能不同，这些在单机 MySQL 上“碰巧稳定”的写法，到了分布式执行计划下就不再可靠。

## 分区设计与执行计划

OceanBase 的数据按分区打散到多台 OBServer 上，每个副本组通过 Paxos 在不同 Zone 保存多份。分区键的选择直接决定查询会不会走分布式聚合：业务查询条件里如果没有分区键，就无法做分区裁剪，请求会被广播到多个节点再合并结果，延迟和资源消耗都会放大。

设计分区表时我们遵循几个原则：优先选高基数、分布均匀且大多数查询都会带的字段，比如用户 ID 或租户 ID；分区数要匹配节点数量和未来的扩容预期，过少起不到打散效果，过多会增加调度和元数据开销；需要按时间滚动归档的日志类表可以用 RANGE 分区，否则优先 HASH；主键或唯一索引默认是本地索引，必须包含分区键，否则无法保证唯一性。下面两个 DDL 是常见的两种分区方式：

```sql
CREATE TABLE orders (
  order_id   BIGINT        NOT NULL,
  user_id    BIGINT        NOT NULL,
  status     VARCHAR(16)   NOT NULL,
  amount     DECIMAL(12,2) NOT NULL,
  created_at DATETIME      NOT NULL,
  PRIMARY KEY (order_id, user_id)  -- 本地唯一索引需要包含分区键
)
PARTITION BY HASH(user_id) PARTITIONS 16;

CREATE TABLE event_log (
  id         BIGINT   NOT NULL,
  tenant_id  BIGINT   NOT NULL,
  event_time DATETIME NOT NULL,
  payload    JSON,
  PRIMARY KEY (id, event_time)
)
PARTITION BY RANGE COLUMNS(event_time) (
  PARTITION p202409 VALUES LESS THAN ('2024-10-01'),
  PARTITION p202410 VALUES LESS THAN ('2024-11-01'),
  PARTITION pmax    VALUES LESS THAN (MAXVALUE)
);
```

改完 DDL 后要用 `EXPLAIN` 看执行计划，重点确认是否发生分区裁剪、有没有跨节点数据交换，以及索引是否命中。和单机 MySQL 不同，有时候本地执行很快的 SQL，在分布式下因为一次跨分区事务的 2PC 就慢了一个数量级，所以核心链路应尽量把同一业务聚合的数据放在同一分区，避免跨分区 `SELECT ... FOR UPDATE` 和长事务。

## 数据迁移与双写校验

数据迁移通常交给 OMS 这类工具完成全量加增量同步，表结构转换由工具给出建议后人工复核，尤其是函数默认值、索引、分区和约束。同步链路稳定后，上线窗口内可以采取短暂只读加增量追平的方式切流，或者让应用短期双写两边，读取仍以旧库为准，同时跑数据校验。

校验不要只看总行数。我们的做法是按主键区间分桶计算行数和摘要值，源端和目标端分别执行相同 SQL 再比对，不一致的桶再下钻到具体行：

```sql
-- 示例：按主键桶计算行数和摘要，MySQL 模式与源端 MySQL 可执行相同逻辑
SELECT COUNT(*) AS cnt,
       COALESCE(SUM(CRC32(CONCAT_WS('|', order_id, user_id, status, amount))), 0) AS ck
FROM orders
WHERE order_id >= 100000 AND order_id < 200000;
```

增量阶段要特别留意同步位点滞后、DDL 期间产生的数据变更以及没有主键的表，后者最好先补主键再迁。Oracle 模式与 MySQL 模式可用的校验函数不同，跨模式迁移时在两端分别实现等价摘要即可。切换前准备好回切方案：保留源库写权限的关闭步骤和反向同步通道，确认新库稳定运行若干天后再下线旧库。

## 落地坑点与取舍

分布式数据库不是把所有 MySQL 特性原样搬过去就万事大吉。跨分区事务、全局二级索引、大事务都会带来额外开销，批处理要拆小批并控制单事务行数；时钟同步和时区设置会影响时间字段的校验结果；应用连接串要经过 OBProxy 并确认连接池探活语句和驱动版本；三副本部署下仍然需要备份策略，副本只能防节点故障，防不了误删。

最后是迁移价值的判断：如果现有单机或简单分片 MySQL 已经够用，迁移到分布式数据库的复杂度和成本可能不划算；当单表规模、跨分片事务或分析查询确实成了瓶颈，或者有明确的自主可控要求时，先挑读多写少、SQL 相对规范的模块做试点，把兼容性清单、改写规范和校验脚本沉淀下来，再推进核心交易库，比一次性整体切换稳妥得多。
