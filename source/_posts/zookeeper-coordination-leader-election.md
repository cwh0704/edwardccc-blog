---
title: "ZooKeeper 入门：分布式协调与选主"
date: 2019-01-13 16:35:00
description: "从两个实例同时执行定时任务的问题讲起，介绍 ZooKeeper 的 znode 模型、ZAB 与选主、Watcher 与羊群效应，并给出临时顺序节点选主实现与避免脑裂的边界。"
categories:
  - 架构与分布式
tags:
  - ZooKeeper
  - 分布式
cover: /img/covers/zookeeper-coordination-leader-election.svg
---

一个定时对账任务部署在两个实例上，同一批数据被结算了两次。代码里写了“只有主节点才执行”的判断，但两个实例各自写了一个本地标记文件，都认为自己是主节点。分布式系统里，“谁是主”不能靠本地状态，需要一个所有节点都看得到、并且能感知对方存活的协调服务。ZooKeeper 就是这类场景里最常用的组件之一。

<!-- more -->

## 数据模型与节点类型

ZooKeeper 在内存中维护一棵类似文件系统的树，每个节点叫 znode，用斜杠路径标识，例如 `/services/order/instance-0001`。每个 znode 能存少量数据和小批子节点，数据上限由 `jute.maxbuffer` 控制，默认约 1 MB，实际使用时建议只存几 KB 的配置或状态信息，否则读写和主从同步都会变慢。每个节点的 stat 元数据包含事务 zxid、数据版本 `version`、子节点版本 `cversion`、ACL 版本 `aversion`、时间戳以及 `ephemeralOwner` 等字段。客户端可以带版本号做条件更新，避免并发写覆盖。

节点按生命周期分持久和临时：持久节点需要显式删除；临时节点绑定客户端会话，会话失效后由服务端自动删除，而且临时节点下面不能再创建子节点。再叠加创建顺序，就有四种组合，其中**临时顺序节点**是选主和分布式锁的基础：服务端会在路径前缀后追加一个 10 位单调递增序号，例如 `/election/candidate-0000000003`。ZooKeeper 3.5 还引入了容器节点和 TTL 节点，主要用于清理命名空间，和选主关系不大。

## ZAB 协议与选主流程

ZooKeeper 的写请求全部交给 leader。leader 把事务包装成提案发给 follower，超过半数节点确认落盘后提交，再通知客户端结果；这套原子广播协议叫 ZAB（ZooKeeper Atomic Broadcast）。每次写操作都有一个全局递增的 64 位事务 ID，即 zxid：高 32 位是 epoch（leader 任期），低 32 位是任期内的计数器。每次选主产生新 leader 后 epoch 递增，旧 leader 恢复后携带旧 epoch 的提案会被拒绝，从而避免脑裂期间出现双主写入。

集群启动或 leader 失联时进入选主，默认使用 Fast Leader Election。每个节点先投自己，投票信息包含 `(logicClock, epoch, lastZxid, myid)`。节点互相交换选票时按“任期新、zxid 大、myid 大”的优先级比较：优先选数据最新的节点，避免选出的 leader 缺少已提交事务；条件都相同时再按配置 id 决胜。获得超过半数票的节点成为 leader，其余节点成为 follower 或 observer；observer 不参与投票但能分担读请求。新 leader 还要和 follower 做数据同步，把落后的副本追上。

集群节点数选奇数即可：3 台容忍 1 台故障，5 台容忍 2 台；2 台的容错能力和 1 台一样，却更容易出现过半判断的麻烦。它的定位是 CP 系统：网络分区时少数派那一侧无法完成写和选主，对外不可用。它适合存配置、选主、元数据这类“少而关键”的状态，不适合当高吞吐注册中心或消息存储。

## Watcher：一次性通知与羊群效应

客户端可以在 `getData`、`getChildren`、`exists` 上注册 watcher，节点变化时服务端推送事件。watcher 有三个特性：

- 一次性的：触发一次后自动移除，想继续监听必须在回调里重新注册。
- 只通知“变了”，不携带新值，回调里需要重新读取数据。
- 事件按顺序投递，客户端会先看到 watch 事件再读到新数据，但两次读取之间节点可能又变了，不要把 watcher 当成完整的状态流。

另外，短暂断连且在 `sessionTimeout` 内重连后，客户端会自动重注册 watch（但 `exists` 监听的节点若在断连期间创建又删除，该事件仍可能丢失）；发生 `SessionExpired` 后，旧会话的 watch 永久失效且不自动恢复，必须重建客户端并重新拉取状态，因此关键逻辑不能只靠 watcher。

如果几百个实例同时 watch 同一个节点，节点一变化，所有实例被一起唤醒去查询和抢锁，这就是羊群效应（herd effect）。选主场景的解决办法是不 watch 公共节点，而是只 watch 排在自己前面的那个候选节点。

