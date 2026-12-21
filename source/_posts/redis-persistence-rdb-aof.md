---
title: "Redis 持久化：RDB 与 AOF 的取舍"
date: 2019-06-14 20:45:00
description: "对比 Redis 的 RDB 快照与 AOF 追加日志在数据丢失窗口、fork 代价和恢复速度上的差异，说明 AOF 重写与混合持久化的机制，以及持久化与备份、主从复制的边界和排查指标。"
categories:
  - 数据与存储
tags:
  - Redis
  - 持久化
cover: /img/covers/redis-persistence-rdb-aof.svg
---

机房断电恢复后，Redis 里的缓存和计数器少了一大半，业务本身没挂，数据库却被瞬间涌入的回源请求打了进去。检查配置发现实例只启用了默认的 RDB 快照，规则是 900 秒内至少 1 次修改才保存，断电前最后十几分钟的会话和计数全部丢失。把 Redis 当纯缓存时这种丢失可以接受，但总有一些“丢了会疼”的数据，需要先弄清每种持久化到底能丢多少。

<!-- more -->

## RDB 快照：紧凑、恢复快，但有丢数据窗口

RDB 是某一时刻全量数据的二进制快照。`SAVE` 在主线程执行，会阻塞所有客户端请求；生产里用的是 `BGSAVE`，父进程 `fork` 出一个子进程，由子进程把内存页写成文件。fork 本身要复制页表，内存越大越慢；之后依靠操作系统的写时复制（COW），父进程修改的页面会被复制一份，写入非常频繁时，最坏情况内存占用可能接近翻倍，需要预留空间。Linux 上还会建议把 `vm.overcommit_memory` 设为 1，避免 fork 时因内存预留策略失败，同时关闭透明大页（THP）以减少 COW 带来的延迟抖动。

```conf
# redis.conf 片段
save 900 1          # 900 秒内至少 1 次修改
save 300 10
save 60 10000
dbfilename dump.rdb
dir /var/lib/redis
stop-writes-on-bgsave-error yes
rdbcompression yes
rdbchecksum yes
rdb-save-incremental-fsync yes
```

默认的三条 `save` 规则只在满足条件时触发快照，两次快照之间的数据全在内存里，宕机就丢；触发时机取决于修改次数，实际丢失窗口经常远大于直觉里的那个秒数。`stop-writes-on-bgsave-error yes` 表示后台保存失败时拒绝写入，好处是问题不会被掩盖，坏处是磁盘满或权限错误会直接让写入方报错，需要配合监控。

RDB 的优点是文件紧凑、适合做备份和主从全量同步，加载时直接按格式读入内存，比重放 AOF 命令快得多。`rdb-save-incremental-fsync yes` 会让子进程每写出约 32 MB 就 fsync 一次，避免最后一次性刷盘造成明显延迟尖刺。

## AOF：fsync 策略、重写与混合持久化

AOF 把每个写命令追加到日志文件，重启时按顺序重放恢复数据。`appendfsync` 有三种策略：`always` 每条命令都 fsync，最安全但吞吐最差；`everysec` 每秒 fsync 一次，是开启 AOF 时的默认值，正常情况下宕机最多丢约一秒的写入；`no` 完全交给操作系统决定何时刷盘，性能最好但丢失窗口不可控。`everysec` 也不是绝对的一秒，如果后台 fsync 被磁盘拖慢，主线程写缓冲会堆积，`INFO persistence` 里的 `aof_delayed_fsync` 会累加，这时实际丢失量可能更大。

```conf
appendonly yes
appendfilename "appendonly.aof"
appendfsync everysec
no-appendfsync-on-rewrite no
auto-aof-rewrite-percentage 100
auto-aof-rewrite-min-size 64mb
aof-load-truncated yes
```

AOF 文件会不断变大，Redis 通过 `BGREWRITEAOF` 重写：fork 子进程根据当前内存数据生成一份“等价的最小命令集”，而不是解析旧文件。重写期间主进程继续接收写命令，这些命令会同时追加到原来的 AOF 和重写缓冲区（rewrite buffer）；子进程写完新文件后，父进程把增量缓冲区追加到新文件末尾，再原子重命名替换旧文件，所以重写过程本身不丢已确认的写入。代价是重写期间缓冲区占用内存，如果写入速度超过子进程生成快照的速度，缓冲区会持续膨胀，可以通过 `aof_rewrite_buffer_length` 观察。fork 的 COW 内存代价同样存在，自动重写的触发比例和最小体积不要设得太激进。

