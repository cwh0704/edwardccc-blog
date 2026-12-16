---
title: "Redis 7 新特性：Functions 与 Multi-Part AOF"
date: 2023-04-08 16:38:00
description: "Redis 7 用函数库替代临时脚本，并以多段式 AOF 重构持久化。本文演示函数加载、权限配置与恢复流程，梳理部署和运维中的边界。"
categories:
  - 数据与存储
tags:
  - Redis
  - 新特性
cover: /img/covers/redis7-functions-multi-part-aof.svg
---

用 Lua 做原子限流或复合操作时，老方案 `EVAL` 最大的痛点是脚本本身不持久化：应用每次发完整脚本费带宽，发 SHA 又要处理 `NOSCRIPT`，实例重启、主从切换或者手滑执行了 `SCRIPT FLUSH`，客户端就得重新兜底加载。Redis 7.0 引入的 Functions 就是来解决这个问题的，把脚本变成有名字、能随数据一起持久化和复制的函数库。

同一版本里另一个容易被忽视的改动是持久化格式：AOF 不再是一个巨大的单文件，而是拆成 base、incr 和 manifest 组成的 Multi-Part AOF。升级后很多原有的备份脚本、监控检查和排障习惯都需要跟着调整。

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
# 首次加载；重复加载同一库用 REPLACE（先 DELETE 再 LOAD）
redis-cli -h 127.0.0.1 -p 6379 FUNCTION LOAD REPLACE "$(cat ratelimit.lua)"

# 查看已注册函数库及其源码
redis-cli FUNCTION LIST WITHCODE

