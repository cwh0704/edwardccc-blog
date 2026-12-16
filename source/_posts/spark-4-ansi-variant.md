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

Spark 4.0.0 在 5 月发布后，从 3.5 升级过去的批处理作业第一批报错往往集中在 `CAST_INVALID_INPUT`、`ARITHMETIC_OVERFLOW` 和 `DIVIDE_BY_ZERO`。多数情况下根因是 4.0 把 `spark.sql.ansi.enabled` 的默认值改成了 `true`，以前“转不回去就给 NULL”的宽松语义没有了，升级本身并没有引入兼容性 Bug。这个变化值得认真对待，同一版本引入的 VARIANT 类型也回应了老方案处理半结构化数据时的一些痛点。

<!-- more -->

## ANSI 模式默认开启：先排雷再谈收益

在 Spark 3.x 里，默认是宽松模式：`CAST('abc' AS INT)` 返回 `NULL`，整数加法溢出会静默回绕，除以零也不报错。这种设计写起 SQL 很省心，但脏数据会一路变成 `NULL` 或错值混进明细和指标，等到对账时才发现就已经很难追了。4.0 默认对齐 ANSI SQL 行为，非法转换直接抛 `CAST_INVALID_INPUT`，溢出抛 `ARITHMETIC_OVERFLOW`，除零抛 `DIVIDE_BY_ZERO`，问题在数据进入链路的第一步就暴露出来。

```sql
-- Spark 4.0 默认 ANSI 开启
SELECT CAST('abc' AS INT);          -- 抛出 CAST_INVALID_INPUT
SELECT try_cast('abc' AS INT);      -- NULL，显式选择宽松行为
SELECT 2147483647 + 1;              -- 抛出 ARITHMETIC_OVERFLOW
SELECT try_add(2147483647, 1);      -- NULL
```

对确实要兼容旧行为的地方，`try_cast`、`try_add`、`try_divide` 等一系列 `try_` 函数提供了逐处豁免的手段，比全局关掉 ANSI 更可控。迁移时可以把测试环境的作业先跑一遍收集报错，再按原因分类：如果是上游字段本身脏，应该在入湖时就修正；如果是代码依赖了“转换失败返回 NULL 然后 `WHERE col IS NOT NULL` 过滤”的隐含逻辑，需要改写为显式校验；对于历史遗留暂时改不动的，可以先把单个作业的 `spark.sql.ansi.enabled` 覆盖为 `false`，或者用启动环境变量 `SPARK_ANSI_SQL_MODE=false`，同时挂上清理任务，而不是一关了之。还要注意 ANSI 开启后不只是 CAST 和算术，字符串截断、数组下标越界、除零等边界行为也变了，回归测试不能只看 ETL 主链路，依赖隐式类型转换的视图和 UDF 也要覆盖到。

## VARIANT：不用预先定义 Schema 的半结构化列

Spark 处理 JSON 的老办法主要有两类：`from_json` 配一个固定 `StructType`，或者把原文当 `String` 用 `get_json_object` 临时取字段。前者遇到上游加字段就要改表结构、回刷历史数据；后者每次查询都要重新解析字符串，列裁剪只到列级，嵌套路径更谈不上跳过 I/O。`Map<String, String>` 则会丢掉原始类型和嵌套结构。

4.0 引入的 `VARIANT` 类型把半结构化值编码成二进制格式，内部由 metadata 和 value 两部分组成，既能保留嵌套对象、数组和类型信息，又允许在 SQL 里按路径取值。建表时直接声明 `VARIANT` 列，写入时用 `parse_json` 转换，读取时用 `variant_get` 指定路径和目标类型：

