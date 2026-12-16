---
title: "Spark 4.0 初探：ANSI 模式与 VARIANT 类型"
date: 2025-07-17 23:38:00
description: "Spark 4.0 默认开启 ANSI SQL 模式并引入 VARIANT 半结构化类型，本文通过示例说明两者的行为变化、VARIANT 的用法与限制，以及升级迁移时需要注意的坑点。"
categories:
  - 大数据
tags:
  - Spark
  - Spark 4.0
cover: /img/covers/spark-4-ansi-variant.svg
---

Spark 4.0 在 5 月发布后，我在本地测试集群跑了一遍现有的批处理作业，结果一批原本正常的 ETL 任务直接报错退出，错误码集中在 `CAST_INVALID_INPUT` 和 `ARITHMETIC_OVERFLOW`。起初以为是升级带来的兼容性 Bug，查了半天才确认是 4.0 把 `spark.sql.ansi.enabled` 的默认值改成了 `true`，以前“转不回去就给 NULL”的宽松语义没了。这个变化值得认真对待，新版本同时带来的 VARIANT 类型也解决了老方案里半结构化数据处理的一些痛点。

<!-- more -->

## ANSI 模式默认开启：坏事变好事，但要先排雷

在 Spark 3.x 里，默认是宽松模式：`CAST('abc' AS INT)` 返回 `NULL`，整数溢出会静默回绕或得到 `NULL`，除以零也不报错。这种设计写起 SQL 很省心，但脏数据会一路变成 `NULL` 混进明细和指标，等到对账时才发现就已经很难追了。4.0 默认对齐 ANSI SQL 行为，非法转换直接抛 `CAST_INVALID_INPUT`，溢出抛 `ARITHMETIC_OVERFLOW`，除零抛 `DIVIDE_BY_ZERO`，问题在数据进入链路的第一步就暴露出来。

```sql
-- Spark 4.0 默认 ANSI 开启
SELECT CAST('abc' AS INT);          -- 抛出 CAST_INVALID_INPUT
SELECT try_cast('abc' AS INT);      -- NULL，显式选择宽松行为
SELECT 2147483647 + 1;              -- 抛出 ARITHMETIC_OVERFLOW
SELECT try_add(2147483647, 1);      -- NULL
```

对确实要兼容旧行为的地方，`try_cast`、`try_add`、`try_divide` 等一系列 `try_` 函数提供了逐处豁免的手段，比全局关掉 ANSI 更可控。迁移时我会先把测试环境的作业跑一遍收集报错，再按原因分类：如果是上游字段本身脏，应该在入湖时就修正；如果是代码依赖了“转换失败返回 NULL 然后 `WHERE col IS NOT NULL` 过滤”的隐含逻辑，需要改写为显式校验；对于历史遗留暂时改不动的，先把单个作业的 `spark.sql.ansi.enabled` 覆盖为 `false`，挂上清理任务，而不是一关了之。另外要注意，ANSI 开启后字符串截断、`substring` 越界、数组下标越界等行为的报错阈值也有变化，回归测试不能只看主链路。

## VARIANT：不用预先定义 Schema 的半结构化列

Spark 处理 JSON 的老办法主要有两类：`from_json` 配一个固定 `StructType`，或者把原文当 `String` 用 `get_json_object` 临时取字段。前者遇到上游加字段就要改表结构、回刷历史数据；后者每次查询都要重新解析字符串，而且取 `a.b.c` 只能看到 JSON 文本层面的路径，列裁剪基本无效。`Map<String, String>` 则会丢掉原始类型和嵌套结构。

4.0 引入的 `VARIANT` 类型把半结构化值编码成二进制格式，既能保留嵌套对象、数组和类型信息，又允许在 Parquet 中按子路径做裁剪。建表时直接声明 `VARIANT` 列，写入时用 `parse_json` 转换，读取时用 `variant_get` 指定路径和目标类型：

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

用法上有几个细节：路径不存在或类型不匹配时，`variant_get` 默认可能返回 NULL，也可以用 `try_variant_get` 显式表达；需要批量展开数组时用 `variant_explode`；从已有结构体或 Map 构造变体可以用 `to_variant_object`。和字符串相比，好处是解析只做一次，查询时按路径取子列，上游新增字段不用 `ALTER TABLE`。但 VARIANT 不是万能钥匙：Hive 表格式和部分老连接器还不支持该列类型，老版本 Spark 读不了带 VARIANT 的 Parquet 文件；高频变化的路径如果做不了有效的统计和裁剪，性能未必比拆成宽表好；类型混杂的同一路径会退化成变体内部再嵌套，取数时仍然要用 `variant_get` 强转，写复杂 SQL 的可读性不如固定 Schema。我现在的判断是：事件埋点、第三方回调这类字段经常扩展、查询只取少数路径的场景适合 VARIANT；核心事实表还是老老实实用强类型列。

## 升级前还要确认的事

除了 ANSI 和 VARIANT，4.0 对运行环境也有要求：需要 Java 17 及以上，Scala 固定为 2.13，Python 最低版本也提高了，还在用 Java 8 的集群要先规划 JDK 升级。第三方连接器要换成针对 4.0 编译的版本，二进制兼容不再保证。Spark Connect 在 4.0 里已经比较完整，如果客户端和服务端版本不一致，尽量统一到同一大版本。

实践上我会分三步走：第一步在影子环境用真实作业跑 4.0，收集所有 ANSI 报错并分类；第二步对确认需要保留宽松行为的地方加 `try_` 函数或作业级配置，同时检查依赖旧版默认值的 `spark.sql.legacy.*` 配置是否还有效；第三步小流量切过去，对比输出行数与金额校验和。ANSI 报错本身不可怕，真正危险的是为了少改代码把所有开关都关回去，那样升级就只剩版本号的意义了。
