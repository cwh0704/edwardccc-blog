---
title: "分布式 ID：雪花算法与时钟回拨"
date: 2020-10-07 12:33:00
description: "拆解 Snowflake 的 64 位布局与每毫秒序列上限，给出 Java 实现和时钟回拨的几种处理策略，并对比号段模式与 UUID 在分库分表与容器化部署下的取舍。"
categories:
  - 架构与分布式
tags:
  - 分布式 ID
  - 雪花算法
cover: /img/covers/snowflake-distributed-id-clock-drift.svg
---

Snowflake 的位布局只有几行位移运算，容易出事的地方却在序列号上限、workerId 分配和时钟。按 12 位序列号计算，单个节点每毫秒最多生成 4096 个 ID；如果一个毫秒内突发 5000 次取号，后 900 多个只能等到下一毫秒，接口延迟会出现明显尖刺。

更隐蔽的错误是序列号用完后没有正确处理进位：`sequence` 从 4095 再加 1 变成 4096，按位或时会污染 workerId 的低位，表面上看还能返回数字，实际上可能和相邻 worker 生成的 ID 重复。

<!-- more -->

## 64 位里每一段放什么

标准 Snowflake 把 64 位 `long` 切成四段：最高 1 位符号位固定为 0，保证 ID 是正数；接着 41 位是相对某个起始时间（epoch）的毫秒差；10 位是 workerId，最多 1024 个节点；最低 12 位是同一毫秒内的序列号，每个节点每毫秒最多 4096 个。

41 位毫秒大约能用 69 年，所以 epoch 不能随手用 1970 年，通常选一个上线年份的起点，例如 `2020-01-01 00:00:00 UTC` 对应 `1577836800000L`，上线后就不能再改，否则新旧 ID 会撞车。

这种结构有两个实际好处：ID 是 8 字节整数，比 36 位字符串短，索引占用小；高位是时间，整体随时间递增，插入 MySQL InnoDB 时基本落在聚簇索引右侧，页分裂比随机 UUID 少得多。但“递增”有边界：只有同一个 workerId 且本地时钟不倒退时才严格递增，不同节点之间存在时钟偏差，不能把 ID 当作精确的创建时间使用，审计和计费还是应该单独存 `created_at`。

单节点理论容量为每秒 409.6 万个，实际吞吐还受同步锁、系统时钟精度和下游处理能力限制。几百个并发请求下可能出现锁竞争，应通过实际负载评估等待时间，不能按理论值规划容量。12 位序列号限定了单毫秒的序列取值范围，并不保证每毫秒 4096 次突发请求的处理能力；超限时仍需等待下一毫秒。

```java
public class SnowflakeIdGenerator {
    private static final long EPOCH = 1577836800000L;         // 2020-01-01 UTC，示例
    private static final long WORKER_BITS = 10L, SEQ_BITS = 12L;
    private static final long MAX_SEQ = ~(-1L << SEQ_BITS);   // 4095
    private final long workerId;
    private long lastTimestamp = -1L, sequence = 0L;
    public SnowflakeIdGenerator(long workerId) {
        if (workerId < 0 || workerId > ~(-1L << WORKER_BITS))
            throw new IllegalArgumentException("workerId out of range: " + workerId);
        this.workerId = workerId;
    }

    public synchronized long nextId() {
        long now = System.currentTimeMillis();
        if (now < lastTimestamp) {                            // 时钟回拨
            long offset = lastTimestamp - now;
            if (offset > 5) throw new IllegalStateException("clock moved backwards: " + offset + "ms");
            while ((now = System.currentTimeMillis()) < lastTimestamp) { }  // 小回拨等待
        }
        if (now == lastTimestamp) {
            sequence = (sequence + 1) & MAX_SEQ;
            if (sequence == 0)                                // 本毫秒 4096 个用完，等下一毫秒
                while ((now = System.currentTimeMillis()) <= lastTimestamp) { }
        } else {
            sequence = 0L;
        }
        lastTimestamp = now;
        return ((now - EPOCH) << (WORKER_BITS + SEQ_BITS)) | (workerId << SEQ_BITS) | sequence;
    }
}
```

