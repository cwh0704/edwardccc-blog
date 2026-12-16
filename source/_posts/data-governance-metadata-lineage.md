---
title: "数据治理入门：元数据、血缘与质量"
date: 2024-12-18 23:24:00
description: "从元数据采集、表与字段级血缘、数据质量规则到告警闭环，比较 DataHub、OpenMetadata 与 Atlas 的取舍，并总结血缘失真和告警疲劳等落地坑点。"
categories:
  - 大数据
tags:
  - 数据治理
  - 元数据
cover: /img/covers/data-governance-metadata-lineage.svg
---

数仓里的表超过一定数量后，问题会集中冒出来：一张表没人知道谁在用，想改字段却说不清影响哪些报表；指标突然掉了，先查上游，但链路全靠口口相传；业务方问某个数字怎么算，翻半天 SQL 也找不到负责人。很多团队这时会采购或搭建一个治理平台，结果上线几个月只留下一份没人维护的表目录。治理工具只是载体，真正要做的是把元数据、血缘和质量规则接进日常的开发与值班流程。

<!-- more -->

## 元数据不是只有表结构

实践里通常把元数据分成三层。技术元数据是表、字段、分区、存储格式、依赖作业，通常能从 Hive Metastore、MySQL 的 information_schema、Kafka 或调度系统自动采到。运行元数据是每次作业的输入输出、行数、耗时、失败状态，更新频繁，往往来自调度器和执行引擎的事件。业务元数据是负责人、业务含义、所在域、分级和 SLA，最难自动化，也最容易被忽略。

采集方式要分清拉和推。拉取型是指标采集器定时扫描数据源，适合补齐存量资产和做 profiling，但高频作业的实时血缘靠定时扫描跟不上。推送型是作业运行时上报事件，例如按 OpenLineage 规范配合 Spark、Flink、Airflow 的集成，把每次 run 的输入输出和字段血缘推给后端。前者保证目录完整，后者保证血缘新鲜，成熟的做法是两者结合：定时拉元数据和业务标注，运行时推作业事件。

工具上，2024 年讨论较多的是 DataHub、OpenMetadata 和 Atlas。DataHub 的 connector 生态最全，元数据事件流走 Kafka，搜索依赖 Elasticsearch/OpenSearch，再加上关系数据库，适合多数据源、愿意维护一组中间件的中大型团队。OpenMetadata 把元数据、血缘、数据质量和 Profiler 做在一个体系里，部署和上手相对轻，小团队更容易在一两周内跑出闭环，但同样需要数据库和搜索引擎。Atlas 深度绑定 Hadoop 生态，靠 JanusGraph 和 Solr/Elasticsearch 存储与索引，适合已经有 Hive 血缘 hook 体系的团队，脱离 Hadoop 后优势不明显，组件运维也偏重。选型时别只比功能列表，先看团队能长期养得起哪套组件，以及身份体系和已有资产目录怎么衔接。

## 血缘：表级容易，字段级很贵

表级血缘可以从三种渠道拿到：SQL 静态解析、执行计划和运行时上报。静态解析快且便宜，适合在提交前做影响分析，但遇到动态 SQL、临时表、存储过程会断链；执行计划来自 Spark 或 Flink 的真实解析结果，覆盖视图和 CTE 更准确；运行时上报的 OpenLineage 事件把作业和实际读写的表关联起来。三者可以互相校验，单靠任何一种都很难做到全量准确。

字段级血缘的难度要高一个量级。解析器要处理别名、嵌套字段、表达式、窗口函数、UNION 和 JOIN，还要从元数据里展开 `SELECT *`，否则表结构一变血缘就错。用 sqlglot 这类解析库试过一段带 CTE 和子查询的 SQL，普通投影没问题，但遇到拼接在字符串里的动态 SQL、UDF 以及跨引擎的方言差异，就得退回执行计划甚至人工标注。合理顺序是先做全量表级血缘，再给核心表做字段级，不要一上来追求全仓精确到列。

Spark 作业接入 OpenLineage 只需要一个 listener 加几项配置，作业启动后会向 Marquez 这类接收端上报读写关系。新版 Spark 集成的字段级血缘默认开启，事件里会带列级 facet，表达式描述可以按需打开，代价是事件体积变大：

```bash
# 需先把与 Spark 版本匹配的 openlineage-spark jar 放入 classpath 或通过 --packages 引入
spark-submit \
  --conf spark.extraListeners=io.openlineage.spark.agent.OpenLineageSparkListener \
  --conf spark.openlineage.transport.type=http \
  --conf spark.openlineage.transport.url=http://marquez.example.com:5000 \
  --conf spark.openlineage.namespace=warehouse_prod \
  --conf spark.openlineage.appName=orders_dwd \
  app.py
```

