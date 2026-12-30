---
title: "数据湖仓一体：Iceberg 生产实践"
date: 2025-07-25 12:55:00
description: "围绕 Iceberg 的元数据与快照机制，讲解小文件合并、分区演化、Catalog 选型和快照清理，结合实际运维经验总结并发写入与删除文件的常见问题。"
categories:
  - 大数据
tags:
  - Iceberg
  - 数据湖
cover: /img/covers/iceberg-production-lakehouse.svg
---

流式写入的 Iceberg 表需要同时维护数据文件和元数据。只写数据、不安排维护时，即使数据量只有几百 GB，也可能在几个月后积累大量小文件和 manifest，查询规划耗掉好几秒，Spark 打开文件占去大半时间。维护任务应纳入日常运行流程，单纯向对象存储写入文件不足以控制这些开销。

<!-- more -->

## 元数据、快照与原子提交

Iceberg 的表不由目录列表定义，而是由多层元数据描述：最上层是 `metadata.json`，记录当前 schema、分区规范、排序规范、表属性以及所有历史快照；每个快照指向一个 manifest list；manifest list 里列出本次涉及的所有 manifest 文件；manifest 文件再记录具体的数据文件和删除文件路径、分区值以及列级 min/max、null 统计。

查询规划时先读 manifest 上的统计做文件裁剪，再打开真正需要的数据文件。格式版本 2 还支持 position delete 和 equality delete 两类删除文件，更新和流式 upsert 通常靠它们实现行级删除。

这种结构的核心收益是快照隔离和原子提交。写入方生成新的数据文件后，把变更写进新的 manifest 和 metadata，最后在 catalog 里原子地替换当前元数据指针。读方拿到的永远是一个完整快照，不会看到写了一半的文件；失败任务留下的孤儿文件也不会被任何快照引用。

也正因为最后一步必须是原子的，S3 这类对象存储没法单靠文件系统完成提交，必须通过 catalog 或专门的提交协议（例如 Hive Metastore 的锁、REST Catalog 的条件更新）来协调并发写。

隐藏分区是另一个容易被低估的能力。分区值由字段经过 transform 计算得到，比如 `days(event_time)`，查询时只写 `WHERE event_time >= ...`，引擎自己完成分区裁剪。业务想从按天改成按小时，只需更新分区规范，旧数据仍按旧规范存放和裁剪，不需要重写整张表；schema 演化按 field id 而不是列名追踪，改列名不会影响历史文件。

不过分区规范变更后旧数据的布局不同，后续如果要获得一致的裁剪效果，仍可能需要按当前规范重写一次。

## Catalog 选型与建表

Catalog 决定了元数据存在哪、多个引擎如何看到同一张表。常见选择有 Hive Metastore、REST Catalog、JDBC 和 Glue 等。老 Hadoop 体系里 HMS 最省事，但它最初不是为高频 Iceberg 提交设计的，表多、并发写多时锁竞争和元数据查询压力会显出来；

REST Catalog 是统一接入协议，引擎通过 HTTP 访问，便于权限控制、凭据下发和多引擎共享。2024 年以来实现逐渐增多，成熟度与运维经验因实现而异。已有 HMS 的环境可先沿用现有 Catalog；规模和并发增长后，再按锁竞争、权限接入与运维成本评估 REST 实现，避免初次上线就新增尚未验证的运维组件。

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

这里把 delete、update、merge 都设成 merge-on-read，是为了避免更新时整文件重写；代价是读取时要合并删除文件，后面要靠定期 compaction 收敛。如果表很小、更新频繁且读多写少，copy-on-write 可能更简单，不存在删除文件读放大的问题，权衡点在于写入成本。

## 小文件合并与表维护

表维护通过一组存储过程组织。高频流式写入按分钟级 checkpoint 提交、分区数量较多时，数据文件和 manifest 会持续累积，增加读取与规划开销。例行维护分别处理数据文件合并、manifest 重写、快照过期和孤儿文件清理：

