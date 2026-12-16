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

一次机房断电恢复后，Redis 里缓存数据没了一大半，业务倒没直接挂，但数据库瞬间被回源流量打了进去。查配置发现实例只配了默认的 RDB 快照，规则是 900 秒内至少 1 次修改才保存——断电前最后十几分钟写入的会话和计数器全部丢了。很多人把 Redis 当缓存，觉得丢了就丢了，但实际使用中总会有一些“丢了会疼”的数据。

<!-- more -->

## RDB 快照：紧凑、恢复快，但有丢数据窗口

RDB 是某一时刻全量数据的二进制快照。`SAVE` 在主线程执行，会阻塞所有请求；生产里用的是 `BGSAVE`，父进程 fork 出一个子进程，由子进程把内存页写成文件。fork 本身需要复制页表，内存越大越慢；之后依赖操作系统的写时复制（COW），父进程修改的页面会被复制一份，如果期间写入非常频繁，最坏情况下内存占用可能接近翻倍，需要预留空间。

```conf
# redis.conf 示例
save 900 1      # 900 秒内至少 1 次修改
save 300 10
save 60 10000
dbfilename dump.rdb
dir /var/lib/redis
stop-writes-on-bgsave-error yes
rdbcompression yes
```

RDB 的优点是文件紧凑、适合做备份和主从全量同步，加载时直接读内存，比 AOF 快得多。缺点是两次快照之间的数据全在内存里，宕机就丢；而且 `save` 规则是按“时间窗口内变更次数”触发，实际丢失窗口往往远大于直觉里的那个秒数。很多人装完 Redis 就没改过默认配置，直到断电那一刻才注意到这件事。

## AOF 追加日志：接近实时，但有性能和膨胀代价

AOF 把每个写命令追加到日志文件里，重启时重放命令恢复数据。`appendfsync` 有三种策略：`always` 每条命令都 fsync，最安全但性能最差；`everysec` 每秒 fsync 一次，通常是推荐默认值，宕机最多丢约一秒数据（如果磁盘或 IO 卡住，丢得会更多）；`no` 完全交给操作系统刷盘，性能最好但不可控。

```conf
appendonly yes
appendfilename "appendonly.aof"
appendfsync everysec
no-appendfsync-on-rewrite no
auto-aof-rewrite-percentage 100
auto-aof-rewrite-min-size 64mb
```

AOF 文件会不断变大，Redis 用 `BGREWRITEAOF` 重写：fork 子进程根据当前内存数据生成一份“等价的最小命令集”。重写期间主进程还在接收写命令，这些新命令会同时写入 AOF buffer 和重写缓冲区，等子进程写完后再把增量追加到新文件末尾，最后原子替换旧文件，因此重写过程中不会丢数据。重写的 fork 代价和 RDB 类似，所以自动重写的触发比例和最小体积不要设得太激进。

## 混合持久化：两个都要，取长补短

Redis 4.0 引入了混合持久化（Redis 5.0 起 `aof-use-rdb-preamble` 默认开启）。开启后，AOF 重写生成的新文件前半段是 RDB 格式的全量快照，后半段是重写期间的增量命令。重启加载时，先快速读 RDB 部分，再重放后面少量命令，兼顾了 RDB 的加载速度和 AOF 的数据完整性。

```conf
aof-use-rdb-preamble yes
```

要注意混合持久化的 AOF 文件不再是纯文本命令历史，旧的 Redis 版本（4.0 之前）无法直接加载，降级前需要用 `BGREWRITEAOF` 并关闭该选项生成纯 AOF，或者用工具转换。另外 AOF 文件损坏时，Redis 可以用 `redis-check-aof --fix` 截断尾部不完整命令，配置 `aof-load-truncated yes` 可以在启动时自动截断，但这也意味着尾部记录会丢失。

## 持久化不等于数据安全

即使是 `appendfsync always`，也挡不住磁盘损坏、误删文件、错误的 `FLUSHALL`。持久化解决的是进程或机器重启后的恢复，备份需要把 RDB 定期拷到另一处并验证可恢复，主从复制解决的是可用性而不是备份。

主从模式下，Redis 复制是异步的：主节点写完就返回客户端，数据还没到从节点时主节点宕机，切换到从节点就可能丢掉这部分写入。所以需要强一致的数据不应该放在 Redis 里，或者业务层面要能接受回退。另一个常见误区是主从都开了持久化就万无一失——如果主从同时断电，两份文件都有可能落后于最后写入的客户端。

## 观察与排查

`INFO persistence` 里的几个指标足够判断持久化是否健康：`rdb_last_bgsave_status` 是否为 ok、`aof_last_bgrewrite_status`、`aof_last_write_status`、`aof_rewrite_in_progress`、`rdb_last_save_time`。如果监控里发现周期性延迟尖刺，先看是不是 fork 引起：`INFO stats` 的 `latest_fork_usec` 能给出最近一次 fork 的耗时，大内存实例上 fork 几百毫秒并不罕见。延迟敏感的服务可以把持久化文件放在独立磁盘，或者在从节点执行重写，避免影响主节点。

前面提到的断电丢数据，最后的处理方式是：纯缓存继续只用 RDB 并在业务层允许回源；会话、计数器这类不能整批丢的，开启 AOF everysec 加混合持久化，同时把 Redis 当作“可丢失最近一秒”的组件设计，关键数据在数据库里留一份。搞清楚每种模式的最坏情况丢多少，比背配置项重要。
