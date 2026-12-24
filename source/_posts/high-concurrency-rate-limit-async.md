---
title: "高并发系统设计：限流、削峰与异步化"
date: 2020-11-08 15:46:00
description: "从容量估算与利特尔法则切入，串联限流、缓存、消息队列削峰、线程池隔离与降级重试，给出 Redis+Lua 限流和 Java 线程池示例以及发布前的逐层核对顺序。"
categories:
  - 架构与分布式
tags:
  - 高并发
  - 系统设计
cover: /img/covers/high-concurrency-rate-limit-async.svg
---

压测时经常看到这样的曲线：QPS 刚过某个点，接口 TP99 从几十毫秒涨到两秒，机器 CPU 却只用了三成。往下查往往是某一层的并发容量先耗尽，比如数据库连接池只有 20 个连接，几个慢查询把连接占满，后面的请求全堵在应用线程池里等连接。高并发问题很少是“哪里慢了”，更多是某一层容量不够后压力沿着调用链向上游堆积。按容量估算、入口减流、读缓存、写异步、隔离降级几个环节来排查和设计，比堆参数靠谱。

<!-- more -->

## 先算容量，再谈手段

估算容量最实用的是利特尔法则：平均并发数等于 QPS 乘以平均响应时间。一个接口压到 1000 QPS、平均耗时 100ms，意味着稳定状态下大约有 100 个请求同时在处理；如果峰值翻倍到 2000 QPS，并发就接近 200。若 Tomcat 最大线程数是 200（`maxThreads` 默认值），看似够用，但只要响应时间因为下游抖动升到 200ms，需要的并发立刻变成 400，多出来的请求开始在队列里排队，延迟进一步上升，最终雪崩。

容量评估要沿着调用链逐层做：接入层连接和线程、应用层线程池、缓存连接、数据库连接池、下游服务配额。数据库这一层尤其要算：如果 200 个线程里有 30% 的时间在访问数据库，就至少需要 60 个连接，而这个数字还要乘以实例数，受限于数据库的最大连接数。把每层的“能同时处理多少”和“每秒能处理多少”标出来，瓶颈自然就显现了。压测的意义是找到曲线拐点（吞吐不再增长而延迟陡增的位置），不是追求好看的峰值 TPS。另外注意队列本身不是免费的：请求在队列里平均等待时间 = 队列长度 / 处理速率，排队时间会直接加进响应时间，进而抬高并发数。

## 入口减流：限流与快速失败

超过系统能力的流量必须在最外层被拒绝，而且拒绝得越早越便宜。常用限流算法有固定窗口、滑动窗口、漏桶和令牌桶。固定窗口实现简单，但窗口边界可能出现两倍突发；滑动窗口按最近一段时间计数更精确，用 Redis 的 ZSET 或分桶计数实现，代价是内存和原子操作更多；令牌桶允许一定突发（桶容量），同时按固定速率补充令牌，Guava `RateLimiter` 用的就是类似思想（注意它是单机限流，多实例部署时每台各自放行一份）。基于 Redis Lua 的分布式令牌桶可以让多个应用实例共享同一个桶，保证全局速率：

```lua
-- KEYS[1] = 限流桶 key；ARGV[1] = 桶容量；ARGV[2] = 每秒补充令牌数
-- Redis 3.2/4 需先 redis.replicate_commands() 切到效果复制；Redis 5 起默认效果复制
if redis.replicate_commands then
    pcall(redis.replicate_commands)
end
local capacity = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
if capacity <= 0 or rate <= 0 then
    return 0
end
local t = redis.call('TIME')
local now = tonumber(t[1]) + tonumber(t[2]) / 1000000

local data = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(data[1]) or capacity
local ts = tonumber(data[2]) or now
tokens = math.min(capacity, tokens + math.max(0, now - ts) * rate)

if tokens < 1 then
    redis.call('HMSET', KEYS[1], 'tokens', tokens, 'ts', now)
    return 0
end

tokens = tokens - 1
redis.call('HMSET', KEYS[1], 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', KEYS[1], math.floor(capacity / rate * 1000) + 1000)
return 1
```

脚本里调用 `TIME` 属于非确定性命令，Redis 3.2 到 4.x 默认按脚本原文复制，写命令出现在 `TIME` 之后会被拒绝，所以必须在脚本开头调用 `redis.replicate_commands()`；Redis 5 把效果复制变成了默认，这个调用仍然保留以兼容旧版本。Lua 脚本本身是原子执行的，客户端只需要判断返回 0 或 1。限流的维度要想清楚：按接口、按用户、按租户、按下游依赖分别设阈值，不能只设一个全局 QPS。被拒绝时返回 429 并带 `Retry-After`，客户端按指数退避加重试，不要立刻重发。

这里有两个常见错误：一是在每台应用实例各自做本地限流，N 台实例加起来实际放过了 N 倍流量；二是限流依赖的 Redis 挂了但逻辑写成失败即放行，结果保护和没做一样。通常保留一层本地令牌桶作为兜底上限，Redis 不可用时降级到本地限流并告警；限流 key 里的用户标识必须来自登录态，不能信任请求头里客户端自己填的值。热点 key 如果集中在单个 Redis 节点，还要考虑分片或本地合并请求。

## 读路径缓存与写路径异步

缓存是高并发读的第一道缓冲，但缓存本身也有三类经典故障。缓存穿透是查不存在的数据，请求每次落到数据库，可以用空值缓存加短 TTL，或者布隆过滤器前置拦截；缓存击穿是热点 key 过期瞬间大量并发回源，用互斥重建、逻辑过期加异步刷新、或永不过期配合后台更新来避免；缓存雪崩是大量 key 同时失效，给 TTL 加随机抖动、做多级缓存。一致性上，常用的更新顺序是先更新数据库再删除缓存；如果删除失败或读写并发，可以配合延迟双删或订阅 binlog 异步删除。缓存不是越多越好，强一致或变更频繁的数据乱加缓存，最后花在排查脏数据上的时间更多。

