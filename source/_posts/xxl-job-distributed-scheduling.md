---
title: "定时任务与分布式调度：XXL-JOB 实践"
date: 2020-07-10 23:31:00
description: "介绍 XXL-JOB 调度中心与执行器的协作方式，说明路由策略、分片广播任务的实现，以及失败重试、阻塞策略下的幂等设计和时钟同步等运维注意点。"
categories:
  - 架构与分布式
tags:
  - XXL-JOB
  - 调度
cover: /img/covers/xxl-job-distributed-scheduling.svg
---

一个每天凌晨跑的对账任务，单机部署时二十分钟能跑完，服务为了高可用拆成两个实例后，对账金额反而翻倍了：每个实例上的 `@Scheduled` 都触发了一次，同一批数据被处理了两遍。临时加一台只跑定时任务的单机可以绕开重复，但机器挂掉任务就停了，也不容易统一查看执行结果。这类场景通常会把调度交给独立的调度中心，XXL-JOB 是使用较多的一种，下面按调度中心与执行器的协作方式、路由分片和幂等设计拆开看。

<!-- more -->

## 调度中心与执行器：谁在触发任务

XXL-JOB 分成两个角色。调度中心是一个独立的 Web 应用，负责管理任务配置、Cron 表达式、触发调度和查看日志，数据存在 MySQL 的一组表里：任务定义在 `xxl_job_info`，每次触发生成一条 `xxl_job_log`，执行器注册信息在 `xxl_job_registry`，还有执行器分组 `xxl_job_group` 等表。调度中心如果部署多个实例，会通过 `xxl_job_lock` 表上的 `schedule_lock` 行做 `SELECT ... FOR UPDATE` 悲观锁，保证同一时刻只有一个实例在扫描和触发任务，避免集群本身产生重复调度。

执行器是嵌在业务应用里的 `xxl-job-core`，启动后通过 HTTP 把自身地址注册到调度中心，并每隔约 30 秒发送一次心跳；注册表里超过 90 秒没有更新的节点会被清理掉。调度中心的调度线程每隔一秒扫描一次 `xxl_job_info`，预读未来 5 秒内要触发的任务放进时间轮，到点后按路由策略选出一个执行器地址，通过 HTTP 请求调用执行器内嵌的 Netty HTTP Server（默认端口 9999）执行任务；执行器跑完再通过 HTTP 回调调度中心的 API 更新日志结果。业务代码只关心任务处理器，配置上要把地址、端口和访问令牌写对：

```properties
# 业务应用的 application.properties
xxl.job.admin.addresses=http://10.0.0.31:8080/xxl-job-admin
xxl.job.executor.appname=order-executor
xxl.job.executor.port=9999
xxl.job.accessToken=replace-with-your-token
xxl.job.executor.logpath=/data/logs/xxl-job
xxl.job.executor.logretentiondays=30
```

`accessToken` 用来防止未授权的服务冒充执行器注册或调用回调，调度中心和执行器要配置相同的值。`appname` 是执行器分组标识，同一分组下的多个执行器实例都会注册到同一组里，路由策略就是在这个组的在线地址里做选择。执行器端口必须对调度中心网络可达；容器环境里如果映射后的地址和容器内地址不一致，可以用 `xxl.job.executor.address` 指定注册地址（2.2.0 起支持该配置）。

## 路由策略与分片广播

普通任务在多个执行器实例间只需要选一个执行，路由策略决定选谁：轮询、随机、第一个、最后一个、一致性哈希、最不经常使用、最近最久未使用、故障转移、忙碌转移等。故障转移会在触发前按顺序对执行器做心跳检测，选第一个有响应的实例，适合不想手工绑定机器的场景；它解决的是“挑一个活着的执行器”，并不负责在任务执行失败后换台机器重跑，执行失败后的重跑要靠失败重试。忙碌转移则是依次检查执行器的空闲状态，选第一个不忙的实例。

数据量大的任务用“分片广播”：调度中心会把任务同时发给该分组下所有在线执行器，每个执行器拿到自己的序号和总数，只处理对应分片的数据。以订单对账为例，可以按账号 ID 取模切分：

```java
@XxlJob("reconcileShardHandler")
public ReturnT<String> reconcile(String param) throws Exception {
    // 2.1.x / 2.2.0 的写法：从上下文取分片信息
    ShardingUtil.ShardingVO sharding = ShardingUtil.getShardingVo();
    int index = sharding.getIndex();
    int total = sharding.getTotal();
    XxlJobLogger.log("reconcile shard " + index + "/" + total);

    // total 等于当前在线的执行器数量，只处理 mod 结果等于 index 的账号
    List<Long> accountIds = accountMapper.selectIdsByMod(index, total);
    for (Long accountId : accountIds) {
        reconcileService.reconcile(accountId, param);
    }
    return ReturnT.SUCCESS;
}
```

