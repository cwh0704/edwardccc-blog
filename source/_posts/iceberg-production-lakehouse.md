---
title: "数据湖仓一体：Iceberg 生产实践"
date: 2025-07-25 12:55:00
description: "围绕 Iceberg 的元数据与快照机制，讲解小文件合并、分区演化、Catalog 选型和快照清理，结合实际运维经验总结并发写入与删除文件的常见坑点。"
categories:
  - 大数据
tags:
  - Iceberg
  - 数据湖
cover: /img/covers/iceberg-production-lakehouse.svg
---

有一个 Flink 实时写入的 Iceberg 表，数据量其实只有几百 GB，但运营跑了三个月后，查询计划阶段就要好几秒，小文件多到 Spark 任务光打开文件就占了大半时间。表和对象存储本身都没问题，问题在于只写了数据，没安排任何表维护。把 Iceberg 放到生产上跑了一圈，我越来越觉得它更像一个需要定期体检的数据库，而不是把文件堆进目录就行。

<!-- more -->

## 元数据、快照与原子提交

Iceberg 的表不由目录列表定义，而是由三层元数据描述：最上层是 `metadata.json`，记录当前 schema、分区规范、排序规范以及所有历史快照；每个快照指向一个 manifest list；manifest list 里列出本次涉及的所有 manifest 文件；manifest 文件再记录具体的数据文件和删除文件路径、分区值以及列级 min/max、null 统计。查询规划时先读 manifest 上的统计做文件裁剪，再打开真正需要的数据文件。

这种结构的核心收益是快照隔离和原子提交。写入方生成新的数据文件后，把变更写进新的 manifest 和 metadata，最后在 catalog 里原子地替换当前元数据指针。读方拿到的永远是一个完整快照，不会看到写了一半的文件；失败任务留下的孤儿文件也不会被任何快照引用。也正因为最后一步必须是原子的，S3 这类对象存储没法单靠文件系统完成提交，必须通过 catalog 或专门的提交协议（例如 Hive Metastore 的锁、REST Catalog 的条件更新）来协调并发写。

隐藏分区是另一个容易被低估的能力。分区值由字段经过 transform 计算得到，比如 `days(event_time)`，查询时只写 `WHERE event_time >= ...`，引擎自己完成分区裁剪。业务想从按天改成按小时，只需更新分区规范，旧数据仍按旧规范存放和裁剪，不需要重写整张表；schema 演化按 field id 而不是列名追踪，改列名不会影响历史文件。

## Catalog 选型与建表

Catalog 决定了元数据存在哪、多个引擎如何看到同一张表。常见选择有 Hive Metastore、REST Catalog、JDBC 和 Glue 等。老 Hadoop 体系里 HMS 最省事，但它最初不是为高频 Iceberg 提交设计的，表多、并发写多时锁竞争和元数据查询压力会显出来；REST Catalog 是社区推动的统一接入协议，引擎通过 HTTP 访问，便于做权限控制、凭据下发和多引擎共享，2024 年以来生态里的实现逐渐增多，但成熟度和运维经验因实现而异。我的建议是：已有 HMS 就先用 HMS 上线，规模和并发上来后再评估迁 REST，别为了追新在最开始就增加一层运维负担。

```sql
CREATE TABLE lake.db.orders (
  order_id   BIGINT,
  user_id    BIGINT,
  amount     DECIMAL(18,2),
  status     STRING,
  event_time TIMESTAMP
)
USING iceberg
PARTITIONED BY (days(event_time), bucket(16, user_id))
TBLPROPERTIES (
  'format-version' = '2',
  'write.format.default' = 'parquet',
  'write.target-file-size-bytes' = '268435456',
  'write.delete.mode' = 'merge-on-read',
  'write.update.mode' = 'merge-on-read',
  'write.merge.mode' = 'merge-on-read'
);
```

这里把 delete/update/merge 都设成 merge-on-read，是为了避免更新时整文件重写；代价是读取时要合并删除文件，后面要靠定期 compaction 收敛。

## 小文件合并与表维护

Iceberg 维护基本靠一组存储过程完成。高频流式写入、按分钟级 checkpoint 提交、分区又多的时候，小文件增长非常快；manifest 文件本身也会越积越多，拖慢规划。比较完整的一套例行任务大概是这样：

```sql
-- 合并小文件，优先做 binpack；data filter 可只处理指定分区
CALL lake.system.rewrite_data_files(
  table => 'db.orders',
  strategy => 'binpack',
  options => map('target-file-size-bytes', '268435456', 'min-input-files', '5')
);

-- 合并碎片化的 manifest
CALL lake.system.rewrite_manifest(table => 'db.orders');

-- 清理旧快照，保留最近 10 个，同时保留 7 天内的时间旅行能力
CALL lake.system.expire_snapshots(
  table => 'db.orders',
  older_than => TIMESTAMP '2025-07-18 00:00:00',
  retain_last => 10
);

-- 删除未被任何快照引用的孤儿文件
CALL lake.system.remove_orphan_files(
  table => 'db.orders',
  older_than => TIMESTAMP '2025-07-18 00:00:00'
);
```

这些过程我一般安排在凌晨低峰，给每个表错开时间，并限制并发数。流式写入的表尤其要注意删除文件：Flink 的 upsert 写入会产生等值删除文件，如果更新非常频繁，每个新快照都挂着一批 delete file，读放大能到好几倍。实践里要么拉长 checkpoint 间隔、按分区聚合写入，要么每天做一次 compaction 把删除文件应用掉，变成更整齐的数据文件。`sort` 策略的 compaction 对过滤查询帮助更大，但重排成本高，只在慢查询明确指向排序问题时才用。

## 生产上的坑

第一个坑是清理任务本身。`remove_orphan_files` 判断依据是“文件早于 `older_than` 且不被任何快照引用”，如果有长时间运行的批任务正在写临时输出，时间窗口给得太短就会把它们的文件删掉，任务报找不到文件还算幸运，最怕的是写出残缺结果。我一般把窗口设在最长作业耗时之上，至少保留一天。同理，`expire_snapshots` 虽然不会让正在读旧快照的查询立刻失败（它们持有的元数据还在），但会占住存储、拖慢规划，需要配合保留策略。

第二个坑是并发提交。Iceberg 用乐观并发控制，两个任务同时改同一张表时，后提交的一方可能收到 `CommitFailedException`，通常需要重试整个提交周期。不要让十几个作业同时写同一张表，按分区拆开调度会好很多。对象存储目录不要手工挪动或删除文件，表之外的人为操作很容易制造出 catalog 不认识的孤儿文件。

第三个坑是分区演化后未重写的旧数据。新增分区字段后，只有新写入的文件按新规范组织，查老时间段仍然会落到旧分区规范上，裁剪效果可能不如预期；必要时要触发一次全表或指定时间范围的 rewrite，让数据按当前规范重新布局。上线前我会在测试环境模拟一次分区规范变更，用 `EXPLAIN` 和文件扫描数确认旧数据还能被正确裁剪。
