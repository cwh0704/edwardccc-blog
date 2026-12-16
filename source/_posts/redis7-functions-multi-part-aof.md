---
title: "Redis 7 新特性：Functions 与 Multi-Part AOF"
date: 2023-04-08 16:38:00
description: "介绍 Redis 7 的 Functions 函数库、ACL 选择器与 Multi-Part AOF，演示函数加载、权限验证和持久化恢复流程，并梳理部署与升级边界。"
categories:
  - 数据与存储
tags:
  - Redis
  - 新特性
cover: /img/covers/redis7-functions-multi-part-aof.svg
---

用 Lua 做原子限流或复合操作时，老方案 `EVAL` 的痛点是脚本本身不持久化：应用每次发完整脚本费带宽，发 SHA 又要处理 `NOSCRIPT`；实例重启、主从切换或执行 `SCRIPT FLUSH` 后，客户端还得重新加载。Redis 7.0 引入的 Functions 把脚本变成有名字、能随数据一起持久化和复制的函数库。同一版本里，AOF 也从单文件拆成 base、incr 和 manifest 组成的 Multi-Part AOF，原有的备份脚本和排障习惯需要跟着调整。

<!-- more -->

## Functions：把脚本变成可部署的库

一个 Redis 函数库是一段以 `#!lua name=<库名>` 开头的 Lua 代码，通过 `redis.register_function` 注册函数。下面这个限流库把计数和过期时间放在一起，避免两次命令之间进程崩溃或客户端中断导致 key 永不过期：

```lua
#!lua name=ratelimit

local function allow(keys, args)
  local current = redis.call('INCR', keys[1])
  if current == 1 then
    redis.call('PEXPIRE', keys[1], tonumber(args[1]))
  end
  return current
end

local function peek(keys, args)
  return tonumber(redis.call('GET', keys[1]) or '0')
end

redis.register_function('allow', allow)
redis.register_function{
  function_name = 'peek',
  callback = peek,
  flags = { 'no-writes' }
}
```

加载和调用都通过新命令完成：

```bash
# 首次加载或替换已有库；FUNCTION LOAD 会把函数库注册到当前节点
redis-cli -h 127.0.0.1 -p 6379 FUNCTION LOAD REPLACE "$(cat ratelimit.lua)"

# 查看已注册函数库及其源码
redis-cli FUNCTION LIST WITHCODE

# FCALL <函数名> <key 数量> <key...> <arg...>
redis-cli FCALL allow 1 rate:user:42 60000
redis-cli FCALL_RO peek 1 rate:user:42
```

`FCALL_RO` 只能调用带 `no-writes` 标记的函数，否则会直接报错，这比 `EVAL_RO` 更清晰地把只读函数和写函数区分开。函数名在实例范围内是全局唯一的，不同库不能注册重名函数；调用方把参数个数写错时，服务端不会自动校验，函数内部必须自己检查 `keys[1]`、`args[1]` 是否存在并抛出可读错误。`FUNCTION DELETE` 删除整个库，`FUNCTION STATS` 可以看执行统计，排障时有用。

和 `EVAL` 相比，Functions 的关键差异是：脚本有名字，客户端调用 `FCALL` 不再需要维护 SHA 缓存，也不存在 `NOSCRIPT` 重试问题；函数库随 RDB/AOF 持久化并从主节点同步到副本，重启和主从切换后仍然存在；函数库是只读代码，调用时不能修改库定义，更容易审计和做版本管理。

不过 Functions 不是“把 `EVAL` 换皮”就结束了。Lua 沙箱里不能访问系统文件、网络和全局环境，函数访问的所有 key 必须通过回调的 `keys` 参数传入，以便集群模式下校验它们是否在同一个槽位；跨槽多 key 操作仍然需要 hash tag 或拆成多个函数调用。Redis Cluster 里 `FUNCTION LOAD` 只在当前节点生效并复制到它的副本，不会广播到其他主节点，发布脚本必须遍历每个主节点加载同一份库，否则请求路由到未加载的分片会报函数不存在。另外，Lua 函数执行期间会阻塞整个实例，循环次数和返回值大小都要控制，别在函数里遍历几十万元素。

## ACL 改进：选择器与权限演练

Redis 6 就有 ACL，但一个用户只有一套规则，经常出现“只读账号也需要某个写命令”时不得不放宽整个账号权限。Redis 7 增加了选择器（selector），同一个用户可以并列多组规则：根规则和选择器是并集关系，先检查根规则，再按添加顺序检查各选择器，只要根规则或任意一个选择器允许就放行。选择器一旦添加不能原地修改，只能 `clearselectors` 全部删掉重加，规划时要把命令和 key 写全。

```conf
# redis.conf 示例：读、写分开授权，并限制可发布的频道
user app on >replace-with-strong-password resetchannels +@pubsub &notify:session:* (+@read ~session:* ~cache:*) (+@write ~session:*)
```

这一行里根规则允许 `@pubsub` 类别命令并把可访问频道限制在 `notify:session:*`，两个选择器分别给 session/cache 的读权限和 session 的写权限。频道权限里，`PUBLISH`、`SUBSCRIBE` 会拿实际频道名做 glob 匹配，`PSUBSCRIBE` 的 pattern 则必须和 ACL 里允许的 pattern 字面一致，所以 `PSUBSCRIBE notify:session:*` 可以，`PSUBSCRIBE notify:*` 会被拒。Redis 7 还提供了 key 级读写权限标记 `%R~`、`%W~`（`%RW~` 等价于 `~`），如果只是同一批 key 需要区分读写、命令权限又相同，用它们比拆选择器更直接。

