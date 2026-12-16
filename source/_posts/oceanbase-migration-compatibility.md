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

把一个跑在 Oracle 上的老系统迁到 OceanBase，常见的第一反应是“Oracle 模式和数据导入工具都现成，兼容问题应该不大”。真正在测试环境跑完一轮回归后才会发现，分页结果不一致、唯一索引建不上、批量更新变慢这些问题会集中出现。OceanBase 4.x 的 Oracle 模式和 MySQL 模式覆盖了大部分语法和数据类型，但兼容不等于逐字节一致，迁移的大部分时间花在逐条 SQL 的语义核对、分区设计和数据校验上。

下面按常见踩坑顺序整理一套可落地的方法。

<!-- more -->

## 兼容模式与高频差异

OceanBase 通过租户的兼容模式区分 Oracle 和 MySQL，租户创建后就固定为其中一种，不能原地切换。MySQL 模式可以直接用 MySQL 驱动和语法习惯，Oracle 模式需要适配 Oracle 的 SQL 语义、驱动和 NLS 参数。两种模式共享分布式内核，但细节差异决定了 SQL 要不要改。

Oracle 模式里容易出问题的几类：

- 空串语义：`''` 在插入时会被转换成 `NULL`，与 `' '` 不同。依赖“空串和 NULL 是两回事”的应用要检查；查询条件 `col = ''` 实际是在和 NULL 比较，结果为空集，应改用 `IS NULL` 或统一清洗数据。
- 日期与隐式转换：`DATE` 包含时分秒，`NLS_DATE_FORMAT` 默认是 `DD-MON-RR`，字符串隐式转日期容易受会话参数影响。关键 SQL 尽量显式写 `TO_DATE`/`TO_TIMESTAMP`，应用连接后统一设置 NLS 参数。
- 分页与排序：`ROWNUM` 分页在嵌套排序时要保证排序稳定，如果只按创建时间排序且存在相同时间值，并行执行下分页可能重复或漏行，应补上唯一键作为次级排序字段。4.x 的 Oracle 模式已经支持 Oracle 12c 风格的 `OFFSET ... FETCH NEXT`，语义更清晰，新改写的 SQL 可以优先使用。
- 序列：`NOORDER` 是默认值，配合默认 `CACHE 20`，各节点本地预取序列值，重启或切换后会出现跳号，也不保证全局单调递增。业务不能假设 ID 连续；需要严格顺序时建序列要指定 `ORDER`，但会带来额外协调开销，高并发下更常用雪花 ID 或 UUID。
- PL/SQL 与高级特性：存储过程、触发器、包和高级分析函数要对照目标版本的兼容清单逐项回归，编译通过不代表行为一致；系统视图和动态性能视图也按 `V$OB_*`/`GV$OB_*` 体系重新适配。

```sql
-- Oracle 模式 4.x 支持 OFFSET/FETCH，排序补唯一键保证并行执行下稳定
SELECT order_id, amount, created_at
FROM orders
WHERE status = 'PAID'
ORDER BY created_at DESC, order_id DESC
OFFSET 100 ROWS FETCH NEXT 20 ROWS ONLY;

-- 存量 ROWNUM 写法同样要补唯一键；两层子查询顺序不能反
SELECT order_id, amount, created_at FROM (
  SELECT a.*, ROWNUM rn FROM (
    SELECT order_id, amount, created_at
    FROM orders
    WHERE status = 'PAID'
    ORDER BY created_at DESC, order_id DESC
  ) a WHERE ROWNUM <= 120
) WHERE rn > 100;
```

MySQL 模式的差异集中在字符集与排序规则、`sql_mode`、隐式类型转换、JSON 和自增分配。自增主键在分布式环境下按批次缓存，节点切换或重启后 ID 会出现空洞，依赖连续 ID 做分页或对账的代码要改。JSON 类型在 4.2 之后已经可用，但它不能作为主键、外键、唯一键或分区键，MySQL 模式下也没有默认值，设计表时要提前避开这些限制。另外，`GROUP BY` 非聚合列、`ORDER BY` 无 `LIMIT` 时的返回顺序在不同执行计划下可能不同，这些在单机 MySQL 上“碰巧稳定”的写法，到了分布式执行计划下就不再可靠。

## 分区设计与执行计划

OceanBase 的数据按分区打散到多台 OBServer 上，每个副本组通过 Paxos 在不同 Zone 保存多份（常见是三 Zone 各一份）。分区键的选择直接决定查询会不会走分布式聚合：查询条件里如果没有分区键，就无法做分区裁剪，请求会被广播到多个节点再合并结果，延迟和资源消耗都会放大。

设计分区表时通常遵循几个原则：优先选高基数、分布均匀且大多数查询都会带的字段，比如用户 ID 或租户 ID；分区数要匹配节点数量和未来的扩容预期，过少起不到打散效果，过多会增加调度和元数据开销；需要按时间滚动归档的日志类表可以用 RANGE 分区，其余优先 HASH。OceanBase 的表是索引组织表，分区表的本地唯一索引必须包含分区键，主键通常也直接带上分区键；如果业务确实需要不包含分区键的唯一约束，只能建全局索引，而全局索引的写入和维护成本明显更高。