另一个容易忽略的坑在接口序列化。64 位 `long` 最大超过 JavaScript 的 `Number.MAX_SAFE_INTEGER`（2 的 53 次方），前端解析 JSON 时末位会被悄悄改掉，两个不同 ID 变成同一个。

解决办法是统一把 ID 以字符串返回，例如 Jackson 字段加 `@JsonSerialize(using = ToStringSerializer.class)`，或者在全局配置里把长整型输出成字符串；数据库列也要用 `BIGINT`，别用 `INT`。

## workerId 租约与时钟回拨

workerId 分配在多机部署时比算法本身麻烦。把 10 位拆成 5 位机房加 5 位机器，或者全部当机器号，都可以，目标只有一个：同一时刻不会有两个存活实例拿到同一个号。静态写在配置文件里的做法在虚拟机时代勉强可用，到了容器和滚动发布就很危险：旧 Pod 还没退出、新 Pod 已经启动，如果镜像里配置了相同的 workerId，两边会同时发号。更稳妥的是启动时向注册中心（如 ZooKeeper 临时顺序节点）或数据库租约申请一个空闲号，退出或心跳超时后释放。

数据库租约方案里，单条 `UPDATE` 只能抢已经存在的行，首次启动得先插入占位，再尝试更新。条件里必须带上过期时间和 owner，续期也要校验 owner，避免租约过期被别人抢走后旧实例还把别人的租约续上：

```sql
CREATE TABLE worker_lease (
  worker_id INT PRIMARY KEY,
  owner VARCHAR(64) NOT NULL,
  expire_at DATETIME NOT NULL
) ENGINE=InnoDB;

-- 启动时先占位（已存在则忽略），再尝试抢占过期租约
INSERT IGNORE INTO worker_lease(worker_id, owner, expire_at)
VALUES (3, '10.0.0.15', DATE_ADD(NOW(), INTERVAL 30 SECOND));
-- INSERT 影响 1 行说明首次占位成功，可以直接继续

UPDATE worker_lease
SET owner = '10.0.0.15', expire_at = DATE_ADD(NOW(), INTERVAL 30 SECOND)
WHERE worker_id = 3 AND expire_at < NOW();
-- 若上面 INSERT 影响 0 行，这条 UPDATE 影响 1 行也表示拿到过期租约
-- 运行期间每 10 秒续期一次，必须校验 owner：
-- UPDATE worker_lease SET expire_at = DATE_ADD(NOW(), INTERVAL 30 SECOND)
-- WHERE worker_id = 3 AND owner = '10.0.0.15';
```

这里的 `owner` 最好用带启动随机数的实例标识，不要用主机 IP，避免同一台机器混跑多个进程或快速重启时互相覆盖；租约时长也要明显大于续期间隔，给网络抖动留出余量。

租约只能降低冲突概率，不能当成绝对互斥。实例如果发生长时间 Full GC 或网络分区，租约过期后可能还在用旧 workerId 发号，所以更严格的做法是靠持久化的最近发号时间做启动校验，或者在 ID 里带一个租约版本号并在下游做校验。时钟回拨的来源同样很杂：NTP 校正可能让时钟向后跳，虚拟化宿主机挂起恢复、迁移，甚至闰秒处理不当都会造成。常见处理方式各有代价：

1. **小回拨自旋等待**：回拨几毫秒就等时钟追上，实现简单，但请求线程会被阻塞，回拨期间取号接口延迟上升；如果回拨发生在持锁期间，所有并发请求一起等。

2. **大回拨直接抛错**：让调用方重试或返回失败，保证绝不生成重复 ID。这要求上游有重试和告警，否则会变成线上故障。

3. **逻辑时钟**：`lastTimestamp = max(now, lastTimestamp)`，物理时钟倒退时继续用逻辑时间递增，ID 始终唯一且递增，但生成的时间戳会领先真实时间，恢复期间跨节点排序和“按时间范围查 ID”都会失真，需要限制最大漂移并及时告警。

