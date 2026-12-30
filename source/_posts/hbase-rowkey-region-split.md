---
title: "HBase 入门：RowKey 设计与 Region 分裂"
date: 2021-03-06 10:18:00
description: "压测写入接口时并发一高，往往只有一台 RegionServer 承压。从 LSM 写入路径与 Region 分裂机制出发，梳理 RowKey 打散、预分区、列族控制与 Scan 调优的实践原则。"
categories:
  - 大数据
tags:
  - HBase
  - NoSQL
cover: /img/covers/hbase-rowkey-region-split.svg
---

压测写入接口时常见这样的现象：客户端并发越高，吞吐反而上不去，监控里只有一台 RegionServer 的 CPU 和磁盘打满，其他节点几乎空闲。看 RowKey 就能猜到原因，`20210306 + 订单号` 这种拼接让同一天的数据按顺序落进同一个 Region，所有写请求都压在一台机器上。这种写热点在 HBase 里很典型。

<!-- more -->

## LSM 结构与写入路径

HBase 的数据模型是一张稀疏、多版本、按 RowKey 字典序排序的分布式表。行由 RowKey 唯一确定，列属于某个列族（Column Family），列族下可以有任意多个列限定符（Qualifier），每个单元格保存值和时间戳。建立索引和物理存储依靠的只有两级：RowKey 和列族，列限定符在列族内部按前缀组织。

底层存储借鉴 LSM-Tree。写入先追加到 WAL（Write-Ahead Log），再写入内存中的 MemStore，默认 WAL 同步完成后才向客户端返回；MemStore 大小超过 `hbase.hregion.memstore.flush.size`（默认 128MB）后刷写成不可变的 HFile。

如果整个 RegionServer 的 MemStore 占用超过 `hbase.regionserver.global.memstore.size`（默认约为堆的 0.4），刷写跟不上时写入会被阻塞，这时的写慢通常与磁盘无关，瓶颈在内存压力。

读取需要先查 MemStore，再经过 BlockCache 和磁盘上的若干 HFile。磁盘上的文件不可变，更新和删除都是追加新版本或墓碑标记（tombstone），读取时合并多版本，删除标记和过期版本要等 compaction 才真正释放。

某个 Store 下的 HFile 数量达到 `hbase.hstore.compactionThreshold`（默认 3）时会触发 minor compaction，把部分小文件合并成大文件。major compaction 同样以 Store 为单位，将该列族的 HFile 合成一个 StoreFile，并按保留规则清理墓碑、过期版本和 TTL 数据；不同列族不会合成同一个文件。

写放大主要来自 WAL 和反复 compaction，读放大来自 HFile 数量和版本合并，Bloom Filter 与 BlockCache 在读路径上兜底。遇到吞吐上不去或者延迟抖动，可以先把现象归到这几类里再往下查。

## Region 分裂与预分区

表按 RowKey 范围水平切分成 Region，一个 Region 同一时刻只由一个 RegionServer 负责。新表默认只有一个 Region，所有写入先落在它上面，数据增长后由分裂策略决定何时拆成两个。

HBase 2.x 默认的分裂策略是 `SteppingSplitPolicy`：当这张表在该 RegionServer 上只有 1 个 Region 时，阈值是 `2 × hbase.hregion.memstore.flush.size`（默认 256MB），其余情况按 `hbase.hregion.max.filesize`（默认 10GB）判断。

HBase 1.x 默认的 `IncreasingToUpperBoundRegionSplitPolicy` 会按本机同表 Region 数量动态放大阈值。两种策略都意味着第一次分裂远早于 10GB，表会在数据量还不大时就开始铺开。

分裂点不按行数取中位数，而是从最大 StoreFile 的块索引中点附近选一个 RowKey。分裂本身不复制数据：子 Region 生成 Reference 文件指向父 HFile 的上半段或下半段，等后台 compaction 重写这些文件后子 Region 才真正独立，在此之前它不能再分裂。

分裂期间 Region 在 `hbase:meta` 里处于 SPLITTING 等过渡状态，落到它上面的请求会收到 `NotServingRegionException`，客户端重试即可。

默认单 Region 起步对写入并不友好，生产表通常在建表时做预分区：按 RowKey 前缀分布生成 `splitKeys`，一次建出多个 Region。切分点要和盐值设计对齐。盐值是两位十六进制时，按 `00-0f`、`10-1f` 一直到 `f0-ff` 划成 16 段；切分边界需要对应盐值范围，不能随意切成 10 份。

## RowKey 设计原则

时间戳、自增 ID、订单号这类单调递增的前缀会让写入一直落在 RowKey 范围最末端的一个 Region。常用做法是加盐或者哈希前缀，例如取 `md5(userId)` 的前两位十六进制作为 salt，把写入打散到多个 Region。代价是失去全局按时间顺序扫描的能力：查询必须带上盐值前缀，或者对每个盐值分别扫描再合并结果。

长度同样需要控制。RowKey 会出现在每个单元格的 key 里，也会被每一级索引重复引用，过长的 RowKey 会放大存储和缓存占用。能用二进制定长编码就不要拼长字符串，比如时间戳用 8 字节 long、店铺 ID 用 4 字节 int；确实要用字符串，也应保持定长，避免前缀比较时出现长度歧义。

字段顺序跟查询模式走。RowKey 靠前的字段决定范围扫描的效率。查询“某用户最近 N 天的事件”时，可以设计成 `salt + userId + reverseTimestamp + orderId`，同一用户的记录在物理上连续，时间用 `Long.MAX_VALUE - ts` 反转后变成倒序。