# FCALL <函数名> <key 数量> <key...> <arg...>
redis-cli FCALL allow 1 rate:user:42 60000
redis-cli FCALL_RO peek 1 rate:user:42
```

`FCALL_RO` 只能调用带 `no-writes` 标记的函数，否则会直接报错，这比 `EVAL_RO` 更清晰地把只读函数和写函数区分开。函数名在实例范围内是全局唯一的，不同库不能注册重名函数；一旦调用方把参数个数写错，函数内部必须自己校验并抛出错误，不会像多条命令那样由服务端逐条检查。

和 `EVAL` 相比，Functions 的几个关键差异是：

- 脚本有名字，发布流程变成“部署函数库”，客户端调用 `FCALL` 不再需要维护 SHA 缓存，也不存在 `NOSCRIPT` 重试问题。
- 函数库随 RDB 持久化，并会从主节点同步到副本，重启和主从切换后仍然存在；`EVAL` 的脚本缓存则会在重启或 `SCRIPT FLUSH` 后清空。
- 函数库是只读的代码，调用时不能修改库定义，比在运行时动态下发脚本更容易审计和版本管理。

不过 Functions 不是“把 `EVAL` 换皮”就结束了。Lua 沙箱里不能访问系统文件、网络和全局环境，函数里访问的所有 key 必须通过 `KEYS` 传入，以便集群模式下校验它们是否在同一个槽位；跨槽的多 key 操作仍然需要 hash tag 或者拆到多个函数调用里。另外，Lua 函数执行期间会阻塞整个实例，循环次数和返回值大小都要控制，别在函数里遍历几十万元素。

## ACL 改进：选择器与权限演练

Redis 6 就有 ACL，但一个用户只有一套规则，经常出现“只读账号也需要某个写命令”时不得不放宽整个账号权限的尴尬。Redis 7 增加了选择器（selector），同一个用户可以并列多组规则，命令按是否匹配某组选择器来判定：

```conf
# redis.conf 示例：读、写分开授权，并限制可发布的频道
user app on >replace-with-strong-password resetchannels (+@read ~session:* ~cache:*) (+@write ~session:*) &notify:session:*
```

加载配置后可以先用 `ACL DRYRUN` 验证某条命令会不会被放行，再上线：

```bash
redis-cli ACL DRYRUN app SET session:1001 '{"uid":1001}'
redis-cli ACL DRYRUN app GET session:1001
redis-cli ACL DRYRUN app SET cache:hot:1 value
redis-cli ACL GETUSER app
```

`ACL DRYRUN` 是排查权限问题最省事的工具，它返回模拟执行的结果而不真正执行命令。几个容易忽略的点：选择器是“或”关系，只要命中任意一组就允许，不是先命中先得；key 权限按整个 key 名模式匹配，`session:*` 不匹配 `session` 本身；如果要用函数，需要同时授予调用 `FCALL` 的权限和脚本读写涉及的 key 模式，建议用专门的 ACL 类别限定，而不是直接给 `+@all`。最后，ACL 存放在配置或 `users.acl` 文件里时要保证文件权限，密码用 `>明文` 只是配置语法，最好结合外部密钥管理下发，而不是把明文提交进仓库。

## Multi-Part AOF：目录、清单与恢复

Redis 7 的 AOF 目录由 `appenddirname`（默认 `appendonlydir`）决定，里面通常有三类文件：一个基础文件 `*.base.rdb`（开启 `aof-use-rdb-preamble` 时是 RDB 格式）或 `*.base.aof`，若干增量文件 `*.incr.aof`，以及一个 `*.manifest` 清单。清单记录当前有效的文件列表和序号，启动时按清单加载，重写时先写新的 base 和 incr，再原子切换清单，旧文件随后清理。

```conf
appendonly yes
appenddirname "appendonlydir"
appendfilename "appendonly.aof"
appendfsync everysec
aof-use-rdb-preamble yes
# 在 AOF 中写入 #TS:<unix时间戳> 注释，便于定位时间点做恢复
aof-timestamp-enabled yes
```

这种拆分的收益在于：重写不再需要重命名一个可能几十 GB 的单文件，增量文件和基础文件可以分别管理，fsync 一个增量文件也不会连带让整个大文件进入同步路径。代价是运维复杂度上升。备份时不能再只拷贝 `appendonly.aof`，而要保证整个 `appendonlydir` 在一致时刻被复制，并且 `manifest` 和它引用的 base、incr 文件必须配套；少一个增量文件或者拿旧 manifest 配新 base，恢复结果都是错的或者直接启动失败。

我在本地验证过一次恢复流程：正常写入若干 key，执行 `BGREWRITEAOF`，观察目录里出现新的 base 文件和清空的 incr 文件，然后停掉实例、删掉多余的旧文件、只保留 manifest 和它列出的文件重新启动。结论是清单文件必须和文件一起备份，只做文件级快照而不冻结目录内容很容易拿到不一致的状态。另外，旧的运维脚本、日志采集和容量统计如果按固定文件名 `appendonly.aof` 去找，升级后都会失效，需要改成目录扫描或通过 `INFO persistence` 获取指标。

从 6.x 升级时，建议先备份旧 AOF，在测试环境完整走一遍重启和 `redis-check-aof` 校验，再滚动升级；不要假设旧文件会以某种方式自动变成新结构而跳过校验。如果启用了 `aof-timestamp-enabled`，增量文件里会出现 `#TS:` 注释，恢复工具在分析尾部损坏时也能据此判断时间范围，但这类时间戳只用于辅助定位，不能替代定期的 RDB 备份。

## 什么时候值得上 Functions

Functions 特别适合逻辑固定、被多处复用、要求原子性的操作，比如限流、基于版本号的 CAS、简单的计数聚合；如果脚本需要频繁调整、每次参数结构都不同，或者团队更习惯在应用层拼命令，继续用 `EVAL` 配合脚本管理也完全可行。Redis 7 的主要价值不是强制迁移，而是给出了更清晰的部署与持久化边界。上线前重点检查三件事：脚本是否只访问传入的 key、集群下每个主节点是否都加载了同一份函数库、备份恢复是否覆盖了 Multi-Part AOF 的整个目录。