```sql
CREATE TABLE orders (
  order_id   BIGINT        NOT NULL,
  user_id    BIGINT        NOT NULL,
  status     VARCHAR(16)   NOT NULL,
  amount     DECIMAL(12,2) NOT NULL,
  created_at DATETIME      NOT NULL,
  PRIMARY KEY (order_id, user_id)  -- 本地主键/唯一索引包含分区键 user_id
)
PARTITION BY HASH(user_id) PARTITIONS 16;

CREATE TABLE event_log (
  id         BIGINT   NOT NULL,
  tenant_id  BIGINT   NOT NULL,
  event_time DATETIME NOT NULL,
  payload    JSON,     -- JSON 列不能做主键、唯一键或分区键
  PRIMARY KEY (id, event_time)
)
PARTITION BY RANGE COLUMNS(event_time) (
  PARTITION p202409 VALUES LESS THAN ('2024-10-01'),
  PARTITION p202410 VALUES LESS THAN ('2024-11-01'),
  PARTITION pmax    VALUES LESS THAN (MAXVALUE)
);
```

改完 DDL 后要用 `EXPLAIN` 看执行计划，重点确认是否发生分区裁剪、有没有跨节点交换（`PX` 算子）、索引是否命中。真实耗时还要结合 `GV$OB_SQL_AUDIT` 一起看，关注排队时间、执行时间和扫描行数，慢 SQL 用 `trace_id` 串起整条链路。和单机 MySQL 不同，一条本地执行很快的 SQL，在分布式下可能因为跨分区事务的 2PC 慢一个数量级，所以核心链路应尽量把同一业务聚合的数据放在同一分区，避免跨分区 `SELECT ... FOR UPDATE` 和长事务；批处理要拆小批次并控制单事务行数，必要时用 `PARALLEL` hint 提升扫描并行度，但别在 OLTP 短事务上滥用。

## 数据迁移与双写校验

数据迁移通常交给 OMS 这类工具完成结构迁移、全量加增量同步，表结构转换建议由工具给出后人工复核，尤其是默认值、索引、分区、约束和数据类型映射（比如 `NUMBER` 到 `DECIMAL`、`VARCHAR2` 长度语义）。增量链路依赖日志解析组件，表没有主键、存在不支持的列类型或大事务时都可能导致同步异常，迁移前要先盘点和整改。同步链路稳定后，上线窗口内可以采取短暂只读加增量追平的方式切流，或者让应用短期双写两边，读取仍以旧库为准，同时跑数据校验。

校验不要只看总行数。按主键区间分桶计算行数和摘要值，源端和目标端分别执行相同 SQL 再比对，不一致的桶再下钻到具体行，既能控制单次查询压力，也方便重跑。OMS 通常自带校验能力，但自建按桶校验更容易和业务口径对齐，也方便在增量追平阶段不断复跑：

```sql
-- 示例：按主键区间分桶计算行数和摘要，源端 MySQL 与目标 MySQL 模式均可执行
SELECT COUNT(*) AS cnt,
       COALESCE(SUM(CRC32(CONCAT_WS('|', order_id, user_id, status, amount))), 0) AS ck
FROM orders
WHERE order_id >= 100000 AND order_id < 200000;
```

增量阶段要特别留意同步位点滞后、DDL 期间产生的数据变更以及没有主键的表，后者最好先补主键再迁。Oracle 模式与 MySQL 模式可用的哈希和聚合函数不同，跨模式迁移时在两端分别实现等价摘要，比如 MySQL 模式用 `CRC32`，Oracle 模式选择对应版本支持的哈希函数。切换前准备好回切方案：保留源库写权限的关闭步骤和反向同步通道，确认新库稳定运行若干天后再下线旧库。

## 落地坑点与取舍

分布式数据库不是把所有 MySQL 特性原样搬过去就万事大吉。跨分区事务、全局二级索引、大事务都会带来额外开销；时钟同步和时区设置会影响时间字段校验结果，集群节点必须做好 NTP 同步；应用连接串要经过 OBProxy 并确认连接池探活语句和驱动版本，Oracle 模式的驱动参数和 MySQL 驱动不能混用。租户的资源单元（CPU、内存）和日志盘、数据盘容量要在上线前按峰值估算，后台合并（major compaction）期间的 IO 和内存水位也要纳入观察，三副本部署仍然需要独立的备份策略和日志归档，副本只能防节点故障，防不了误删。

迁移价值的判断同样重要：如果现有单机或简单分片 MySQL 已经够用，迁到分布式数据库的复杂度和成本可能不划算；当单表规模、跨分片事务或分析查询确实成了瓶颈，或者有明确的自主可控要求时，先挑读多写少、SQL 相对规范的模块做试点，把兼容性清单、改写规范和校验脚本沉淀下来，再推进核心交易库，比一次性整体切换稳妥得多。

## 参考文档

- [OceanBase Database V4.4 Documentation — Compatibility Modes](https://docs.oceanbase.com/oceanbase-database/V4.4.2-compatibility-mode)
- [OceanBase Migration Service — Data Migration Overview](https://docs.oceanbase.com/oms/data-migration-overview)
- [OMS Documentation — Migrate Data from MySQL to OceanBase MySQL Mode](https://docs.oceanbase.com/oms/migrate-data-from-mysql-to-obmysql)
- [OMS Documentation — Migrate Data from Oracle to OceanBase Oracle Mode](https://docs.oceanbase.com/oms/migrate-data-from-oracle-to-oboracle)
- [OceanBase 社区博客 — 分区实践](https://open.oceanbase.com/blog/9872285200)