```sql
CREATE TABLE raw_events (
  id      BIGINT,
  payload VARIANT
) USING parquet;

INSERT INTO raw_events
SELECT 1, parse_json('{"user":{"id":42,"tags":["a","b"]},"amount":12.5}');

SELECT id,
       variant_get(payload, '$.user.id', 'INT')           AS user_id,
       variant_get(payload, '$.amount', 'DECIMAL(10,2)')  AS amount
FROM raw_events
WHERE variant_get(payload, '$.user.id', 'INT') = 42;
```

用法上有几个细节需要记清楚：`variant_get` 在路径不存在时返回 NULL，但如果路径存在而 CAST 失败会直接抛异常，想两种失败都返回 NULL 要用 `try_variant_get`；不指定目标类型时返回的仍是 VARIANT。批量展开数组或对象用 `variant_explode`，从已有结构体或 Map 构造变体用 `to_variant_object`，查看结构用 `schema_of_variant`，判断 JSON 里的 null 要区分 `is_variant_null` 和 SQL NULL。

和字符串相比，好处是解析只做一次，查询时按路径取子字段，上游新增字段不用 `ALTER TABLE`。但 VARIANT 在 Spark 4.0 里不是万能钥匙。Hive 表格式和部分老连接器还不支持该列类型，老版本 Spark 读不了带 VARIANT 的 Parquet 文件，跨引擎共享数据要提前验证。4.0 里 Parquet 的 VARIANT 默认还是未分片的整体编码，按子路径做 shredding 和过滤下推的优化还没有默认打开，读子字段时可能仍要扫完整列，过滤条件也未必能裁剪文件，对性能敏感的表要先用执行计划确认扫描量。类型混杂的同一路径会退化成变体内部再嵌套，取数时仍然要用 `variant_get` 强转，复杂查询的可读性不如固定 Schema。我现在的判断是：事件埋点、第三方回调这类字段经常扩展、查询只取少数路径的场景适合 VARIANT；核心事实表还是老老实实用强类型列。

## 升级前还要确认的事

除了 ANSI 和 VARIANT，4.0 对运行环境也有要求：需要 Java 17 或 21，不再支持 Java 8/11；Scala 固定为 2.13，2.12 已移除；Python 最低版本提高到 3.9。还在用旧 JDK 的集群要先规划运行环境升级，UDF 和第三方连接器也要换成针对 4.0 编译的版本，二进制兼容不再保证。Spark Connect 在 4.0 里继续完善，如果客户端和服务端版本不一致，尽量统一到同一大版本；SQL 行为方面，依赖旧默认值的 `spark.sql.legacy.*` 配置要逐个核对是否还有效。

实践上可以分三步走：在影子环境用真实作业跑 4.0，收集所有 ANSI 报错并分类；对确认需要保留宽松行为的地方加 `try_` 函数或作业级配置，同时用 `EXPLAIN` 和输入输出统计检查 VARIANT 列的使用方式；最后小流量切过去，对比输出行数、金额校验和与关键指标。ANSI 报错本身不可怕，真正危险的是为了少改代码把所有开关都关回去，那样升级就只剩版本号的意义了。VARIANT 也不用急着替换所有 JSON 字符串列，先挑一两张字段变化频繁、查询路径固定的表试点，把读写、跨引擎兼容和存储体积都测出来，再决定推广范围。

## 参考文档

- [ANSI Compliance — Spark 4.0.0 Documentation](https://spark.apache.org/docs/4.0.0/sql-ref-ansi-compliance.html)
- [Built-in Functions (Variant Functions) — Spark 4.0.0 Documentation](https://spark.apache.org/docs/4.0.0/sql-ref-functions-builtin.html)
- [Migration Guide: SQL, Datasets and DataFrame — Spark 4.0.0 Documentation](https://spark.apache.org/docs/4.0.0/sql-migration-guide.html)
- [Spark Release 4.0.0 — Apache Spark](https://spark.apache.org/releases/spark-release-4-0-0.html)
- [Introducing Apache Spark 4.0 — Databricks Blog](https://www.databricks.com/blog/introducing-apache-spark-40)
