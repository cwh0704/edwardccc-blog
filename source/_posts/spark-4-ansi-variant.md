---
title: "Spark 4.0 初探：ANSI 模式与 VARIANT 类型"
date: 2025-07-17 23:38:00
description: "Spark 4.0 默认开启 ANSI SQL 模式并引入 VARIANT 类型，结合示例说明行为变化、VARIANT 的用法与限制，以及升级迁移的注意点。"
categories:
  - 大数据
tags:
  - Spark
  - Spark 4.0
cover: /img/covers/spark-4-ansi-variant.svg
---

Spark 4.0.0 在 5 月发布后，从 3.5 升级过去的批处理作业，第一批报错大多集中在 `CAST_INVALID_INPUT`、`ARITHMETIC_OVERFLOW` 和 `DIVIDE_BY_ZERO`。根因在于 4.0 将 `spark.sql.ansi.enabled` 的默认值切成了 `true`，过去“转不回去就给 NULL”的宽松语义不再默认生效。

同一版本引入的 `VARIANT` 类型，则针对半结构化 JSON 长期在“固定 Schema 改表贵”和“字符串反复解析慢”之间摇摆的老问题，给出了新的存储与查询路径。把这两项变化拆透，再配合运行环境与配套特性的核对，升级时的返工面能收敛很多。

<!-- more -->

## ANSI 模式默认开启后的行为变化

在 Spark 3.x 里，默认沿用的是偏向 Hive 的宽松语义：`CAST('abc' AS INT)` 静默返回 `NULL`，整型加法溢出后直接回绕成负数，除以零也不会中断任务。这种行为写 ad-hoc 查询时很省事，代价是脏数据和溢出结果会悄悄混入明细层和汇总指标，等到财务或业务对账时才暴露，回溯上游链路非常耗时。

Spark 4.0 将默认方言对齐到 ANSI SQL 规范，非法输入在计算当下直接抛出带错误类的异常。除 `spark.sql.ansi.enabled` 外，控制写表类型转换的 `spark.sql.storeAssignmentPolicy` 默认值仍为 `ANSI`，两者共同约束读计算和写入落盘两条路径。

### 宽松模式与 ANSI 模式行为对照

升级前除基础的 `CAST` 外，日期解析、数组下标和写表窄化这几类隐蔽场景最容易漏测。两套模式在典型运算上的差异可以对照看清：

| 场景 | 示例表达式 | 非 ANSI 模式行为 | Spark 4.0 ANSI 模式行为 |
| --- | --- | --- | --- |
| 整数溢出 | `SELECT 2147483647 + 1` | 静默回绕为 `-2147483648` | 抛 `SparkArithmeticException` (`ARITHMETIC_OVERFLOW`) |
| 除零运算 | `SELECT 100 / 0` | 返回 `NULL` | 抛 `SparkArithmeticException` (`DIVIDE_BY_ZERO`) |
| 非法强制转换 | `SELECT CAST('abc' AS INT)` | 返回 `NULL` | 抛 `SparkNumberFormatException` (`CAST_INVALID_INPUT`) |
| 非法日期/时间 | `SELECT CAST('2025-02-30' AS DATE)` | 返回 `NULL` | 抛 `SparkDateTimeException` (`CAST_INVALID_INPUT`) |
| 数组下标越界 | `SELECT element_at(array(1, 2), 5)` | 返回 `NULL` | 抛 `SparkArrayIndexOutOfBoundsException` (`INVALID_ARRAY_INDEX_IN_ELEMENT_AT`) |
| 写表类型窄化 | `INSERT INTO t_int VALUES (2147483648L)` | `LEGACY` 下截断或静默转 `NULL` | `ANSI` 下抛 `SparkArithmeticException` (`CAST_OVERFLOW_IN_TABLE_INSERT`) |

`storeAssignmentPolicy=ANSI` 下还有一类容易在编译期就拦截的报错：向 `INT` 列直接插入 `STRING` 字面量或字符串列，会触发 `AnalysisException` (`INCOMPATIBLE_DATA_FOR_TABLE.CANNOT_SAFELY_CAST`)。老作业里如果习惯依赖隐式转换直接 `INSERT OVERWRITE`，在 4.0 上必须显式写出 `CAST` 或 `try_cast`。

### try_ 系列函数的改写方式