加载配置后可以先用 `ACL DRYRUN` 验证某条命令会不会被放行，再上线：

```bash
redis-cli ACL DRYRUN app SET session:1001 '{"uid":1001}'
redis-cli ACL DRYRUN app GET session:1001
redis-cli ACL DRYRUN app SET cache:hot:1 value
redis-cli ACL DRYRUN app PUBLISH notify:session:1001 ok
redis-cli ACL GETUSER app
```

`ACL DRYRUN` 是排查权限问题最省事的工具，它返回模拟执行的结果而不真正执行命令；线上遇到真实拒绝可以用 `ACL LOG` 查看原因。几个容易忽略的点：key 权限按整个 key 名模式匹配，`session:*` 不匹配 `session` 本身；如果要用函数，需要同时授予调用 `FCALL`/`FCALL_RO` 的权限（例如 `+@scripting`）和函数读写涉及的 key 模式，不能只给函数名不管 key，也别为了省事直接给 `+@all`。ACL 放在配置或 `aclfile` 里时要保证文件权限，密码除了 `>明文` 语法，也可以在 aclfile 里用 `#<64 位小写十六进制 SHA-256>` 存哈希；强密码可以用 `ACL GENPASS` 生成，更好的做法是结合外部密钥管理下发，而不是把明文提交进仓库。

## Multi-Part AOF：目录、清单与恢复

Redis 7 的 AOF 目录由 `appenddirname`（默认 `appendonlydir`）决定，文件名以 `appendfilename`（默认 `appendonly.aof`）为前缀，通常有三类文件：一个基础文件（开启 `aof-use-rdb-preamble` 时是 RDB 格式的 `*.base.rdb`，否则是 `*.base.aof`）、若干增量文件 `*.incr.aof`，以及一个 `*.manifest` 清单。清单记录当前有效文件列表、序号和类型，启动时按清单加载，重写时先写新的 base 和 incr，再原子切换清单，旧文件被标记为历史文件后清理。

```text
appendonlydir/
├── appendonly.aof.manifest
├── appendonly.aof.1.base.rdb
├── appendonly.aof.1.incr.aof
└── appendonly.aof.2.incr.aof
```

```conf
appendonly yes
appenddirname "appendonlydir"
appendfilename "appendonly.aof"
appendfsync everysec
aof-use-rdb-preamble yes
# 在 AOF 中按时间点写入 #TS:<unix时间戳> 注释，便于定位时间和按时间点截断
aof-timestamp-enabled yes
```

这种拆分的收益在于：重写不再需要重命名一个可能几十 GB 的单文件，增量文件和基础文件分别管理，fsync 一个增量文件也不会让整个大文件进入同步路径。代价是运维复杂度上升：备份时不能再只拷贝 `appendonly.aof`，而要保证整个 `appendonlydir` 在一致时刻被复制，`manifest` 和它引用的 base、incr 文件必须配套；少一个增量文件或者拿旧 manifest 配新 base，恢复结果都是错的或者直接启动失败。重写失败或中断时目录里可能留下历史文件，不要手工删除 manifest 没引用的文件，先核对 manifest 再处理。

校验时把 manifest 路径传给 `redis-check-aof`，例如 `redis-check-aof appendonlydir/appendonly.aof.manifest`，它会按清单检查 base、所有 incr 文件以及文件是否缺失；`--fix` 只会尝试截断最后一个文件，配合 `aof-timestamp-enabled` 的 `--truncate-to-timestamp <ts>` 也只能作用于最后一个文件，前面的文件损坏无法自动修复。开启时间戳注释后，AOF 里会周期性地插入 `#TS:` 行，方便定位时间范围，但旧版本的解析工具可能不认识这类注释。

从 6.x 升级时，如果直接在原数据目录启动 Redis 7，Redis 会检测到旧的单文件 `appendonly.aof`（且没有新清单），创建 `appendonlydir`，把旧文件当作 BASE 写入 manifest，再重命名移入该目录，日志里会有成功迁移的提示。这个过程会移动数据文件，升级前一定要先停写或摘流并备份整个数据目录，用与旧版本匹配的 `redis-check-aof` 校验旧 AOF，再在测试环境完整走一遍迁移、重启和 `BGREWRITEAOF`。升级后，旧的运维脚本、日志采集和容量统计如果还按固定文件名 `appendonly.aof` 去找都会失效，需要改成扫描 `appendonlydir` 或通过 `INFO persistence` 与 manifest 获取指标。

## 什么时候值得上 Functions

Functions 特别适合逻辑固定、被多处复用、要求原子性的操作，比如限流、基于版本号的 CAS、简单的计数聚合；如果脚本需要频繁调整、每次参数结构都不同，或者团队更习惯在应用层拼命令，继续用 `EVAL` 配合脚本管理也完全可行。Redis 7 的主要价值不是强制迁移，而是给出了更清晰的部署与持久化边界。上线前重点检查三件事：脚本是否只访问 `keys` 参数传入的 key、集群下每个主节点是否都加载了同一份函数库、备份恢复是否覆盖了 Multi-Part AOF 的整个目录并用 manifest 校验过。

## 参考文档

- [Redis Docs — Redis Functions](https://redis.io/docs/latest/develop/programmability/functions-intro/)
- [Redis Docs — FCALL](https://redis.io/docs/latest/commands/fcall/)
- [Redis Docs — ACL](https://redis.io/docs/latest/operate/oss_and_stack/management/security/acl/)
- [Redis Docs — Redis Persistence](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/)
- [Redis 7.0 Release Notes (00-RELEASENOTES)](https://github.com/redis/redis/blob/7.0/00-RELEASENOTES)
