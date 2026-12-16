---
title: "ZooKeeper 入门：分布式协调与选主"
date: 2019-01-13 16:35:00
description: "从两个实例同时执行定时任务的问题讲起，介绍 ZooKeeper 的 znode 数据模型、临时顺序节点、ZAB 协议与选主流程、Watcher 一次性通知和羊群效应，并给出选主实现与脑裂边界。"
categories:
  - 架构与分布式
tags:
  - ZooKeeper
  - 分布式
cover: /img/covers/zookeeper-coordination-leader-election.svg
---

一个定时对账任务在两个实例上同时跑，同一批数据被结算了两次。代码里其实加了“只有主节点才执行”的判断，但两个实例都认为自己是主节点——因为它们启动时各自写了一个本地标记文件。分布式系统里，“谁是主”这件事不能靠本地状态，需要一个大家都能看到、并且能感知对方存活的协调服务。ZooKeeper 就是这类场景里最常见的组件之一。

<!-- more -->

## 数据模型与节点类型

ZooKeeper 在内存里维护一棵类似文件系统的树，每个节点叫 znode，用斜杠路径标识，例如 `/services/order/instance-0001`。每个 znode 除了存少量数据（上限约 1MB 量级，实际建议不超过几 KB），还有一套 stat 元数据：创建和修改的 zxid、版本号 version、cversion、aversion 以及时间戳。所有写操作都是顺序一致的，并带有全局递增的事务编号 zxid。

节点按生命周期分持久和临时：持久节点需要显式删除；临时节点绑定客户端会话，会话断开超过 `sessionTimeout` 后由服务端删除。临时节点下面不能再创建子节点。再叠加创建顺序，就得到四种组合，其中**临时顺序节点**是选主和分布式锁的基础：服务端会给节点名追加单调递增的序号，如 `lock-0000000003`。

## ZAB 协议与选主

ZooKeeper 的写请求全部交给 leader，leader 把提案发给 follower，超过半数节点落盘确认后提交，再由 leader 通知客户端结果。这套原子广播协议叫 ZAB（ZooKeeper Atomic Broadcast）。zxid 是 64 位，高 32 位是 epoch，低 32 位是事务计数器；epoch 在每次选主后递增，新 leader 用新的 epoch 发提案，旧 leader 恢复后带着旧 epoch 的消息会被拒绝，从而避免脑裂期间的双主写入。

集群启动或 leader 失联时进入选主。每个节点用 `(myid, lastZxid)` 作为投票依据，优先选 lastZxid 最大（数据最新）的节点，相同时选 myid 大的；节点之间互相交换选票，某个节点获得超过半数票就成为 leader，其余成为 follower 或 observer。选主完成后，新 leader 和 follower 做数据同步，把 follower 追上自己的日志。这个过程要求集群节点数最好是奇数：3 台能容忍 1 台故障，5 台容忍 2 台，2 台的容错能力和 1 台一样却更麻烦。

这里也能看出它的定位：ZooKeeper 是 CP 系统。网络分区时，少数派那侧无法完成写和选主，会不可用；它适合存配置、选主锁这类“少而关键”的状态，不适合当高吞吐的注册中心或消息存储。

## Watcher：一次性通知与羊群效应

客户端可以在 `getData`、`getChildren`、`exists` 上注册 watcher，节点变化时服务端推送事件。watcher 有两个关键特性：一是一次性的，触发后需要重新注册；二是只告诉你有变化，不告诉你变成什么，通常要在回调里重新 `getData` 或 `getChildren`。两次读之间还可能发生新的变化，所以不要把 watcher 当成完整的状态推送。

如果几百个实例都 `watch` 同一个节点，节点一变化，所有实例同时被唤醒去查询和抢锁，这就是羊群效应（herd effect）。解法是不 watch 公共节点，而是只 watch 排在自己前面的那一个节点。

## 用临时顺序节点实现选主

思路很直接：所有候选者往 `/election` 下创建临时顺序节点，然后取子节点列表排序；序号最小的是 leader；其他人只监听排在自己前面的那个节点的删除事件，轮到自己时再检查一次当前最小节点。第一个节点消失时，只有下一个候选人被唤醒，避免了全员惊群。

```java
public void joinElection() throws Exception {
    String path = zk.create("/election/candidate-", localId.getBytes(),
            ZooDefs.Ids.OPEN_ACL_UNSAFE, CreateMode.EPHEMERAL_SEQUENTIAL);
    String me = path.substring(path.lastIndexOf('/') + 1);
    while (true) {
        List<String> children = zk.getChildren("/election", false);
        Collections.sort(children);
        int index = children.indexOf(me);
        if (index == 0) {
            System.out.println("became leader: " + me);
            return;
        }
        // 只监听前一个节点，避免所有节点同时被唤醒
        String prev = "/election/" + children.get(index - 1);
        if (zk.exists(prev, event -> {
            if (event.getType() == Watcher.Event.EventType.NodeDeleted) {
                // 重新进入循环检查自己是否最小
            }
        }) == null) {
            // 前一个节点可能刚被删除，马上重试
            continue;
        }
        // 等待监听回调（实际代码用 CountDownLatch 阻塞）
        latch.await();
    }
}
```

这段代码简化了线程同步，核心逻辑在于“临时顺序节点 + 比较序号 + 监听前驱”。线上通常直接用 Curator 的 `LeaderSelector` 或 `InterProcessMutex`，它处理了会话重连、重入和回调重试；自己写一遍有助于在看这类封装时知道它在兜什么底。

验证的时候可以用 `zkCli` 看节点列表和 stat，确认顺序号以及临时节点的 `ephemeralOwner` 是否非零：

```bash
zkCli.sh -server 127.0.0.1:2181
[zk: 127.0.0.1:2181(CONNECTED) 0] ls /election
[candidate-0000000001, candidate-0000000002]
[zk: 127.0.0.1:2181(CONNECTED) 1] stat /election/candidate-0000000001
# ephemeralOwner = 0x... 非 0，说明是临时节点
```

## 边界与坑

最需要警惕的是会话过期不等于进程死亡。网络抖动时客户端可能连不上 ZooKeeper，sessionTimeout 到期后临时节点被删，别的实例选上了新 leader；但老 leader 若没意识到自己已经失去会话，仍会继续处理任务，就出现双主。业务侧要让 leader 每一步操作前检查会话状态，或者用 epoch 做 fencing token，让存储层拒绝旧主写入。不能只依赖“我持有锁所以安全”。

另外，`sessionTimeout` 设得太短，一次 Full GC 或网络抖动就会导致会话丢失、频繁重选；设得太长，故障感知慢。一般设几秒到十几秒，并留出对 GC 停顿的余量。ZooKeeper 集群本身也要跨机架部署，并监控连接数和延迟；watch 过多、节点数据过大都会拖慢它。理解它是“小而精的协调层”，就不会拿它干数据库的活。
