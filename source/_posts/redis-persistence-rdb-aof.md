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

重启后少了最近写入的值，可能来自快照间隔、日志未刷盘，也可能来自恢复时加载了错误文件。持久化选型应先定义允许丢失哪些数据，再核对文件生成、写入确认和恢复路径。一次隔离进程崩溃实验，可以验证快照与追加日志的差别，但不能证明断电或磁盘损坏时的数据安全。

<!-- more -->

## 快照保存的是某一时刻的数据

快照保存全量数据，后台保存通过派生子进程写文件，前台保存则阻塞命令执行。后台方式仍需要复制页表，派生过程会产生暂停；之后父进程修改共享页面触发写时复制。写入越密集、保存越久，额外内存越多，不能只按数据集大小预留容量。

自动规则同时要求时间与修改次数满足条件，默认包含九百秒一次修改、三百秒十次修改和六十秒一万次修改。它们不是严格周期调度，保存耗时与失败还会扩大最后成功快照到故障之间的距离。恢复窗口应按最近成功文件计算，不能简单把最短规则当成丢失上限。

### 保存成功与允许继续写入

后台保存失败时，默认配置会在启用快照规则的条件下拒绝写入。磁盘满、目录权限错误和派生失败都应触发告警，临时关闭拒写只能恢复可用性，不能恢复持久化。需要明确此时新增数据的风险，并尽快恢复保存，再确认新文件已经可加载。

快照文件较紧凑，适合独立备份和批量恢复。加载速度仍取决于对象数量、编码和磁盘，不应直接宣称固定快于所有日志。频繁创建大快照还会争抢磁盘带宽，容量与保存时间应分别监控；备份需要复制已经完成的文件，不能抓取仍在生成的临时文件。

## 追加日志与重写的确认边界

追加日志记录修改命令，重启时重放。每次同步策略在命令返回前推进刷盘，每秒同步通常缩小丢失窗口，但磁盘延迟会让实际窗口变大；交给操作系统同步则没有可控的短窗口。开启追加日志不等于使用最强策略，配置值和磁盘行为都需要检查。

| 模式 | 持久化对象 | 可恢复边界 | 主要代价 |
| --- | --- | --- | --- |
| RDB | 完成的全量快照 | 快照之后的写入可能丢失 | 派生与写时复制 |
| AOF always | 每次推进同步的日志 | 仍受磁盘与硬件故障影响 | 写入同步延迟 |
| AOF everysec | 周期同步的日志 | 正常约一秒，阻塞时可能扩大 | 后台同步与缓冲 |
| 混合 AOF | 快照前缀与增量尾部 | 与所选同步策略相关 | 重写与增量缓冲 |

重写根据内存中的当前数据生成等价表示，并非逐行压缩旧日志。子进程生成新文件期间，父进程继续写旧日志并保存增量，结束时追加增量并替换文件。父进程的增量缓冲和写时复制都占内存，持续写入会让重写的资源需求高于静态数据集。

五点零默认开启快照前缀的混合日志，文件前部为快照，尾部为增量命令。它改变恢复方式，不改变同步策略。重写期间关闭同步可能降低磁盘争抢，也会扩大故障丢失窗口；敏感数据不应只为了削减一次延迟尖刺就关闭同步。

## 在临时实例中比较崩溃恢复

实验使用 Redis 五点零点五，两个临时子目录分别保存快照和追加日志。只监听本地套接字，不接触其他服务。快照完成后再改值，强制终止本脚本启动的进程；追加日志使用每次同步，并检查重写前缀，再执行同样的终止与恢复。

```bash
set -eu
work=$(mktemp -d /tmp/redis-durability-lab.XXXXXX)
mkdir "$work/rdb" "$work/aof"
cleanup() {
  redis-cli -s "$work/redis.sock" shutdown nosave >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
r() { redis-cli --raw -s "$work/redis.sock" "$@"; }
start() {
  redis-server --port 0 --unixsocket "$work/redis.sock" --unixsocketperm 700 \
    --save "" --appendonly "$1" --appendfsync always --aof-use-rdb-preamble yes \
    --dir "$2" --dbfilename dump.rdb --appendfilename appendonly.aof \
    --daemonize yes --pidfile "$work/redis.pid" --logfile "$work/redis.log"
  for attempt in $(seq 1 50); do
    if r PING >/dev/null 2>&1; then return; fi
    sleep 0.05
  done
  return 1
}
wait_save() {
  for attempt in $(seq 1 100); do
    info=$(r INFO persistence | tr -d '\r')
    if printf '%s\n' "$info" | grep -q "^$1:0$" && \
       printf '%s\n' "$info" | grep -q "^$2:ok$"; then return; fi
    sleep 0.05
  done
  return 1
}
crash() {
  IFS= read -r pid < "$work/redis.pid"
  kill -9 "$pid"
}
start no "$work/rdb"
r SET lab:value before-rdb >/dev/null
r BGSAVE >/dev/null
wait_save rdb_bgsave_in_progress rdb_last_bgsave_status
r SET lab:value after-rdb >/dev/null
crash
start no "$work/rdb"
printf 'rdb_recovered=%s\n' "$(r GET lab:value)"
r SHUTDOWN NOSAVE
start yes "$work/aof"
r SET lab:value before-aof >/dev/null
r BGREWRITEAOF >/dev/null
wait_save aof_rewrite_in_progress aof_last_bgrewrite_status
printf 'aof_header=%s\n' "$(dd if="$work/aof/appendonly.aof" bs=1 count=5 2>/dev/null)"
r SET lab:value after-aof >/dev/null
crash
start yes "$work/aof"
printf 'aof_recovered=%s\n' "$(r GET lab:value)"
```

