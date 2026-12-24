---
title: "大数据集群管理：CDH 架构与组件概览"
date: 2021-10-13 12:27:00
description: "梳理 CDH 6.x 的 Cloudera Manager 管理模型与高可用角色规划，介绍核心组件分工，并总结小文件、安全模式、队列容量、磁盘均衡、Kerberos 与版本生命周期等运维问题。"
categories:
  - 大数据
tags:
  - CDH
  - Hadoop
cover: /img/covers/cdh-architecture-components.svg
---

CDH 把 HDFS、YARN、Hive、Spark、HBase 等组件打包成一个发行版，配合 Cloudera Manager 统一安装和配置。装起来确实省事，点几下鼠标就能拉起一套集群，但日常运维的麻烦集中在另一面：NameNode 堆内存告警、YARN 作业长时间停在 ACCEPTED、HBase 写入全压在一个 Region 上、磁盘使用率越跑越偏；还有一个常见的困惑，明明在节点上改了配置文件，重启后却不生效，因为 CM 重新渲染配置时把手改的内容覆盖了。

理解了 Cloudera Manager 的管理方式、各组件在集群里的角色，以及几个高频故障点，日常运维会顺很多。

<!-- more -->

## Cloudera Manager 与集群部署模型

Cloudera Manager 由 Server 和 Agent 两部分组成。Server 是 Web 控制台和配置管理中心，元数据存在独立的 PostgreSQL、MySQL 或 Oracle 里，对外提供 REST API；每台机器上运行的 Agent 负责心跳上报、拉起和停止本机的服务角色、汇报磁盘和网络健康状态。软件通过 Parcel 分发：打包好的二进制文件解压到 `/opt/cloudera/parcels` 下按版本并存，激活时切换软链接，再对需要更新的角色做滚动重启。Parcel 不污染操作系统的软件包管理，升级和回退相对可控。

配置修改同样由 CM 统一管理。界面上保存更改后，配置先写入 CM 数据库，再执行“部署客户端配置”下发到各主机，重启受影响角色才生效。直接编辑 `/etc/hadoop/conf` 下的 XML，下一次部署会被覆盖，同时 CM 会检测到配置过期并告警。临时验证可以手改，但最终要落到 CM 的配置项或者 Safety Valve 里，否则下次重启配置又回到旧值。

典型集群会这样划分：管理节点部署 CM Server 和元数据库；主节点上分布活跃与备用的 NameNode、三个 JournalNode、三个 ZooKeeper、主备 ResourceManager、Hive Metastore 和 HBase Master；工作节点上运行 DataNode、NodeManager、RegionServer 和 Impala Daemon；另设客户端节点给提交作业的工程师使用。奇数个 JournalNode 和 ZooKeeper 是为了容忍少数节点故障，Worker 的数据盘一般做 JBOD，多块盘分别配置进 `dfs.datanode.data.dir`，靠 HDFS 多副本而不是硬件 RAID 来保证可靠性。JBOD 下某块盘坏了只会影响该盘上的副本，DataNode 不会整体下线，也比整机 RAID 更容易横向扩容。

```bash
# 确认各高可用角色的主备状态
hdfs haadmin -getServiceState nn1
hdfs haadmin -getServiceState nn2
yarn rmadmin -getServiceState rm1

# 查看容量与节点，检查损坏块和丢失块
hdfs dfsadmin -report | head -n 30
hdfs fsck / -list-corruptfileblocks
yarn node -list -all
```

## 核心组件分工

以 CDH 6.3 这一代为例，组件大致是 Hadoop 3.0、Hive 2.1、Spark 2.4、HBase 2.1、Kafka 2.2、Impala 3.2、Kudu 1.10、ZooKeeper 3.4 这样的组合。HDFS 负责存储，数据按块切分复制多份，NameNode 只保存元数据并常驻内存，DataNode 存实际数据块；YARN 负责资源调度，ResourceManager 管全局资源，每个作业的 ApplicationMaster 向它申请 Container，NodeManager 在节点上启动和隔离容器。CDH 5 和 CDH 6（含 6.3）默认使用 Fair Scheduler（`FairScheduler`），Capacity Scheduler 则是 HDP 与 CDP 路线的默认调度器。

计算引擎的定位要分清：Hive 基于 Metastore，在 CDH 中常用 Spark（Hive on Spark）或 MapReduce 执行批处理 SQL，稳定适合离线 ETL；Spark 适合迭代计算和复杂的批处理逻辑，数据交换尽量走内存；Impala 是常驻的 MPP 查询服务，交互式分析延迟低，但查询占用内存大，复杂 Join 或内存不足时容易失败，而且不像 MapReduce/Spark 那样天然容错，不适合长跑的批处理。几者共用同一套 Hive Metastore 时要统一管理表结构和权限，避免各引擎元数据定义不一致。

HBase 适合按 RowKey 做随机读写，底层依赖 HDFS 和 ZooKeeper，写入超过内存刷写到 HFile，定期合并与分裂 Region；RowKey 设计决定数据分布，单调递增的时间戳前缀会把写入集中到最后一个 Region 形成热点，通常要加盐、哈希前缀或反转。Kafka、Flume、Sqoop、Oozie、Hue、Solr 分别承担消息、日志采集、关系库导入导出、工作流编排、可视化访问和检索，这些组件补齐了采集、调度和检索环节，但每个都需要独立的容量和监控规划。

## 小文件、安全模式与队列配额

