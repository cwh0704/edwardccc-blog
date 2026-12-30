---
title: "流批一体实践：Flink + Paimon + StarRocks"
date: 2026-07-07 22:42:00
description: "用 Paimon 统一流批存储、Flink 做增量计算、StarRocks 做查询服务。比较 Lambda 与 Kappa 的取舍，给出 Flink SQL 写入与 StarRocks 外部 Catalog、物化视图示例，以及小文件、回补与一致性的限制。"
categories:
  - 大数据
tags:
  - 流批一体
  - Paimon
cover: /img/covers/stream-batch-unified-flink-paimon-starrocks.svg
---

实时指标与离线回补使用两份事实表，迟到、去重和业务日期就容易产生差异。让 Flink 写入 Paimon，批任务从同一快照重算，StarRocks 提供查询，可以减少重复存储与口径分叉。统一事实层仍需要定义版本、快照边界和服务新鲜度。

<!-- more -->

## 主键存储统一的是事实版本

Paimon 主键表在每个 bucket 内组织 LSM 数据，内存中的记录刷新为按键排序的文件，查询需要合并多个 sorted run。新记录进入存储后不必马上覆盖旧文件，读取与 compaction 按合并规则确定可见版本。更新频繁时，文件数量与合并工作都会增长。

去重合并以主键和版本顺序为基础。`sequence.field` 可以让旧版本晚到时不覆盖新值，但相同版本的冲突仍需要上游规则；业务更新时间受时钟回拨和精度影响，不应直接当成严格单调序列。多租户场景也要把租户放进主键，避免不同租户的订单相互覆盖。

分区键需要包含在主键中。若业务日期改变，相同订单会变成另一个主键，旧分区中的行不会自动搬走；必须删除旧键并写入新键，或把日期设计成不可变字段。只补一条新日期的记录，查询按订单去重也无法替代正确的删除语义。

Lambda 分开维护批与流的计算路径，成本是逻辑与状态重复；Kappa 依赖日志重放，长期回补受日志保留和重算成本限制。湖存储让批任务读取持久快照，流任务继续读取变化，仍要保持同一业务时间与版本规则。Kafka 可以继续作为事件总线，不需要因为统一存储而取消。

```mermaid
flowchart LR
  A[可重放事件或 CDC] --> B[Flink 增量状态]
  B --> C[Paimon 主键表与快照]
  C --> D[Flink 有界回补]
  C --> E[StarRocks 外部查询]
  E --> F[异步物化视图]
  D --> G[影子结果与切换校验]
```

## Checkpoint 提交与 changelog 分开理解

Flink 的流写入先形成文件与待提交信息，checkpoint 成功后由提交阶段发布一致快照。读取者根据快照的元数据选择文件，不应直接枚举目录里的所有数据文件。作业失败后还需要恢复提交状态，已写文件和已发布快照不能混为一谈。

流写的精确一次依赖可重放输入、Flink 状态恢复与 Paimon 提交协议。批量写入的完成提交属于有界作业的结束过程，不能用一次成功的批插入证明流任务的 checkpoint 恢复。存储可见性和业务动作是否只执行一次也没有直接等价关系。

### 下游是否需要旧值决定 changelog 模式

| 模式 | 依赖的输入或处理 | 适合的消费 | 成本与限制 |
| --- | --- | --- | --- |
| `none` | 不额外构建完整变化 | 读取当前快照 | 下游不能假定得到完整撤回流 |
| `input` | 输入已经有正确 before/after | CDC 变化传递 | 上游必须保证完整变更语义 |
| `lookup` | 查找旧值形成变化 | 仅有 upsert 的增量聚合 | 增加查找与缓存开销 |
| `full-compaction` | 全量合并后比较变化 | 可接受更长延迟的下游 | 新鲜度受压缩周期影响 |

当前行可以正确更新，不代表下游聚合能正确撤回旧值。金额从一百改成一百五十，下游若只看到新值并继续累加，就会重复计入。StarRocks 外部 Catalog 读快照，不消费 changelog；需要完整变化的是继续进行有状态计算的流式读方。

压缩不是额外业务更新，却会影响文件布局、读放大和变化产生的时机。多个消费任务高频扫描同一张表，还会增加元数据与对象存储请求。Paimon 可以作为可更新事实层，但不能直接按低延迟消息队列的方式估算消费成本。