```sql
-- 合并小文件，优先做 binpack；表名不写 catalog 前缀，catalog 在 CALL 里指定
CALL lake.system.rewrite_data_files(
  table => 'db.orders',
  strategy => 'binpack',
  options => map('target-file-size-bytes', '268435456', 'min-input-files', '5')
);

-- 合并碎片化的 manifest
CALL lake.system.rewrite_manifests(table => 'db.orders');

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

这些过程一般安排在凌晨低峰，给每张表错开时间，并限制并发数。`rewrite_data_files` 的 `min-input-files` 默认是 5，表示一组里至少有这么多小文件才值得重写；可以配合 `where` 参数只处理指定分区或时间段，避免每次全表重写。流式写入的表尤其要注意删除文件：Flink 的 upsert 写入会产生等值删除文件，如果更新非常频繁，每个新快照都挂着一批 delete file，读放大能到好几倍。

实践里要么拉长 checkpoint 间隔、按分区聚合写入，要么每天做一次 compaction 把删除文件应用掉，变成更整齐的数据文件。`sort` 策略的 compaction 对过滤查询帮助更大，但重排成本高，只在慢查询明确指向排序问题或需要频繁按某几列过滤时才用。

还要注意 `expire_snapshots` 的默认行为：不传参数时 `older_than` 默认是 5 天前，`retain_last` 默认保留 1 个；分支和标签引用的快照默认不会过期，除非调整 `history.expire.max-ref-age-ms`，`main` 分支始终保留。创建很多长期分支或标签后，存储就不会按预期释放，清理前先看 `refs` 和快照列表。

元数据文件本身也会累积，可以按需开启 `write.metadata.delete-after-commit.enabled` 并设置 `write.metadata.previous-versions-max`，但要注意保留足够元数据以支持时间旅行和排障。

## 清理、并发与分区演化

`remove_orphan_files` 按“文件早于 `older_than` 且不被任何快照引用”筛选，默认值是 3 天前。长批任务仍在写临时输出时，过短窗口可能删除这些文件，导致任务找不到文件或输出不完整。窗口一般设在最长作业耗时之上，至少保留一天，首次执行先用 `dry_run => true` 检查待删文件。

另一个容易忽略的点是路径字符串匹配：改了存储 scheme 或 authority 后，旧元数据里的路径和实际 listing 对不上，清理任务可能误删仍被引用的文件，表迁移后要特别小心。

过期快照和并发查询也会冲突。`expire_snapshots` 会删除旧快照及其独占的数据文件，当前快照不会被删，但基于旧快照执行的长时间查询一旦遇到文件被清理，可能直接报文件不存在。因此不要在长查询高峰期清理，或者把 `older_than` 设得比最长查询时间更宽松。清理任务还要注意 driver 内存，文件多时给存储过程加上 `stream_results => true`，避免把待删文件列表全部拉到 driver。

并发提交走的是乐观并发控制，两个任务同时改同一张表时，后提交的一方可能收到 `CommitFailedException`，通常需要重试整个提交周期，默认重试次数是 4，可以通过 `commit.retry.num-retries` 调整。不要让十几个作业同时写同一张表，按分区拆开调度会好很多。对象存储目录不要手工挪动或删除文件，表之外的人为操作很容易制造出 catalog 不认识的孤儿文件，或者直接破坏正在使用的数据。

分区演化后没有重写的旧数据也要处理。新增分区字段后，只有新写入的文件按新规范组织，查老时间段仍然会落到旧分区规范上，裁剪效果可能不如预期；必要时要触发一次全表或指定时间范围的 rewrite，让数据按当前规范重新布局。上线前可以在测试环境模拟一次分区规范变更，用 `EXPLAIN` 和文件扫描数确认旧数据还能被正确裁剪。

把 compaction、manifest 合并、快照过期和孤儿文件清理做成固定任务并监控耗时与删除量，Iceberg 表才能长期保持可用。

## 参考文档

- [Maintenance — Apache Iceberg Documentation](https://iceberg.apache.org/docs/latest/maintenance/)
- [Evolution — Apache Iceberg Documentation](https://iceberg.apache.org/docs/latest/evolution/)
- [Spark Configuration (Catalogs) — Apache Iceberg Documentation](https://iceberg.apache.org/docs/latest/spark-configuration/)
- [Use Apache Iceberg in a data lake to support incremental data processing — AWS Big Data Blog](https://aws.amazon.com/blogs/big-data/use-apache-iceberg-in-a-data-lake-to-support-incremental-data-processing/)
- [How Cloudinary transformed their petabyte scale streaming data lake with Apache Iceberg and AWS Analytics — AWS Big Data Blog](https://aws.amazon.com/blogs/big-data/how-cloudinary-transformed-their-petabyte-scale-streaming-data-lake-with-apache-iceberg-and-aws-analytics/)
