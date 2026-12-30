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

定时任务部署两个实例后，各自保存一个本地主标记，仍可能同时处理同一批数据。ZooKeeper 可以通过共享候选节点决定谁执行，但“节点被删除”不等于“旧进程停止”。协调状态、会话状态与业务写入需要分开设计，选主只解决其中一层。

<!-- more -->

## znode 与会话的数据模型

ZooKeeper 保存一棵路径树，每个 znode 包含少量数据、子节点和状态元数据。数据版本、子节点版本、创建和修改事务号可以用于检测并发变化。带版本写入或删除可以防止覆盖已经变化的状态，但版本属于具体节点，不应当作所有资源共享的业务版本。

数据和协议报文受大小限制，默认限制约一兆字节。协调数据应控制在小规模，放地址、角色或版本即可。把业务结果、大列表和消息正文写进去，会增加内存、网络复制和日志落盘负担，也让关键协调请求受到大请求拖累。

| 节点类型 | 生命周期 | 常见用途 |
| --- | --- | --- |
| 持久节点 | 显式删除前存在 | 命名空间与配置 |
| 临时节点 | 绑定会话，过期后删除 | 成员存活状态 |
| 持久顺序节点 | 持久且带序号 | 有明确清理策略的队列记录 |
| 临时顺序节点 | 会话与序号组合 | 排队锁和业务选主 |

临时节点不能创建子节点，父路径应为持久节点。短暂连接断开不会立刻清理临时节点，会话仍可在超时内恢复。会话过期后才失去旧临时节点，客户端重建连接时不能继续使用原路径宣称持有身份。

顺序节点在父路径下追加固定宽度序号，排序可比较同一命名空间中的先后。父路径重建会改变序号生命周期，序号也有范围边界；不能假定它是跨集群、跨重建永久递增的业务令牌。协调路径应有明确的创建、权限和迁移规则。

## ZAB 与两种不同的选主

ZooKeeper 集群的 leader 负责协调写提案，达到法定数量确认后提交。事务号 zxid 的高位包含任期，低位包含任期内计数。新 leader 在恢复阶段与副本同步，旧任期不能继续独立取得合法的多数派提交，这保护了协调数据的写入顺序。

集群 leader 的选择考虑候选任期、最后事务进度与节点标识，选举轮次用于排除旧轮次消息。三台投票节点容忍一台故障，五台容忍两台；多数派丢失时不能继续正常提交写入。observer 可分担读取，但不增加投票容错数量。

业务候选者的选主不是这次集群选举。多个应用实例仍通过正常客户端请求创建节点，比较最小序号。ZooKeeper leader 更换只改变集群内部协调者，不能据此直接宣布某个业务实例成为主；应用必须检查自己的候选状态。

读取可以来自连接的副本，跨客户端观察存在传播差异，不能把所有普通读都当成全局最新快照。需要最新协调状态时，应使用相应的同步或版本协议。读到一个候选节点存在，也不能保证读之后它仍有效，更不能保证外部数据库认可这个身份。

## Watcher 与监听前驱的竞态

### 通知只代表需要重读

3.4 的 watcher 是一次性通知，触发后要重新读取并注册。事件不带完整新值，多次变化可能只促成一次后续状态读取；它适合提醒检查状态，不适合保存完整的修改历史。回调执行长业务会阻塞其他事件，影响会话判断与选主响应。

断连后恢复时，客户端会重注册有效会话的监听，但节点在断连期间创建又删除的存在性事件仍可能错过。会话过期后旧监听不再恢复。重连逻辑应重新拉取当前状态并重新决定角色，不能仅依赖“之前已经装过监听”。

所有候选都监听最小节点，会在删除时一起醒来并争抢，形成羊群效应。每个候选只监听前驱，删除最小节点时主要唤醒后继。收到通知仍要重新列出候选并排序，因为通知与执行之间还可能发生更多变化。

读取列表后、注册前驱监听前，前驱可能已经删除。存在性调用返回空时，应立即重查，而非等待删除回调。自己不在候选列表时应退出本轮竞争，不能继续用旧序号比较；共享父路径还应过滤非候选节点，避免辅助数据参与排序。

## 单服务实验验证候选交接

### 完整输入与断言