删除需要保留足以压制旧版本的记录，不能只物理删除一个文件。旧数据可能存在其他排序段中，合并时必须理解删除与版本的关系。清理快照和压缩文件属于不同操作，提前删除仍被旧快照引用的文件，会破坏回补与恢复。

并发写入也不能绕过提交协调。多个写方使用不同的版本规则，即使每次文件提交都完整，最终业务值仍可能冲突。在线更新与回补应约定版本优先级，或先写影子表再切换；直接让两个任务竞争同一个主键范围，会把确定性问题藏在存储合并中。

## 完整的本地主键乱序实验

### 有界插入检查主键合并与版本顺序

使用 Paimon 1.0.1、Flink 1.15.0、JDK 8，安装匹配的 `paimon-flink-1.15` jar 和所需 Hadoop 依赖。单机集群与 SQL Client 共享 `/lab`，warehouse 用独立本地目录，不需要 MySQL CDC、S3 或 StarRocks。按版本号故意先写新记录再写旧记录。

```sql
SET 'execution.runtime-mode' = 'batch';
SET 'parallelism.default' = '1';
SET 'table.dml-sync' = 'true';
SET 'sql-client.execution.result-mode' = 'tableau';
CREATE CATALOG local_lake WITH (
  'type' = 'paimon', 'metastore' = 'filesystem',
  'warehouse' = 'file:///lab/warehouse'
);
USE CATALOG local_lake;
CREATE DATABASE dwd;
USE dwd;
CREATE TABLE orders (
  dt DATE, tenant_id BIGINT, order_id BIGINT,
  amount DECIMAL(18, 2), status STRING, version BIGINT,
  PRIMARY KEY (dt, tenant_id, order_id) NOT ENFORCED
) PARTITIONED BY (dt) WITH (
  'bucket' = '1', 'merge-engine' = 'deduplicate',
  'sequence.field' = 'version', 'changelog-producer' = 'lookup',
  'snapshot.time-retained' = '7 d'
);
INSERT INTO orders VALUES
  (DATE '2026-07-06', 10, 1, CAST(100 AS DECIMAL(18,2)), 'PAID', 1),
  (DATE '2026-07-06', 10, 2, CAST(200 AS DECIMAL(18,2)), 'PAID', 1);
INSERT INTO orders VALUES
  (DATE '2026-07-06', 10, 1, CAST(150 AS DECIMAL(18,2)), 'PAID', 3),
  (DATE '2026-07-06', 10, 1, CAST(120 AS DECIMAL(18,2)), 'PAID', 2);
SELECT order_id, amount, version FROM orders ORDER BY order_id;
SELECT tenant_id, COUNT(*) AS orders, SUM(amount) AS gmv
FROM orders WHERE dt = DATE '2026-07-06' AND status = 'PAID'
GROUP BY tenant_id;
```

将 SQL 保存为 `/lab/paimon.sql`，在完整的独立 Flink 发行目录中安装依赖。依赖文件版本与 Flink 保持一致，重复实验应更换 warehouse 或清理专用目录，不能覆盖共享湖目录。

```bash
mkdir -p /opt/flink/lib
curl --fail --location \
  https://repo.maven.apache.org/maven2/org/apache/paimon/paimon-flink-1.15/1.0.1/paimon-flink-1.15-1.0.1.jar \
  --output /opt/flink/lib/paimon-flink-1.15-1.0.1.jar
curl --fail --location \
  https://repo.maven.apache.org/maven2/org/apache/flink/flink-shaded-hadoop-2-uber/2.8.3-10.0/flink-shaded-hadoop-2-uber-2.8.3-10.0.jar \
  --output /opt/flink/lib/flink-shaded-hadoop-2-uber-2.8.3-10.0.jar
/opt/flink/bin/start-cluster.sh
/opt/flink/bin/sql-client.sh -f /lab/paimon.sql
```

本地测试环境预期输出仅列查询结果，实验尚未获得实测日志。按输入版本，新版的一百五十应保留，晚到的一百二十不能覆盖它。

```text
order_id  amount  version
1         150.00  3
2         200.00  1
tenant_id orders  gmv
10        2       350.00
```

预期结果用于检查主键合并与版本顺序，删除、schema 演进和流故障恢复需另设用例。关闭 `sequence.field` 后，晚到旧值可能改变结果；相同版本对应不同金额时，也需要业务裁决。验收应同时保留输入版本与查询结果，按业务版本判断顺序，不能以最后到达为准。

## StarRocks 服务层需要独立新鲜度预算