写路径遇到瞬时写高峰，同步落库很容易打满数据库。削峰的基本做法是用消息队列把突发流量缓冲成平滑的消费速度：接口收到请求后只做校验、落一条消息或任务记录，立刻返回已受理状态和查询凭证，消费者按自己的节奏处理并保证幂等。队列容量要算清楚：峰值 3000 QPS、消费者只能处理 1000 QPS，持续 10 秒就会积压 2 万条，容忍的排队延迟是 10 秒，那队列和消费端至少要能消化这个量并监控堆积（lag），否则队列只是把故障变成延迟更长的故障。异步化会把一致性、幂等、结果查询、失败重试这些问题全部转嫁给业务，不是所有接口都适合，用户必须立刻看到结果的同步路径就不应该硬改成异步。

## 隔离、超时与降级

一个下游变慢拖垮整个服务，是共享线程池和共享连接池最典型的后果。解决办法是舱壁隔离：给不同下游分配独立的有界线程池和连接池，某一个依赖出问题时，最多耗尽它自己的池子，不影响其他接口。线程池队列必须是有界的，拒绝策略选择快速失败，由调用方决定降级还是返回稍后重试；无界队列看似“不丢请求”，实际会把内存堆满并让延迟无限增长。

```java
// 查询下游用的独立线程池：有界队列 + 满了直接拒绝，避免拖垮主流程
ThreadPoolExecutor orderQueryPool = new ThreadPoolExecutor(
        16, 32, 60, TimeUnit.SECONDS,
        new ArrayBlockingQueue<>(200),
        new ThreadFactoryBuilder().setNameFormat("order-query-%d").build(),
        new ThreadPoolExecutor.AbortPolicy());

public String queryOrder(String orderId) {
    CompletableFuture<String> future = CompletableFuture.supplyAsync(
            () -> orderClient.query(orderId), orderQueryPool);
    try {
        return future.get(300, TimeUnit.MILLISECONDS);   // 超时应短于上游接口的 SLA
    } catch (TimeoutException e) {
        // CompletableFuture.cancel 不会中断正在执行的任务，
        // 真正能止血的是 orderClient 自己配置的连接/读取超时
        future.cancel(true);
        return cachedOrder(orderId);
    } catch (Exception e) {
        return cachedOrder(orderId);
    }
}
```

这段代码有两个容易忽略的细节。`future.get(300, MILLISECONDS)` 超时只会让当前线程不再等待，任务本身还在池子里跑；`CompletableFuture.cancel(true)` 的 `mayInterruptIfRunning` 参数在实现里并不生效，它只是把 Future 标成取消，不会去中断线程。要真正中断任务，得用 `ExecutorService.submit` 返回的普通 `Future`，或者更实际地在 HTTP/RPC 客户端上设置连接和读取超时，让阻塞调用自己退出，否则超时请求会持续占用线程并耗尽线程池。另一个细节是拒绝策略：`AbortPolicy` 抛出的 `RejectedExecutionException` 也要在调用方捕获并走降级，别让异常直接穿透到用户。

超时、重试和熔断要配套。超时时间要逐层收敛，上游等下游的时间必须大于下游正常处理时间但小于上游自己的超时；重试只用于幂等请求，并且要有次数上限、指数退避和抖动，最好全链路有重试预算，否则下游一抖动，三层服务各自最多尝试三次（重试两次）就会把流量放大到 27 倍，若各自重试三次则是 64 倍。熔断组件可以选 Resilience4j 或 Sentinel，但比选库更要紧的是提前定义好降级结果：返回缓存旧值、返回默认值、隐藏非核心功能，或者把同步写转成异步受理，每种降级都要在非核心链路演练过。

## 大促前按什么顺序核对

每次大促或重要发布前，可以按这个顺序过一遍。先看容量：峰值 QPS、平均响应时间、各层并发数和连接数，压测拐点在哪里，是否留了 2 到 3 倍余量。再看入口：限流维度与阈值、拒绝响应格式、鉴权和防刷、请求体大小限制、超时配置是否都已生效。

读路径核对热点 key、TTL 抖动、穿透/击穿/雪崩的处理，以及缓存与数据库不一致时的兜底。写路径和异步链路看队列积压监控与告警、消费能力与扩容方式、幂等键、死信队列、结果查询接口。隔离层面确认每个下游有独立线程池或连接池、有界队列、超时、熔断和随时可拨的降级开关。

可观测性是最后一道：QPS、错误率、延迟分位、线程池活跃数与队列长度、数据库连接使用率、MQ 堆积量，都要能在同一个面板上看出来。

高并发设计绕不开的一条原则，是让每一层只做能力之内的事，超出能力的部分尽早、可控地失败或排队。组件都有上限，别把消息队列当无限缓冲，也别把线程数当成性能开关。

## 参考文档

- [Redis Docs — Scripting with Lua](https://redis.io/docs/latest/develop/programmability/eval-intro/)
- [Java SE 11 API — ThreadPoolExecutor](https://docs.oracle.com/en/java/javase/11/docs/api/java.base/java/util/concurrent/ThreadPoolExecutor.html)
- [Java SE 11 API — CompletableFuture](https://docs.oracle.com/en/java/javase/11/docs/api/java.base/java/util/concurrent/CompletableFuture.html)
- [Martin Fowler — CircuitBreaker](https://martinfowler.com/bliki/CircuitBreaker.html)
- [AWS Architecture Blog — Exponential Backoff and Jitter](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/)
