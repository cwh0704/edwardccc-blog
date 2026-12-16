---
title: "HBase 入门：RowKey 设计与 Region 分裂"
date: 2021-03-06 10:18:00
description: "一次压测中所有写入都压在一台 RegionServer 上，根源是 RowKey 以日期开头造成热点。从 LSM 写入路径与 Region 分裂机制出发，总结 RowKey 打散、预分区、列簇与 Scan 的实践原则。"
categories:
  - 大数据
tags:
  - HBase
  - NoSQL
cover: /img/covers/hbase-rowkey-region-split.svg
---

本地压测一个写入接口时发现奇怪的现象：客户端并发加得越高，吞吐越上不去，监控里只有一台 RegionServer 的 CPU 和磁盘打满，其他节点几乎空闲。检查 RowKey 发现是 `20210306 + 订单号` 拼接的——同一天的数据全部按顺序落进同一个 Region，所有写请求集中在一台机器上。这就是 HBase 最经典的写热点。

<!-- more -->

## LSM 结构与写入路径

HBase 的数据模型是一张稀疏、多版本、按 RowKey 字典序排序的分布式表：RowKey 决定行，列属于某个列族（Column Family），列族下可以有任意多个列限定符（Qualifier），每个单元格保存值和时间戳。真正存储和检索的只有这两级索引：RowKey 和列族。

底层存储借鉴 LSM-Tree（Log-Structured Merge-Tree）。写入先写 WAL（Write-Ahead Log）做持久化，再写内存中的 MemStore，两者都成功就返回客户端；MemStore 超过阈值后刷写为不可变的 HFile。读取需要依次查 MemStore、BlockCache 和磁盘上的多个 HFile，因此 HBase 写快读慢，读取性能依赖 Bloom Filter、BlockCache 和合并策略。后台的 **minor compaction** 把多个小 HFile 合并成较大的文件，**major compaction** 把一个 Region 的所有 HFile 合成一个并清理过期版本、删除标记和 TTL 数据。

数据更新和删除都不是原地操作，而是写入新的版本或墓碑（tombstone），在读和 compaction 时才生效。这解释了为什么大范围删除和频繁 update 会带来额外负担：删除标记积累到 major compaction 才真正释放空间。

## Region 分裂与预分区

表按 RowKey 范围水平切分成 Region，一个 Region 同一时刻只由一个 RegionServer 负责。表创建时默认只有一个 Region，所有写请求先落到它上面。随着这个 Region 的存储增长到阈值（`hbase.hregion.max.filesize`，默认 10GB 量级，分裂策略由 `hbase.regionserver.region.split.policy` 控制，不同版本默认值不同），它会分裂成两个子 Region，中间的拆分点取最接近中位数的 RowKey。

分裂本身不复制数据：子 Region 引用父 Region 的 HFile 范围，等后台 compaction 完成后才真正独立。分裂过程中 Region 在元数据里处于 transitioning 状态，负载均衡器随后负责把新 Region 分配到其他 RegionServer。由于默认策略下分裂是延迟发生的，且新表一开始只有单点，生产表通常在建表时做**预分区**：根据 RowKey 的分布估算拆分行，用 `splitKeys` 一次性建出多个 Region；或者通过 `hbase.hregion.max.filesize` 配合早期分裂策略让新建表尽快拆分。预分区的关键不是随便切 10 份，而是让 key 的前缀分布均匀落到各个区间里。

## RowKey 设计原则

**1. 避免单调前缀。** 时间戳、自增 ID、订单号这类递增前缀会让写入永远集中在 RowKey 范围最末端的那一个 Region。常用做法是加盐前缀或哈希前缀：`md5(userId).substring(0, 2) + "_" + ...`，把写入打散到多个 Region。代价是失去按时间顺序全局扫描的能力，需要权衡查询模式。

**2. 长度尽量短。** RowKey 在每个 HFile 索引、每个单元格存储时都会重复出现，过长的 RowKey 会放大存储、降低缓存有效容量。用二进制编码或定长格式，比拼一长串字符串更省。

**3. 按查询模式排列字段。** RowKey 靠前的字段决定范围扫描的效率。比如查询是“某用户最近 N 天的事件”，可以设计为 `salt + userId + reverseTimestamp`，同一用户的记录在物理上连续，且时间倒序；查询时用 `prefixFilter` 或 `Scan.withStartRow/StopRow` 限定范围。如果时间必须放在最前面，就无法避免热点，只能靠盐值打散，查询时对每个盐值分别 scan 再合并结果。

**4. 防止读热点。** 热点不只出现在写入：某个大客户 ID 可能被高频查询。盐值打散同样有效，或者把热点 key 拆成多个带后缀的行（如 `shopA#0` 到 `shopA#3`），读时并发查再合并。缺点是写和查的复杂度都上升。

**5. 列族控制在 1 到 3 个。** 不同列族有独立的 MemStore 和刷写，列族越多，小文件、compaction 和读放大的压力越大；放置在同一列族的列，读写和过期策略必须一致。

```java
// 预分区：按两位十六进制前缀切成 16 个区间
byte[][] splitKeys = new byte[16][];
for (int i = 0; i < 16; i++) {
    splitKeys[i] = Bytes.toBytes(String.format("%02x", i));
}
TableDescriptor desc = TableDescriptorBuilder
    .newBuilder(TableName.valueOf("order_event"))
    .setColumnFamily(ColumnFamilyDescriptorBuilder
        .newBuilder(Bytes.toBytes("cf"))
        .setMaxVersions(3)
        .setTimeToLive(86400 * 30)          // 30 天
        .setBloomFilterType(BloomType.ROW)
        .build())
    .build();
admin.createTable(desc, splitKeys);

// RowKey = salt + 反转时间戳 + 订单号
String salt = md5Hex(userId).substring(0, 2);
String rowKey = salt + "_" + (Long.MAX_VALUE - ts) + "_" + orderId;
Put put = new Put(Bytes.toBytes(rowKey));
put.addColumn(Bytes.toBytes("cf"), Bytes.toBytes("amount"),
    Bytes.toBytes(amount));
table.put(put);
```

## Scan 与线上运维注意点

- **Get 用 RowKey 点查，Scan 必须限制范围。** 不给 `startRow/stopRow` 或 `limit` 的 Scan 会全表扫描；Scan 的 `setCaching` 太小会导致 RPC 次数暴增，太大则会占用过多 RegionServer 内存，配合 `setBatch` 限制单次返回的行数。
- **区分冷热数据。** TTL 和 `maxVersions` 要在建表时明确设置，避免一行数据无限积累版本。
- **major compaction 会放大 IO。** 生产上经常关闭自动 major（`hbase.hregion.majorcompaction=0`），改在业务低峰按 Region 手动触发；同时注意压缩算法选择（SNAPPY/LZ4 更偏重速度）和 compaction 线程数。
- **客户端批量优化。** 高吞吐写入使用 `BufferedMutator` 或批量 `put`，调整 `writeBufferSize`，不要每行一个同步 `Put`；同时设置重试策略，避免 Region 分裂、迁移时请求集中报错。

写热点、Region 分裂和 compaction 其实是同一个问题的三个侧面：HBase 的性能上限取决于数据在 Region 间和机器间的均匀程度。RowKey 设计是唯一能在写入前就把分布定下来的地方，值得多花时间。