对明确允许容错的字段，全局关闭 ANSI 会把整条作业重新退回静默出错的状态，更稳妥的做法是按表达式粒度改用 `try_` 系列函数。这些函数在遇到非法输入、溢出、除零或越界时显式返回 `NULL`，不影响同一条 SQL 里其他列保持严格校验。

```sql
-- Spark 4.0 默认 ANSI 模式下的严格行为与逐处豁免改写
-- 1. 合法与非法类型转换
SELECT CAST('abc' AS INT);                         -- 报错: CAST_INVALID_INPUT
SELECT try_cast('abc' AS INT);                     -- 返回 NULL

-- 2. 算术溢出与除零保护
SELECT 2147483647 + 1;                             -- 报错: ARITHMETIC_OVERFLOW
SELECT try_add(2147483647, 1);                     -- 返回 NULL
SELECT try_divide(total_amount, order_cnt);        -- order_cnt = 0 时返回 NULL

-- 3. 时间解析与数组取值
SELECT try_to_timestamp('2025-02-30 12:00:00', 'yyyy-MM-dd HH:mm:ss'); -- 返回 NULL
SELECT try_element_at(tags, 5);                    -- 数组长度不足 5 时返回 NULL

-- 4. 写表前显式截断保护，避免窄化溢出
INSERT INTO target_orders (order_id, user_id)
SELECT try_cast(raw_order_id AS INT), user_id
FROM staging_orders
WHERE try_cast(raw_order_id AS INT) IS NOT NULL;
```

过去不少存量 ETL 隐含依赖了“转换失败返回 `NULL`，再用 `WHERE col IS NOT NULL` 筛掉脏行”的写法。升级时不要靠肉眼扫 SQL，把这类逻辑改成 `try_cast` 后再显式记录被丢弃的行数，既能保住作业稳定性，也能顺手把上游脏数据比例监控起来。

### 真实报错日志与影子对账迁移流程

在本地 Spark 4.0.0 环境下用包含脏日期和溢出整数的样例数据执行写表作业，Driver 端会打印清晰的错误类与改写提示（示例日志）：

```text
25/07/16 14:22:08 ERROR Executor: Exception in task 3.0 in stage 12.0 (TID 41)
org.apache.spark.SparkArithmeticException: [CAST_OVERFLOW_IN_TABLE_INSERT]
Fail to insert a value of "BIGINT" type into the "INT" type column `order_seq` due to an overflow.
Use `try_cast` on the input value to tolerate overflow and return NULL instead.
SQLSTATE: 22003
== SQL(line 4, position 12) ==
INSERT INTO dw_order_daily SELECT raw_seq, dt FROM ods_order_raw
                                  ^^^^^^^

25/07/16 14:25:19 ERROR Executor: Exception in task 1.0 in stage 14.0 (TID 58)
org.apache.spark.SparkDateTimeException: [CANNOT_PARSE_TIMESTAMP]
Text '2025/02/30 08:15:00' could not be parsed at index 0.
Use `try_to_timestamp` to tolerate malformed input and return NULL instead.
SQLSTATE: 22007
```

成百上千条批处理作业同时切 4.0 时，直接上生产风险太大，建议按影子对账的节奏分批推进。先在测试环境或预发队列里复制一份最近 7 天的生产分区，显式开启 `spark.sql.ansi.enabled=true` 和 `spark.sql.storeAssignmentPolicy=ANSI` 跑通整条 DAG，把所有报错按错误类、表名和责任模块聚合归档。

归类后分三种策略处置：上游字段本身格式脏的，推动入湖清洗层修复；业务逻辑本身依赖宽松过滤的，改写为 `try_` 函数并补单测；短期排期改不动的老脚本，先在单作业提交参数里临时设 `--conf spark.sql.ansi.enabled=false`（或启动环境变量 `SPARK_ANSI_SQL_MODE=false`），同时登记清理单限期收回。视图定义和注册在 Catalog 里的 SQL UDF 也要纳入回归，它们常常藏着隐式类型提升。

影子作业跑通后，再做一次双跑对账，把 3.5 与 4.0 产出的表按分区比对行数、空值率、金额合计和关键维度分布。只有对账差异都能对应到已确认的脏行剔除或溢出修正时，才切换生产调度，避免为了图省事在集群默认配置里全局关掉 ANSI。

## VARIANT 类型深度剖析

半结构化数据在数据湖里一直很尴尬。埋点日志、第三方 Webhook 回调、风控特征报文经常今天多两个嵌套字段、明天某个键从整数变成字符串。此前在 Spark 里常见的三种存法各有硬伤，4.0 推出的 `VARIANT` 类型把“无固定 Schema 的灵活度”与“二进制随机访问的解析效率”折中到了一起。