HTTP transport 默认会在 base URL 后拼接 `/api/v1/lineage`，换其他接收端时注意对方的路由和鉴权配置是否匹配。如果是靠定时拉取补全目录，可以用类似下面的 DataHub ingestion recipe 把 MySQL 里的表、字段和简单统计信息采进去。注意 profiling 会扫表，生产库要限流并在从库执行。

```yaml
source:
  type: mysql
  config:
    username: meta_reader
    password: ${MYSQL_META_PASSWORD}
    host_port: mysql.example.com:3306
    database: orders
    table_pattern:
      allow:
        - ^dwd_.*
        - ^dws_.*
    profiling:
      enabled: true

sink:
  type: datahub-rest
  config:
    server: http://datahub-gms:8080
```

## 数据质量：把规则放在数据流经的地方

质量规则最好落在两条链路上：一是在 ODS 入仓和 DWD 加工之间做阻塞式校验，坏数据不进核心层；二是在结果表和指标产出后做监控，发现 SLA 违约时告警。规则要覆盖完整性、唯一性、有效性、及时性和跨表一致性，别只写“字段不为空”。

```sql
SELECT
  COUNT(*) AS total_rows,
  SUM(CASE WHEN order_id IS NULL THEN 1 ELSE 0 END) AS null_pk,
  COUNT(DISTINCT order_id) AS distinct_pk,
  SUM(CASE WHEN amount < 0 THEN 1 ELSE 0 END) AS negative_amount,
  MAX(updated_at) AS max_updated_at
FROM dwd_order_detail
WHERE dt = '${bizdate}';
```

拿到结果后，规则判定要区分阻断和告警。主键重复、分区行数为零这类明显错误可以直接让任务失败并写入隔离分区；行数波动超过一定比例、空值率轻微上升这类更适合告警。阈值从静态开始，先盯住核心表，等数据稳定后再考虑按星期几和历史基线做动态阈值。行数异常检测听起来高级，但没有稳定历史就上线，只会制造噪音。

规则本身也要有元数据：负责人、影响范围、处置手册、是否阻断。告警发出后应该自动落到具体的表负责人，而不是往全组群里喊一声。判断质量体系有没有活起来，通常看两个指标：告警的确认处理率，以及误报占比。如果一条规则长期没人看，要么阈值不合理，要么这张表根本不重要，应该删掉或降级。阻断规则还要预留隔离或旁路机制，避免上游一次迟到把核心链路整条卡死。

## 实践中的坑与落地顺序

治理最容易失败的地方是“先建平台，后接流程”。比较有效的推进顺序是：先选十几张最核心的表，补上负责人和上下游，把血缘跑通；接着把每个核心任务的输入输出接到事件上报，校验血缘准确度；再给其中最重要的几张表配置阻断规则和 SLA 告警；之后扩展到更多域。指标上可以看核心资产覆盖率、关键字段血缘完整率、质量规则阻断的有效性和平均发现时间。

还有几个技术坑要提前防。元数据过期比没有更糟，表已经改名而目录里还在，会影响基于血缘的发布检查，所以采集调度要和 schema 变更打通，最好能订阅 DDL 事件触发增量刷新。字段级血缘对 `SELECT *` 的展开需要读取当时的 schema 快照，事后补算会失真。质量规则记得带分区条件，否则每跑一次就是全表扫描；大表可以先采样或做分区级聚合。PII 字段只靠列名正则识别误报率高，最好在建模时给字段打标签，再由策略统一检查。治理是长期的运营工作，工具只负责让责任、链路和规则可见，真正的闭环靠人把变更流程和值班流程改过来。

## 参考文档

- [DataHub Documentation — About DataHub Lineage](https://docs.datahub.com/docs/features/feature-guides/lineage)
- [OpenLineage Specification — Column Level Lineage Dataset Facet](https://openlineage.io/docs/spec/facets/dataset-facets/column_lineage_facet/)
- [OpenLineage Documentation — Column-Level Lineage (Spark)](https://openlineage.io/docs/integrations/spark/spark_column_lineage/)
- [Great Expectations Documentation — Expectation](https://docs.greatexpectations.io/docs/0.18/reference/learn/terms/expectation/)
- [DataHub Blog — Say Hello to Column-Level Lineage in DataHub v0.9.0](https://datahub.com/blog/its-here-say-hello-to-column-level-lineage-in-datahub/)