HDFS 的典型问题是小文件。NameNode 的内存和文件、块的数量正相关，每个文件、目录和块大约占一百多字节（随版本和实现略有差异），流式采集、频繁产生临时文件、Spark 输出分区过多都会制造大量小文件，表现为 NameNode 堆使用率只涨不降，GC 变长。解决不能只靠加大 NameNode 堆，更根本的是在写入端合并输出、按分区合理重排、对历史小文件定期做压缩合并任务。另一个高频问题是安全模式：NameNode 重启后要等 DataNode 汇报块信息，默认要等 99.9% 的块达到最小副本数、再经过 30 秒才自动退出，磁盘打满或节点不可达时可能一直卡在 safe mode。手动执行 `hdfs dfsadmin -safemode leave` 之前先确认缺失块数量和 DataNode 状态，否则带病离开安全模式可能让上层以为数据可用。

YARN 队列配置不当会让作业长时间停在 ACCEPTED。在 CDH 默认的 Fair Scheduler 里，队列通过 `minResources`、`maxResources`、`weight`、`maxRunningApps` 和 `maxAMShare` 控制资源分配；如果队列配额给得过紧、单用户最大并发作业数 `userMaxAppsDefault` 偏小，或者 `maxAMShare` 被大量并发作业的 ApplicationMaster 占满导致 Executor 申请不到资源，就会出现“作业已接受但没有 Executor”的窘境。看一份简化的 `fair-scheduler.xml` 队列划分（实际在 Cloudera Manager 中通过动态资源池配置下发，直接改被管理的 XML 会在部署时被覆盖）：

```xml
<allocations>
  <queue name="root">
    <queue name="etl">
      <minResources>61440 mb, 24 vcores</minResources>
      <maxResources>81920 mb, 32 vcores</maxResources>
      <maxRunningApps>40</maxRunningApps>
      <maxAMShare>0.3</maxAMShare>
      <weight>6.0</weight>
      <schedulingPolicy>drf</schedulingPolicy>
    </queue>
    <queue name="adhoc">
      <minResources>30720 mb, 12 vcores</minResources>
      <maxResources>102400 mb, 40 vcores</maxResources>
      <maxRunningApps>30</maxRunningApps>
      <maxAMShare>0.5</maxAMShare>
      <weight>3.0</weight>
      <schedulingPolicy>fair</schedulingPolicy>
    </queue>
    <queue name="default">
      <minResources>10240 mb, 4 vcores</minResources>
      <weight>1.0</weight>
    </queue>
  </queue>
  <queueMaxAMShareDefault>0.5</queueMaxAMShareDefault>
  <userMaxAppsDefault>20</userMaxAppsDefault>
</allocations>
```

按权重 6:3:1 划分后，白天临时查询可以借用空闲的 ETL 额度，但 `etl` 队列在集群繁忙时仍能按 `minResources` 和高权重拿到保底份额。磁盘不均衡则通常来自新节点加入后的数据写入策略和大量历史目录，需要定期在低峰运行 `hdfs balancer -threshold 5`，并通过 `dfs.datanode.balance.bandwidthPerSec` 限制带宽，避免占用业务网络；如果总在个别节点写满，要检查 DataNode 的卷选择策略和是否配置了合理的保留空间。

## 节点调优与版本生命周期

操作系统层面有几个常被忽略的调优点：关闭透明大页、调低 `vm.swappiness`，避免 JVM 和大数据进程出现长 GC 停顿；确认所有节点 NTP 时间同步，ZooKeeper 会话、Kerberos 票据和 HBase 都对时钟偏差敏感；按角色调高文件句柄上限，DataNode、Impala 和 HBase RegionServer 都会同时打开大量文件。这些项可以在节点上直接查：

```bash
cat /sys/kernel/mm/transparent_hugepage/enabled
sysctl vm.swappiness
chronyc tracking 2>/dev/null || ntpstat
```

如果集群启用了 Kerberos 和 Sentry，权限问题会在升级或新增服务时集中爆发：keytab 过期、服务主体配置漏项、Hive 与 Impala 的授权模型不同步都会导致作业失败。Kerberos 默认允许的时钟偏差只有几分钟，前面提到的 NTP 检查在这里直接关系到认证是否成功。安全认证最好在集群搭建初期就规划好，比上线后再补要省很多事。

版本与生命周期也影响选型。2021 年 1 月底起 Cloudera 的软件下载需要有效订阅，CDH 6.3.2 是此前的最后一个可免费获取的版本，后续维护版本和 CDP 转向订阅制，很多团队在这个时间点开始评估迁移到 CDP、云上托管服务或者开源栈。CDH 6.3 自带的 Spark 仍是 2.4，而社区 3.x 已经普及，需要 Spark 3 的团队往往要在独立环境中管理运行时，并处理与 CM 下发配置的冲突。CDH 的优势在于组件齐、CM 统一管理省心，代价是版本迭代慢、与社区新特性有差距；做集群规划时把版本生命周期和退出成本也算进去，比只看安装是否方便更重要。CDH 6.3 的支持周期到 2022 年 3 月结束，这个日期对长期规划同样关键。

## 参考文档

- [Cloudera Manager Overview (CDH 6.3)](https://docs-archive.cloudera.com/documentation/enterprise/6/6.3/topics/cm_intro_primer.html)
- [CDH 6.3 Component Guides](https://docs-archive.cloudera.com/documentation/enterprise/6/6.3/topics/cdh_components.html)
- [Apache Hadoop 3.0.0 — HDFS Architecture](https://hadoop.apache.org/docs/r3.0.0/hadoop-project-dist/hadoop-hdfs/HdfsDesign.html)
- [Apache Hadoop 3.0.0 — Apache Hadoop YARN](https://hadoop.apache.org/docs/r3.0.0/hadoop-yarn/hadoop-yarn-site/YARN.html)
- [Cloudera Blog — How Does Cloudera Manager Work?](https://www.cloudera.com/blog/technical/how-does-cloudera-manager-work.html)