实验使用 ZooKeeper 3.4.13、JDK 8 和 Maven，两个独立客户端会话创建临时顺序节点。先验证第一候选领先，再关闭其会话，检查第二候选收到前驱删除并成为最小节点。仅开放回环地址，开放 ACL 只用于这个独立实验。

依赖保存为 `pom.xml`，程序保存为 `src/main/java/ElectionProbe.java`。

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <groupId>demo</groupId><artifactId>election-probe</artifactId><version>1.0</version>
  <properties><maven.compiler.source>1.8</maven.compiler.source><maven.compiler.target>1.8</maven.compiler.target></properties>
  <dependencies>
    <dependency>
      <groupId>org.apache.zookeeper</groupId><artifactId>zookeeper</artifactId><version>3.4.13</version>
      <exclusions><exclusion><groupId>org.slf4j</groupId><artifactId>slf4j-log4j12</artifactId></exclusion></exclusions>
    </dependency>
    <dependency><groupId>org.slf4j</groupId><artifactId>slf4j-simple</artifactId><version>1.7.25</version></dependency>
  </dependencies>
  <build><plugins>
    <plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-dependency-plugin</artifactId><version>2.10</version></plugin>
  </plugins></build>
</project>
```

```java
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.apache.zookeeper.CreateMode;
import org.apache.zookeeper.Watcher;
import org.apache.zookeeper.ZooDefs;
import org.apache.zookeeper.ZooKeeper;
import org.apache.zookeeper.data.Stat;

public class ElectionProbe {
    private static final String ROOT = "/election-lab";
    private static ZooKeeper connect() throws Exception {
        CountDownLatch ready = new CountDownLatch(1);
        ZooKeeper zk = new ZooKeeper("127.0.0.1:2182", 6000, event -> {
            if (event.getState() == Watcher.Event.KeeperState.SyncConnected) ready.countDown();
        });
        if (!ready.await(10, TimeUnit.SECONDS)) {
            zk.close();
            throw new IllegalStateException("connect timeout");
        }
        return zk;
    }
    private static boolean leader(ZooKeeper zk, String path) throws Exception {
        List<String> children = zk.getChildren(ROOT, false);
        Collections.sort(children);
        String mine = path.substring(path.lastIndexOf('/') + 1);
        if (!children.contains(mine)) throw new IllegalStateException("candidate lost");
        return children.get(0).equals(mine);
    }
    public static void main(String[] args) throws Exception {
        ZooKeeper a = connect();
        ZooKeeper b = null;
        try {
            b = connect();
            a.create(ROOT, new byte[0], ZooDefs.Ids.OPEN_ACL_UNSAFE, CreateMode.PERSISTENT);
            String first = a.create(ROOT + "/candidate-", new byte[0],
                    ZooDefs.Ids.OPEN_ACL_UNSAFE, CreateMode.EPHEMERAL_SEQUENTIAL);
            String second = b.create(ROOT + "/candidate-", new byte[0],
                    ZooDefs.Ids.OPEN_ACL_UNSAFE, CreateMode.EPHEMERAL_SEQUENTIAL);
            boolean aLeader = leader(a, first);
            boolean bLeader = leader(b, second);
            if (!aLeader || bLeader) throw new AssertionError("initial leader");
            System.out.println("aLeader=" + aLeader + " bLeader=" + bLeader);
            Stat own = b.exists(second, false);
            if (own == null || own.getEphemeralOwner() == 0) throw new AssertionError("not ephemeral");
            System.out.println("ephemeral=true");
            CountDownLatch changed = new CountDownLatch(1);
            Stat previous = b.exists(first, event -> {
                if (event.getType() == Watcher.Event.EventType.NodeDeleted) changed.countDown();
            });
            if (previous == null) changed.countDown();
            a.close();
            a = null;
            boolean deleted = changed.await(10, TimeUnit.SECONDS);
            if (!deleted || !leader(b, second)) throw new AssertionError("handoff failed");
            System.out.println("predecessorDeleted=true bLeader=true");
            b.delete(second, -1);
            b.delete(ROOT, -1);
        } finally {
            if (a != null) a.close();
            if (b != null) b.close();
        }
    }
}
```

```bash
set -eu
mvn -q package dependency:copy-dependencies
data_dir=$(mktemp -d "$PWD/zk-data.XXXXXX")
printf '%s\n' 'tickTime=2000' "dataDir=$data_dir" 'clientPort=2182' \
  'clientPortAddress=127.0.0.1' 'maxClientCnxns=20' > "$data_dir/zoo.cfg"