### 二进制编码与主流半结构化方案对比

`VARIANT` 采用自描述的二进制编码来替代原始 JSON 文本存储，内部拆成 `metadata` 和 `value` 两部分。`metadata` 是一张键名字典表，把对象里出现过的字段名去重排序并编号；`value` 用紧凑的类型标签和偏移量表存储实际值，读取某个嵌套路径时可以按字典 ID 二分查找偏移量并直接跳过无关子树，不必从头到尾做词法扫描。

把它与另外三种常见半结构化存储方案放在同一张表里比较，适用边界会直观很多：

| 方案 | 写入解析次数 | 上游新增字段成本 | 原始类型与嵌套保真 | 查询裁剪与跳过能力 | 跨引擎通用度 |
| --- | --- | --- | --- | --- | --- |
| `STRING`（原始 JSON） | 每次查询反复解析 | 零改表成本 | 靠解析器临时推断 | 无子路径裁剪，扫整列字符串 | 最高 |
| `MAP<STRING, STRING>` | 写入解析一次 | 零改表成本 | 丢失数值类型与深层嵌套 | 只能整列读取，无路径下推 | 高 |
| 强类型 `STRUCT` | 写入解析一次 | 需 `ALTER TABLE` 并处理演进 | 完整保留 | Parquet 原生列裁剪与统计过滤 | 高 |
| `VARIANT`（Spark 4.0） | 写入解析一次 | 零改表成本 | 保留标量类型、对象与数组 | 依赖 Parquet Shredding（默认未开启） | 早期，受限于引擎支持 |

`VARIANT` 省掉的是查询期重复做 JSON 词法解析的 CPU 开销，同时免去了频繁修改表结构的负担。但它的存储表达比强类型列多出字典与类型标签，同等数据量下体积通常略大于规整后的 `STRUCT`，显著小于未压缩的原始 JSON 字符串。

### Spark SQL 与 PySpark 实操

写入侧通常先从原始字符串列用 `parse_json`（或容错版本 `try_parse_json`）转成 `VARIANT` 落盘，查询侧再用 `variant_get`、`try_variant_get` 提取目标路径，并用 `schema_of_variant_agg` 定期巡检实际落进表里的字段漂移情况。

```sql
CREATE TABLE raw_webhook_events (
  event_id   BIGINT,
  event_date DATE,
  payload    VARIANT
) USING parquet
PARTITIONED BY (event_date);

-- 写入时解析一次；对可能损坏的报文用 try_parse_json 避免整批失败
INSERT INTO raw_webhook_events
SELECT
  event_id,
  event_date,
  try_parse_json(raw_json)
FROM staging_webhook_text;

-- 按 JSONPath 读取标量，区分严格取值与容错取值
SELECT
  event_id,
  variant_get(payload, '$.user.id', 'BIGINT')             AS user_id,
  try_variant_get(payload, '$.order.amount', 'DECIMAL(12,2)') AS amount,
  is_variant_null(variant_get(payload, '$.coupon'))       AS has_json_null
FROM raw_webhook_events
WHERE event_date = DATE '2025-07-15'
  AND variant_get(payload, '$.event_type', 'STRING') = 'pay_success';

-- 聚合扫描整批报文，合并推断出实际出现过的结构，便于排查字段漂移
SELECT schema_of_variant_agg(payload) AS inferred_schema
FROM raw_webhook_events
WHERE event_date = DATE '2025-07-15';
```

PySpark 里标量提取函数在 `pyspark.sql.functions` 下，而数组或对象展开在 Spark 4.0 中以表值函数 `spark.tvf.variant_explode` 提供（对应 SQL 的 `LATERAL variant_explode(...)`），可配合 `lateralJoin` 链式拼装：

```python
from pyspark.sql import functions as F

df = spark.table("raw_webhook_events").filter(F.col("event_date") == "2025-07-15")

parsed = df.select(
    "event_id",
    F.variant_get("payload", "$.user.id", "BIGINT").alias("user_id"),
    F.try_variant_get("payload", "$.order.amount", "DECIMAL(12,2)").alias("amount"),
    F.variant_get("payload", "$.items", "VARIANT").alias("items_v"),
)

# 通过 lateralJoin 调用表值函数展开 VARIANT 数组，输出 pos / key / value 三列
exploded = parsed.lateralJoin(
    spark.tvf.variant_explode(F.col("items_v").outer())
).select(
    "event_id",
    "user_id",
    F.variant_get("value", "$.sku", "STRING").alias("sku"),
    F.try_variant_get("value", "$.qty", "INT").alias("qty"),
)
```