分片的好处是水平扩展，加机器就能加并发，不需要在调度中心改配置。但分片总数是动态的：任务执行过程中如果某个执行器下线或新实例上线，下一次重试或下一次调度的分片总数就变了，同一账号可能被分到别的序号，下线机器的那个分片也可能漏掉。所以幂等键不能只设计成“日期 + 分片序号”，而应该落到数据本身，比如“账期 + 账号 ID”，这样无论分片怎么变，重复处理都能被识别；漏掉的分片则要靠补跑任务扫描出来。

## 重试、阻塞与幂等设计

执行器收到同一任务的触发时，如果上一次还没跑完，阻塞处理策略决定怎么办：单机串行是排队等待，丢弃后续调度是直接跳过本次，覆盖之前调度是给前一个任务线程发送中断并立即执行新的。对账、导出这类任务一般选丢弃后续调度，避免排队越积越多；实时性强的补偿任务可能需要覆盖，但中断只是设置标志并调用 `Thread.interrupt()`，如果业务线程卡在 JDBC 查询或外部调用上，不一定能立刻停下来，中间状态和资源清理要自己处理好。

失败重试次数、失败告警和超时时间在任务配置里设置。重试意味着同一个调度时间点可能被执行多次，加上执行器重启、网络超时后调度中心重新派发，任务处理器必须自己保证幂等。常用的做法是在数据库里建任务实例表，用唯一索引抢占执行权：

```sql
CREATE TABLE job_instance_lock (
  lock_key VARCHAR(128) NOT NULL,   -- 例如 reconcile:20200710:account-10086
  status TINYINT NOT NULL,          -- 0 执行中，1 成功，2 失败
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (lock_key)
) ENGINE=InnoDB;

-- 先抢占，唯一键冲突时 INSERT IGNORE 返回 0 行，表示该分片任务已处理或正在处理
INSERT IGNORE INTO job_instance_lock (lock_key, status, updated_at)
VALUES ('reconcile:20200710:account-10086', 0, NOW());
-- 影响行数为 0 时直接返回成功，避免重复跑
```

如果任务允许失败后重跑，状态要从“执行中”做带条件的更新（`UPDATE ... WHERE status = 0`），或者在捕获异常后把记录置为失败并重新抛出，让调度中心的失败重试能真正重新抢到锁。抢占记录和业务数据写入不在同一个事务里时，崩溃可能留下“永远执行中”的锁，需要加超时回收，比如用 `updated_at` 判断超过一定时间仍为执行中的记录先改为失败，再允许重跑。更严格的做法是把占位记录和业务写入放进同一个本地事务，用唯一键冲突直接让重复任务失败。

## 几个容易踩的细节

时钟方面，Cron 的触发时间由调度中心计算，执行器只是被动接收请求，所以执行器时钟偏几秒不影响触发时刻；但调度中心本身和数据库如果不在同一时区或者时间漂移，任务就会整体提前或延后，服务器统一用 NTP 同步并固定时区是前提。业务代码里按日期取数、写日志也用本机时间，所以执行器同样要同步时间。

调度中心停机或重启期间错过的那几次触发，在 2.1/2.2 这套版本里一般不会补跑，恢复后直接按 Cron 计算下一次执行时间；调度线程卡顿导致的过期触发也有类似行为。这意味着对账这类按天任务不能假设每天一定恰好跑一次，最好支持按账期重跑和补数据，并用幂等记录保证重复执行安全。

超时和中断是另一个坑。调度中心根据配置的超时时间判断任务超时并标记失败，但 HTTP 调用超时并不等于执行器里的线程真的停下来，长任务可能还在后台运行，这时调度中心又派发了重试，就会出现同一任务并发执行。解决办法是把超时时间设得比正常耗时留足余量，同时在处理器内部用可中断的循环主动检查超时和停止标志。日志与告警方面，执行器本地日志文件受 `logpath` 和 `logretentiondays` 限制，调度中心只展示回调结果摘要，关键失败信息要写进异常堆栈或用 `XxlJobLogger.log` 输出，否则执行器离线后问题很难追查。调度中心本身和数据库也要有备份与监控，它虽然不承接业务流量，但挂了之后所有定时任务都会停摆。

比起每台机器上写 `@Scheduled` 或引 Quartz 集群，XXL-JOB 更大的价值是把“什么时候触发、发给谁、成败如何”从业务代码里抽了出来，并且自带执行器路由和分片广播。但它解决的是调度和分发，不解决任务本身的幂等与数据一致，这两块仍然要在业务侧认真设计。

## 参考文档

- [XXL-JOB 官方文档（英文版）](https://www.xuxueli.com/xxl-job/en/)
- [XXL-JOB v2.2.0 README](https://github.com/xuxueli/xxl-job/blob/v2.2.0/README.md)
- [XXL-JOB v2.2.0 English Documentation](https://github.com/xuxueli/xxl-job/blob/v2.2.0/doc/XXL-JOB-English-Documentation.md)
- [博客园: 一文读懂分布式任务调度平台XXL-JOB](https://www.cnblogs.com/caison/p/11641161.html)
- [博客园: xxl-job源码分析](https://www.cnblogs.com/guoyinli/p/11555035.html)