## 用临时顺序节点实现选主

思路很直接：所有候选者往 `/election` 下创建临时顺序节点，取子节点列表排序；序号最小的是 leader；其余人只监听排在自己前面那个节点的删除事件，前驱消失后重新检查自己是否最小。这样第一个节点消失时只唤醒下一个候选人。

```java
public void joinElection() throws Exception {
    // 父路径 /election 需提前创建
    String path = zk.create("/election/candidate-", localId.getBytes(),
            ZooDefs.Ids.OPEN_ACL_UNSAFE, CreateMode.EPHEMERAL_SEQUENTIAL);
    String me = path.substring(path.lastIndexOf('/') + 1);

    while (true) {
        List<String> children = zk.getChildren("/election", false);
        Collections.sort(children); // 固定 10 位序号，字典序即数字序
        int index = children.indexOf(me);
        if (index < 0) {
            throw new IllegalStateException("临时节点已消失，会话可能过期");
        }
        if (index == 0) {
            onBecomeLeader();
            return;
        }
        CountDownLatch latch = new CountDownLatch(1);
        AtomicBoolean expired = new AtomicBoolean(false);
        String prev = "/election/" + children.get(index - 1);
        Stat stat = zk.exists(prev, e -> {
            if (e.getState() == Watcher.Event.KeeperState.Expired) {
                expired.set(true);
                latch.countDown();
            } else if (e.getType() == Watcher.Event.EventType.NodeDeleted
                    || e.getState() == Watcher.Event.KeeperState.Disconnected) {
                latch.countDown();
            }
        });
        if (stat == null) continue; // 前驱已删除，立即重查
        latch.await();
        if (expired.get()) throw new IllegalStateException("会话已过期");
    }
}
```

这段代码省略了会话过期重连和异常处理，重点在“临时顺序节点 + 比较序号 + 监听前驱”。线上通常直接用 Curator 的 `LeaderSelector` 或 `InterProcessMutex`，它们处理了重连、重入、锁释放和回调重试。理解底层原理，才能看懂这些封装到底在兜什么底。

验证时可以用 `zkCli` 看节点列表和 stat，确认顺序号以及临时节点的 `ephemeralOwner` 是否非零：

```bash
zkCli.sh -server 127.0.0.1:2181
[zk: 127.0.0.1:2181(CONNECTED) 0] ls /election
[candidate-0000000001, candidate-0000000002]
[zk: 127.0.0.1:2181(CONNECTED) 1] stat /election/candidate-0000000001
# ephemeralOwner = 0x... 非 0 表示临时节点
```

## 会话过期与双主风险

最需要警惕的是会话过期不等于进程已经停止。网络抖动时客户端可能连不上 ZooKeeper，`sessionTimeout` 到期后临时节点被删，别的实例选上了新 leader；但老 leader 如果没察觉会话已失效，仍可能继续处理任务，出现双主。业务侧要让 leader 在执行关键操作前检查会话状态，或者用单调递增的 epoch/version 作为 fencing token 传给存储层，让存储层拒绝旧主写入。不能只依赖“我持有锁所以安全”。

`sessionTimeout` 也不能随便调。服务端会把客户端请求的超时限制在 `2 × tickTime` 到 `20 × tickTime` 之间，tickTime 默认 2 秒，也就是 4 到 40 秒之间协商。设得太短，一次 Full GC 或网络抖动就丢掉会话、频繁重选；设得太长，故障感知变慢。一般设几秒到十几秒，并给 GC 停顿留余量。

ZooKeeper 集群本身也要跨机架部署，监控连接数、延迟、磁盘同步耗时和快照大小；znode 数据过大或 watcher 过多都会拖慢它。把它当成“小而精的协调层”，只放少量关键元数据，就不会拿它去干数据库或注册中心大批量读写的活。

## 参考文档

- [ZooKeeper 3.4.13 Programmer's Guide — Data Model and the Hierarchical Namespace](https://zookeeper.apache.org/doc/r3.4.13/zookeeperProgrammers.html#sc_zkDataModel_znodes)
- [ZooKeeper 3.4.13 Programmer's Guide — Watches](https://zookeeper.apache.org/doc/r3.4.13/zookeeperProgrammers.html#sc_zkDataMode_watches)
- [ZooKeeper 3.4.13 Recipes and Solutions — Leader Election](https://zookeeper.apache.org/doc/r3.4.13/recipes.html#sc_leaderElection)
- [ZooKeeper 3.4.13 Internals — Atomic Broadcast](https://zookeeper.apache.org/doc/r3.4.13/zookeeperInternals.html#sc_atomicBroadcast)
- [ZooKeeper in 15 Minutes](https://dzone.com/articles/zookeeper-in-15-minutes)