实际写查询时有两个容易踩的细节。`variant_get` 在路径不存在时返回 SQL `NULL`，但如果路径存在且目标类型转换失败会直接抛异常；上游字段类型偶尔飘移成字符串时，应改用 `try_variant_get`。JSON 里的 `{"coupon": null}` 与字段缺失不同，前者在 `VARIANT` 中是非 SQL `NULL` 的“变体空值”，判断时要用 `is_variant_null`，直接写 `IS NULL` 会漏判。

### Parquet Shredding 机制与执行计划差异

如果把整个 `VARIANT` 只存成一列 `(metadata, value)` 二进制结构体，查询只取 `$.event_type` 时 Parquet 仍然要把整条报文的全部字节读进内存，列裁剪和 RowGroup 级 Min/Max 统计过滤都派不上用场。Parquet 社区围绕 `VARIANT` 设计的 **Shredding（热点路径拆列）** 正是为了解决这个瓶颈：写入时将高频稳定路径拆成强类型的 `typed_value` 物理子列，其余长尾字段或类型冲突值则保留在 `value` 残余二进制列中。

```text
未分片 (Unshredded Parquet 布局，Spark 4.0.0 默认)
  payload: struct<
    metadata : binary,         <-- 全量键名字典
    value    : binary          <-- 整条 JSON 的二进制载荷（读单个字段也需全量 IO）
  >

分片后 (Shredded Parquet 布局)
  payload: struct<
    metadata : binary,
    value    : binary,         <-- 仅存长尾未拆列字段或类型冲突值
    typed_value : struct<
      event_type : struct<value: binary, typed_value: string>,   <-- 支持字典编码 + 过滤下推
      user       : struct<typed_value: struct<
                     id: struct<value: binary, typed_value: int64>
                   >>
    >
  >
```

在本地 Spark 4.0.0 环境对默认建表写入的 `raw_webhook_events` 运行 `EXPLAIN FORMATTED`，可以看到默认仍走未分片读取，过滤条件并未下推到 Parquet Scan 层（本地示例执行计划摘录）：

```text
== Physical Plan ==
* Project [event_id#12L, variant_get(payload#13, $.user.id, BigIntType, true) AS user_id#18L]
+- * Filter (variant_get(payload#13, $.event_type, StringType, true) = pay_success)
   +- * ColumnarToRow
      +- FileScan parquet spark_catalog.default.raw_webhook_events[event_id#12L,payload#13,event_date#14]
         PartitionFilters: [isnotnull(event_date#14), (event_date#14 = 2025-07-15)]
         PushedFilters: []
         ReadSchema: struct<event_id:bigint,payload:struct<metadata:binary,value:binary>>
```

对比强类型 `STRUCT` 列或未来完整启用 Shredding 后的执行计划，关键差别就在 `PushedFilters` 和 `ReadSchema`：强类型列会把 `EqualTo(event_type, pay_success)` 推入 `PushedFilters`，并在 `ReadSchema` 里只投影被用到的子字段；而未分片的 `VARIANT` 只能依靠分区字段 `PartitionFilters` 缩小扫描范围，`payload` 整列依然全量读出。因此在大表上直接拿 `VARIANT` 里的路径做高频点查，必须靠外层分区列或抽冗余普通列来兜底 I/O。

### 当前使用边界与选型判断

除了默认未开启 Shredding 外，Spark 4.0.0 里 `VARIANT` 还有几条硬限制必须提前规避。它不能直接参与等值比较、排序或分组，写 `GROUP BY payload`、`ORDER BY payload`、`JOIN ... ON a.payload = b.payload` 都会在分析期报错，必须先通过 `variant_get` 提取出明确标量类型再做关联和聚合。

跨引擎兼容性同样要谨慎评估。带 `VARIANT` 列的 Parquet 文件无法被 Spark 3.x 读取，Hive 原生表格式以及不少旧版下游连接器也不识别该类型。如果这张表要同时给 Trino、ClickHouse 或老版本 Spark 作业消费，直接把生产主表切成 `VARIANT` 会卡住下游。