部署示例固定 StarRocks 3.3，外部 Catalog 访问共享 MinIO 仓库，支持的查询与加载范围按该版本理解。它与本地 file 实验是两套环境；需先把相同 `dwd.orders` schema 和数据写入 `s3://lake/warehouse`，不能让 FE、BE 去读另一个进程的临时目录。

MinIO 的 `lake` bucket、网络名称 `minio` 和实验账号必须预先建立，所有 FE、BE 与 Flink 都能访问相同 endpoint。示例凭据只适合隔离测试，部署时使用受限身份。Flink 的 S3 文件系统插件也需要匹配运行版本，不能只配置 URI 就假定可用。

```sql
CREATE EXTERNAL CATALOG lake
PROPERTIES (
  "type" = "paimon",
  "paimon.catalog.type" = "filesystem",
  "paimon.catalog.warehouse" = "s3://lake/warehouse",
  "aws.s3.endpoint" = "http://minio:9000",
  "aws.s3.access_key" = "minioadmin",
  "aws.s3.secret_key" = "minioadmin",
  "aws.s3.enable_path_style_access" = "true",
  "aws.s3.use_instance_profile" = "false"
);
CREATE DATABASE serving;
CREATE MATERIALIZED VIEW serving.mv_tenant_daily
DISTRIBUTED BY HASH(tenant_id) BUCKETS 1
REFRESH ASYNC EVERY (INTERVAL 5 MINUTE)
AS SELECT dt, tenant_id, COUNT(*) AS orders, SUM(amount) AS gmv
FROM lake.dwd.orders WHERE status = 'PAID'
GROUP BY dt, tenant_id;
SELECT * FROM serving.mv_tenant_daily;
```

这个无分区的物化视图有意只演示定时刷新，不承诺外部表变化触发刷新或分区级增量。初次查询可能早于刷新完成，应检查刷新任务状态。固定查询可使用物化视图，低频探索可以直接读外部表，秒级高并发服务还需要评估内表写入路径。

可见延迟包含 Paimon 提交等待、元数据刷新、物化视图排队和查询缓存。Paimon 与 StarRocks 没有共享一笔跨系统事务，某个湖快照已经发布时，服务结果仍可能是旧版本。结果应携带业务日期或数据版本，不能只用查询完成时间表示新鲜度。

## 回补、故障与回退围绕快照切换

回补固定一个快照，在线增量从明确的衔接位置继续，不能在批读结束后直接从“最新”启动。批量快照与后续增量应覆盖连续区间，并按主键或批次标识处理可能重叠的边界。`from-snapshot-full` 可以表达先读该快照全量再追变化，但恢复位点仍需要持久化。

快照保留天数只是时间约束，还需结合保留数量、标签与清理策略检查实际可读版本。消费落后或回补时间超过保留范围，会失去恢复入口；上游 CDC 的日志保留也要覆盖最坏停机。复制快照目录而不复制其引用的数据文件，无法形成完整备份。

压缩积压会提高读取成本，小文件又增加元数据与请求量。bucket 太多并不自动提高吞吐，单 bucket 数据过少时反而形成小文件；调整 bucket 属于存储布局变更，需要单独验证。schema 增列也要检查旧快照、空值与服务层缓存，不能只确认写方接受新字段。

回退保留旧计算程序、源位点、快照和影子结果，核对金额、行数及迟到更新后再切换服务。新程序若写入了错误高版本，旧程序不能靠写低版本覆盖，需要修正版本或补偿记录。统一存储减少两份事实的差异，仍须用提交与切换协议保证每一步可恢复。

## 参考文档

- [Apache Paimon Documentation — Primary Key Table Overview](https://paimon.apache.org/docs/1.0/primary-key-table/overview/)
- [Apache Paimon Documentation — CDC Ingestion Overview](https://paimon.apache.org/docs/1.0/cdc-ingestion/overview/)
- [StarRocks Documentation — Paimon catalog](https://docs.starrocks.io/docs/data_source/catalog/paimon_catalog/)
- [StarRocks Documentation — Asynchronous materialized views](https://docs.starrocks.io/docs/using_starrocks/async_mv/Materialized_view/)
- [Alibaba Cloud Community — Using Apache Paimon + StarRocks High-speed Batch and Streaming Lakehouse Analysis](https://www.alibabacloud.com/blog/using-apache-paimon-%2B-starrocks-high-speed-batch-and-streaming-lakehouse-analysis_601103)