本地测试环境实际输出为：

```text
rdb_recovered=before-rdb
aof_header=REDIS
aof_recovered=after-aof
```

快照恢复到保存时的旧值，混合日志恢复到追加后的新值。强制终止发生在命令确认之后，操作系统仍正常运行，验证范围限于该条件下的进程崩溃恢复。磁盘断电、每秒同步的丢失窗口和不同日志格式的加载速度均未测试。

同时启用快照和追加日志时，启动恢复优先使用追加日志，不能因为快照较新就假定会自动选择它。恢复演练应固定配置、目录和文件来源，保存两份文件的时间与校验信息。切换恢复来源可能改变数据时间点，需要在独立实例确认结果后再决定流量恢复。

持久化还包含过期信息，旧备份中的键可能在加载时已经到期。恢复后键数量变少不一定是文件损坏，应检查过期时间与恢复时钟；反过来，误改系统时间也可能改变有效数据范围。业务计数和会话需要按各自语义验证，不能只对比文件大小。

## 备份、复制与格式回退

持久化保留当前状态，误删或错误覆盖也会进入文件。备份需要独立保留历史版本并验证恢复，复制则会把错误操作传播到副本，不能替代备份。只保留一份最新文件，无法应对误操作后已经触发的新快照或日志重写。

异步复制存在主节点已确认、副本尚未取得的窗口。等待副本确认可以缩小部分窗口，却不保证副本已经完成磁盘同步，也不把异步系统变成强一致系统。主副本同时故障时，应分别确认可恢复文件的位置和时间，不能简单选择最后启动的节点作为正确来源。

### 降级需要先转换可加载文件

混合日志不能直接由不支持该格式的旧服务加载。回退前应保留原文件，在独立环境关闭快照前缀并完成重写，再验证目标版本可读。配置恢复与文件格式恢复是两件事，仅改配置后立即切换二进制，可能导致启动失败或加载错误来源。

追加日志尾部不完整时，允许截断加载可能丢弃最后的不完整命令；修复工具也会改变文件。应先复制原件，再在副本上检查与修复，记录截断位置和丢失范围。文件能加载只确认格式有效，还需抽样业务键、计数和过期时间，避免把语义损坏漏掉。

## 用状态指标建立恢复预算

保存和重写的最近状态、进行中标志、写入错误、当前文件大小与基准大小，分别反映成功、阻塞和增长。最近派生耗时与写时复制量可帮助定位周期性尖刺，但指标正常不代表备份可用。恢复演练需要真的加载文件，验证关键数据并记录可接受的恢复时间。

磁盘满时应先停止扩大风险的写入或重写，确认可用文件与剩余空间。临时移除拒写保护、删除日志和降低同步强度都可能改变恢复边界，应由明确的数据丢失预算驱动。恢复后重新验证保存状态，不能只看到客户端重新写入成功就结束排查。

纯缓存允许回源，也要限制重启后的集中未命中；无法重建的计数或会话，应保留可靠源数据或更严格持久化策略。选择快照、日志或混合格式，需要同时承担资源预留、文件备份、故障检测与恢复验证，单个配置开关无法覆盖这些责任。

## 参考文档

- [Redis Docs — Redis persistence](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/)
- [Redis Docs — BGREWRITEAOF](https://redis.io/docs/latest/commands/bgrewriteaof/)
- [Redis Docs — BGSAVE](https://redis.io/docs/latest/commands/bgsave/)
- [Redis Docs — WAIT](https://redis.io/docs/latest/commands/wait/)
- [Redis persistence demystified](https://antirez.com/news/476)