java -Dorg.slf4j.simpleLogger.defaultLogLevel=warn \
  -cp 'target/classes:target/dependency/*' \
  org.apache.zookeeper.server.ZooKeeperServerMain "$data_dir/zoo.cfg" \
  > zk-server.log 2>&1 &
server_pid=$!
cleanup() {
  kill "$server_pid" 2>/dev/null || true
  wait "$server_pid" 2>/dev/null || true
  rm -rf "$data_dir"
}
trap cleanup EXIT
kill -0 "$server_pid"
java -Dorg.slf4j.simpleLogger.defaultLogLevel=warn \
  -cp 'target/classes:target/dependency/*' ElectionProbe
```

本地 JDK 8 容器使用固定版本依赖，直接编译并启动真实的 ZooKeeper 3.4.13 单服务，实际输出为：

```text
aLeader=true bLeader=false
ephemeral=true
predecessorDeleted=true bLeader=true
```

实测通过固定版本 jar 直接编译与启动，Maven 打包入口未完成。程序使用新建父路径并在结束时清理，不依赖具体序号文字。单个 ZooKeeper 服务只能验证节点和监听协议，无法验证多数派、ZAB 恢复、跨机网络分区或进程暂停。关闭会话也不等同于模拟会话自然超时，不能把这组结果写成集群容错测试。

完整业务选主器还需要在断连与过期时停止工作，并在恢复后重新核对身份。实验只演示有限时间内的两候选交接，没有持续的角色循环，不能直接作为生产选主器复制。等待超时会抛错并关闭客户端，不留下无限阻塞的工作线程。

## 会话丢失、旧主写入与恢复

客户端请求的会话超时会受到服务端上下限约束，常见范围为 tickTime 的二到二十倍。超时太短，GC 和网络抖动会导致频繁交接；太长则延后故障释放。应结合进程停顿和网络分布设置，不以某一次本地响应快慢决定超时。

会话过期在服务端发生，客户端得知可能更晚。旧主暂停后恢复时，新的候选已经成为主，旧线程却仍可能完成数据库写入。每次写前读取节点也存在读取与写入之间的竞态，只检查客户端连接状态无法消除它。

受保护资源应拒绝旧 fencing token，业务批次也要有唯一键或状态版本。取消工作线程只能阻止尚未发送的动作，无法撤销已经进入远程系统的请求。旧主恢复后需要查询业务结果，再决定重试或补偿，不能无条件重跑整个批次。

集群日志盘和快照盘的延迟会影响协调请求，过大的 znode、监听数量和连接数量也会增加压力。部署需要跨故障域保留多数派，监控请求延迟、未完成请求与会话变化。恢复不能通过随意删候选父路径强行重选，这会破坏所有候选身份和令牌顺序。

发布新版选主逻辑时，应先让旧工作排空，再交接候选身份，保留存储端的幂等与令牌校验。回滚也要避免旧版本重新使用已失效身份。协调服务保证共享状态的规则，业务系统仍须明确失败、重放和数据回滚的边界。

## 参考文档

- [ZooKeeper 3.4.13 Programmer's Guide — Data Model and the Hierarchical Namespace](https://zookeeper.apache.org/doc/r3.4.13/zookeeperProgrammers.html#sc_zkDataModel_znodes)
- [ZooKeeper 3.4.13 Programmer's Guide — Watches](https://zookeeper.apache.org/doc/r3.4.13/zookeeperProgrammers.html#sc_zkDataMode_watches)
- [ZooKeeper 3.4.13 Recipes and Solutions — Leader Election](https://zookeeper.apache.org/doc/r3.4.13/recipes.html#sc_leaderElection)
- [ZooKeeper 3.4.13 Internals — Atomic Broadcast](https://zookeeper.apache.org/doc/r3.4.13/zookeeperInternals.html#sc_atomicBroadcast)
- [ZooKeeper: Wait-free Coordination for Internet-scale Systems](https://www.usenix.org/conference/usenix-atc-10/zookeeper-wait-free-coordination-internet-scale-systems)