`no-appendfsync-on-rewrite` 是个常被讨论的开关：设为 `yes` 后，重写期间主线程不做 fsync，能减少磁盘争抢和写入延迟尖刺，但重写窗口内宕机可能丢掉远超一秒的数据；磁盘充裕、对延迟敏感时可以在评估后使用，数据敏感场景保持默认的 `no`。

## 混合持久化：RDB 头加 AOF 尾

Redis 4.0 引入了混合持久化（`aof-use-rdb-preamble`，4.0 默认关闭，5.0 起默认开启）。开启后，AOF 重写生成的新文件前半段是 RDB 格式的全量快照，后半段是重写期间累积的增量命令，文件以 `REDIS` 开头，加载时能识别出版本格式。重启时先快速加载 RDB 部分，再重放后面少量命令，兼顾了 RDB 的恢复速度和 AOF 的完整性。

```conf
aof-use-rdb-preamble yes
```

代价是混合格式的 AOF 不再是可直接阅读的纯文本命令历史，Redis 4.0 之前的版本也无法加载。需要降级时，先关闭 `aof-use-rdb-preamble` 并执行一次 `BGREWRITEAOF` 生成纯 AOF，或者用工具转换。AOF 尾部如果写了一半进程崩溃，`aof-load-truncated yes` 会在启动时自动截断不完整的最后一条命令，尾部那条未写完的记录会丢失；也可以手动用 `redis-check-aof --fix` 修复。

## 持久化不等于数据安全

即使 `appendfsync always`，也挡不住磁盘损坏、误删文件、错误的 `FLUSHALL` 或运维误操作。持久化解决的是进程或机器重启后的恢复；备份需要把 RDB 定期拷到另一处存储并验证能恢复，主从复制解决的是可用性而不是备份。

主从模式下 Redis 复制是异步的：主节点写完内存就返回客户端，数据还没到从节点时主节点宕机，切换到从节点就可能丢掉这部分写入。`WAIT numreplicas timeout` 可以同步等待指定数量的从节点确认，缩小丢失窗口，但不改变持久化本身的性质；`min-replicas-to-write` 和 `min-replicas-max-lag` 可以在从节点太少或落后太多时直接拒绝写入，避免主节点独自写入后整体丢失。另一个常见误区是主从都开了持久化就万无一失：如果主从同时断电，两份文件都可能落后于最后一次写入。

## 用 INFO persistence 看状态

`INFO persistence` 里几个指标就能大致判断持久化是否健康：

- `rdb_last_bgsave_status`、`aof_last_bgrewrite_status`、`aof_last_write_status` 是否为 `ok`。
- `rdb_last_bgsave_time_sec`、`aof_rewrite_in_progress`、`aof_rewrite_scheduled` 看保存是否卡住。
- `rdb_last_cow_size`、`aof_last_cow_size` 看最近一次 fork 期间被复制的内存量。
- `rdb_last_save_time` 判断距离上次成功快照多久。
- `aof_current_size` 与 `aof_base_size` 的比例，判断重写是否正常触发。

如果监控里发现周期性延迟尖刺，先看是不是 fork 引起：`INFO stats` 的 `latest_fork_usec` 给出最近一次 fork 的耗时，大内存实例上 fork 几百毫秒甚至更久都不罕见。延迟敏感的服务可以把持久化文件放到独立磁盘，或者在从节点执行重写，避免影响主节点。必要的数据应在数据库留一份源数据，把 Redis 当作“最多丢最近一秒”的组件来设计：纯缓存继续只用 RDB 并允许回源，会话、计数器这类不能整批丢的开启 AOF `everysec` 加混合持久化，并定期演练从备份文件恢复。

## 参考文档

- [Redis Docs — Redis persistence](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/)
- [Redis Docs — BGREWRITEAOF](https://redis.io/docs/latest/commands/bgrewriteaof/)
- [Redis Docs — BGSAVE](https://redis.io/docs/latest/commands/bgsave/)
- [Redis Docs — WAIT](https://redis.io/docs/latest/commands/wait/)
- [Redis persistence demystified](https://antirez.com/news/476)