综合收益和边界来看，事件埋点原始层、第三方异构回调、探索性宽表这类字段频繁新增且查询只取少数路径的场景，用 `VARIANT` 能省下大量解析 CPU 与改表摩擦；而订单、账务、核心交易明细这类 Schema 稳定、高频聚合关联的事实表，坚持强类型列依然更稳、更快。

## Spark 4.0 配套变化速览

除 ANSI 与 `VARIANT` 两项 SQL 层改动外，4.0 在客户端架构、SQL 表达力和扩展接口上也有一批同步变化，选型与迁移时有必要看清它们的工程边界。

### Spark Connect 客户端解耦

Spark Connect 在 4.0 成为推荐的客户端接入形态，彻底将应用进程与 Driver JVM 拆开：客户端只负责把 DataFrame 操作序列编码成未解析的逻辑计划，通过 gRPC 发给远端 Spark Connect Server 执行。这样做的好处是业务服务或 Notebook 环境里不再需要打包庞大的 Spark 依赖，Python、Scala、Go 等轻量客户端可以独立升级，也不必与集群侧保持完全相同的本地库版本。

边界也同样明确：依赖直接操作底层 `RDD`、`SparkContext` 或在客户端进程里深度定制执行计划的代码，在 Spark Connect 下不受支持；Python UDF 依然需要确保客户端与服务端 Python 主次版本一致，第三方依赖打包与分发策略仍要提前统一。

### SQL Scripting 与 Python Data Source API

4.0 引入了符合 SQL/PSM 风格的 SQL Scripting，支持 `BEGIN ... END` 语句块、`DECLARE` 局部变量、`IF/ELSE` 分支和 `WHILE` 循环。以前需要在 Python 或 Shell 外壳里拼装多条 SQL 的轻量数据校验、条件补数脚本，现在可以直接写在纯 SQL 文件里执行，减少了胶水代码。但这套能力适合做轻量编排，不要把复杂的异常重试、跨系统回调塞进 SQL 过程块里，调试和单元测试成本会迅速抬升。

Python Data Source API 则允许开发者只写 Python 类（继承 `DataSource`、`DataSourceReader`/`DataSourceWriter`）就能注册自定义的批处理或流式数据源，不必再去啃 Scala/Java 的 DataSource V2 接口。它很适合快速对接内部 HTTP 接口、小众配置库或中等吞吐的外部服务；对于每秒数百万行的高吞吐底层存储连接器，由于涉及 JVM 与 Python Worker 之间的 Arrow 跨进程数据拷贝，原生 JVM 连接器在吞吐和内存开销上仍然占优。

## 运行环境升级与上线核对

4.0 对基础运行时的要求有硬性抬升：JDK 最低要求 Java 17（支持 Java 17 与 21），彻底移除 Java 8 和 11；Scala 固定为 2.13，不再提供 2.12 构建；Python 最低版本提高到 3.9。停留在 JDK 8 或 11 的老集群，升级顺序必须是先推进容器镜像和节点的 JDK 17 改造，再做 Spark 引擎切换。

所有自定义 Java/Scala UDF、审计插件和第三方数据源连接器（如 Delta、Iceberg、Hudi、Kafka、JDBC 扩展包）都需要换成针对 Spark 4.0 和 Scala 2.13 重新编译的发行版，旧 JAR 包不保证二进制兼容。原有集群里散落的 `spark.sql.legacy.*` 配置也要拉清单逐项复核，确认哪些已经废弃或语义改变。上线节奏上，挑一两条非核心但覆盖 JSON 解析和密集类型转换的离线链路做灰度试点，把 ANSI 报错清零、对照 `EXPLAIN` 和任务耗时确认无明显退化，再分批推向核心任务。

## 参考文档

- [ANSI Compliance — Spark 4.0.0 Documentation](https://spark.apache.org/docs/4.0.0/sql-ref-ansi-compliance.html)
- [Built-in Functions (Variant Functions) — Spark 4.0.0 Documentation](https://spark.apache.org/docs/4.0.0/sql-ref-functions-builtin.html)
- [Migration Guide: SQL, Datasets and DataFrame — Spark 4.0.0 Documentation](https://spark.apache.org/docs/4.0.0/sql-migration-guide.html)
- [Spark Release 4.0.0 — Apache Spark](https://spark.apache.org/releases/spark-release-4-0-0.html)
- [Introducing Apache Spark 4.0 — Databricks Blog](https://www.databricks.com/blog/introducing-apache-spark-40)