4. **重启时校验上次发号时间**：将 workerId 租约与最近一次发号时间持久化，实例重启时比较本地时钟与记录值；时钟落后时放弃原 workerId 并重新申请，避免继续使用尚未追平时间的编号。

5. **切换备用 workerId**：实例预先申请主备两个 workerId，发现回拨时切到备用号继续发号，等原号对应的最后时间戳追上来再切回；代价是同时占用的 workerId 数量翻倍，且要保证备用号没有被别人使用。

没有一种策略能同时做到“任意回拨下都可用”和“严格贴合物理时间”。如果业务只要求唯一和大致趋势，逻辑时钟加告警就够了；如果要求 ID 与时间强相关，大回拨时宁可报错。上线前把 NTP 配置成平滑调整（slew），避免大步跳变，并监控机器时钟偏移，很多“诡异重复 ID”在时钟监控上都能提前看到苗头。

## 号段模式与 UUID：什么时候不用 Snowflake

如果不想被时钟和 workerId 缠住，号段模式是更朴素的选择。数据库维护一张分配表，应用每次用一条原子 SQL 领一批 ID 到内存，用完再领下一段：

```sql
CREATE TABLE id_alloc (
  biz_tag VARCHAR(64) NOT NULL,
  max_id BIGINT NOT NULL DEFAULT 0,
  step INT NOT NULL DEFAULT 1000,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (biz_tag)
) ENGINE=InnoDB;

-- 同一连接内执行：LAST_INSERT_ID(expr) 把新上限记录到会话变量
UPDATE id_alloc SET max_id = LAST_INSERT_ID(max_id + step) WHERE biz_tag = 'order';
SELECT LAST_INSERT_ID() AS max_id;
```

应用拿到 `[新上限 - step + 1, 新上限]` 的窗口后在本地用 `AtomicLong` 发号，基本没有锁竞争；在剩余 20% 时异步预取下一段，数据库短暂不可用也能靠内存余量撑一会儿。步长是权衡：步长小，访问数据库频繁；步长大，实例重启浪费的号段和 ID 空洞更大。号段模式完全不依赖业务机时钟，ID 全局大致递增（按号段分配顺序），代价是依赖数据库、需要双缓冲和重试逻辑，ID 不直接携带时间信息。

UUID 则站在另一端：128 位、本地生成、不需要协调，做请求 ID、幂等 token 很合适；但随机 UUID 完全没有顺序，作为 MySQL 主键会造成大量随机页分裂，字符串形式也更占空间。真要用在索引上，至少存成 `BINARY(16)`，并评估写入模式。

MySQL 8 提供了 `UUID_TO_BIN(uuid, 1)`，对 UUIDv1 这类带时间信息的值重新排列字节顺序，能让索引写入局部有序一些，但它仍然比 8 字节整型宽，也解决不了 UUIDv1 里 MAC 地址和时钟精度的问题。

选择时可以先看业务约束：交易、订单这类需要 8 字节数字、时间有序且写入量大的主键，用 Snowflake，但要先把 workerId 租约、回拨策略和前后端序列化方案想清楚；不想维护时钟逻辑、数据库可靠且能接受空洞，用号段模式；对外标识或不参与聚簇索引的字段，用 UUID 即可。别把算法里没承诺的性质当成默认保障，比如跨节点单调、绝对不重复、每毫秒固定吞吐。

## 参考文档

- [ZooKeeper Programmer's Guide — Sequence Nodes: Unique Naming](https://zookeeper.apache.org/doc/r3.6.2/zookeeperProgrammers.html#Sequence+Nodes+--+Unique+Naming)
- [RFC 4122 — A Universally Unique IDentifier (UUID) URN Namespace](https://www.rfc-editor.org/rfc/rfc4122.html)
- [Leaf——美团点评分布式ID生成系统](https://tech.meituan.com/2017/04/21/mt-leaf.html)
- [伴鱼全局 ID 生成服务实践](https://tech.ipalfish.com/blog/2020/08/09/id_gen/)
- [Ticket Servers: Distributed Unique Primary Keys on the Cheap](https://code.flickr.net/2010/02/08/ticket-servers-distributed-unique-primary-keys-on-the-cheap/)