盐值由 userId 计算得出，查询时先算出盐值就能直接用前缀扫描；如果查询需要跨所有用户按时间范围扫描，就得对每个盐桶分别发起扫描再合并，代价明显上升，这一点在设计时就要接受。

热点不只出现在写入侧。某个大客户 ID 可能被高频查询，除了把盐值作为前缀，也可以把热点 key 拆成多个带后缀的行，比如 `shopA#0` 到 `shopA#3`，写入和读取时按后缀分散，查询时并发读多个后缀再合并。读写复杂度都会上升，只适合确有热点的大 key。

列族一般控制在 1 到 3 个。每个列族有独立的 MemStore、刷写和 compaction，列族越多，小文件、写放大和读放大的压力越大；同一个列族里的列共享 TTL、版本数和压缩策略，只有生命周期或访问模式确实一致的列才应该放在一起。

```java
Connection conn = ConnectionFactory.createConnection(conf);
Admin admin = conn.getAdmin();

// salt 取 md5(userId) 的前两位十六进制，共 256 个取值；
// 每 16 个盐值一段，切成 16 个 Region：00-0f、10-1f ... f0-ff
byte[][] splitKeys = new byte[15][];
for (int i = 1; i < 16; i++) {
    splitKeys[i - 1] = Bytes.toBytes(String.format("%02x", i * 16));
}

TableDescriptor desc = TableDescriptorBuilder
    .newBuilder(TableName.valueOf("order_event"))
    .setColumnFamily(ColumnFamilyDescriptorBuilder
        .newBuilder(Bytes.toBytes("cf"))
        .setMaxVersions(3)
        .setTimeToLive(86400 * 30)           // 30 天
        .setBloomFilterType(BloomType.ROW)
        .build())
    .build();
admin.createTable(desc, splitKeys);

// RowKey = salt + userId + 反转时间戳 + orderId
// md5Hex 表示对 userId 做 MD5 后取十六进制字符串
String salt = md5Hex(userId).substring(0, 2);
String rowKey = salt + "|" + userId + "|"
    + String.format("%016x", Long.MAX_VALUE - ts) + "|" + orderId;
Put put = new Put(Bytes.toBytes(rowKey));
put.addColumn(Bytes.toBytes("cf"), Bytes.toBytes("amount"), Bytes.toBytes(amount));
table.put(put);
```

## Scan 的范围限制与写入端配置

Get 用 RowKey 点查，Scan 必须限制范围。不带 `startRow/stopRow` 或 `limit` 的 Scan 会扫全表。`setCaching` 控制每次 RPC 取回的行数，太小会让 RPC 次数暴增，太大则占用 RegionServer 内存；`setBatch` 限制每行返回的列数，适合列很多的宽行。时间范围扫描可以直接利用反转时间戳的定长编码：

```java
String prefix = salt + "|" + userId + "|";
long cutoff = now - 7L * 24 * 3600 * 1000;   // 最近 7 天
Scan scan = new Scan()
    .withStartRow(Bytes.toBytes(prefix + String.format("%016x", Long.MAX_VALUE - now)))
    // 反转时间戳随 ts 减小而增大，stopRow 取裁剪点之后的下一个值
    .withStopRow(Bytes.toBytes(prefix + String.format("%016x", Long.MAX_VALUE - cutoff + 1)));
scan.setCaching(200);   // 每次 RPC 取回的行数
scan.setBatch(50);      // 宽行场景限制每行返回的列数
ResultScanner scanner = table.getScanner(scan);
```

冷热数据策略在建表时就要定好。TTL 和 `maxVersions` 明确设置，避免一行数据无限积累版本；修改列族的 TTL 只影响后续 compaction 重写的数据，不会立刻清理已有 HFile。

major compaction 会放大 IO。生产上通常关闭自动 major（`hbase.hregion.majorcompaction=0`），改在业务低峰按 Region 手动触发；压缩算法优先选 SNAPPY/LZ4 这类偏重速度的编码，同时根据负载调整 compaction 线程数。

批量写入用 `BufferedMutator`。高吞吐写入不要每行一个同步 `Put`，用 `BufferedMutator` 或批量 `put`，调整 `hbase.client.write.buffer`（默认 2MB 左右）和重试策略；Region 分裂、迁移时出现 `NotServingRegionException` 属于正常现象，客户端需要退避重试。

HBase 的写入上限取决于数据在 Region 间和机器间的均匀程度，RowKey 是唯一能在写入前决定分布的地方。建表后可以到 `hbase:meta` 核对各 Region 对应的 RegionServer，再用实际写入的前缀分布检查预分区切分点是否对齐，减少上线后调整 split policy 的需要。

## 参考文档

- [Apache HBase 2.2 Reference Guide — RowKey Design](https://hbase.apache.org/2.2/book.html#rowkey.design)
- [Apache HBase 2.2 Reference Guide — Region Splits](https://hbase.apache.org/2.2/book.html#arch.region.splits)
- [Apache HBase 2.2 Reference Guide — Compaction](https://hbase.apache.org/2.2/book.html#compaction)
- [Apache HBase — RegionServer Sizing Rules of Thumb](https://hbase.apache.org/docs/regionserver-sizing/)
- [Apache HBase Region Splitting and Merging (Cloudera Blog)](https://www.cloudera.com/blog/technical/apache-hbase-region-splitting-and-merging.html)
