---
title: "大数据权限与多租户：Ranger + Kerberos 入门"
date: 2022-11-24 22:30:00
description: "结合配置与策略示例介绍 Kerberos 认证、Ranger 授权以及和 HDFS、Hive、Spark 的集成细节，并讨论 YARN 队列与 HDFS 配额下的多租户隔离。"
categories:
  - 大数据
tags:
  - CDH
  - Ranger
  - Kerberos
cover: /img/covers/ranger-kerberos-multi-tenant.svg
---

多业务团队共用一套 Hadoop 集群时，权限和资源问题会一起冒出来：有的 Spark 作业绕过 Hive 直接读另一个团队的 HDFS 目录，有的 Hive 查询能看到不该看的明细列，还有任务把 YARN 队列占满，让其他人的调度一直排队。只靠目录权限和口头约定撑不住，通常要把多层控制叠起来：Kerberos 负责认证，Ranger 负责细粒度授权，YARN 队列和 HDFS 配额负责资源隔离。

<!-- more -->

## Kerberos 只负责“你是谁”

Kerberos 是认证协议，不负责授权。用户执行 `kinit` 拿到 TGT，访问 HDFS、Hive、YARN 时再换取对应服务的 service ticket；服务端通过自己的 keytab 证明身份。集群启用 Kerberos 后，所有守护进程、客户端、调度任务都要带 principal 和 keytab。定时任务常见做法是在提交脚本里先 `kinit`，或者对 Spark on YARN 使用 `--principal` 和 `--keytab`，由 YARN 管理票据续期。

实施时最容易出错的地方：节点或客户端时钟偏差超过默认的 5 分钟（`krb5.conf` 里的 `clockskew` 默认 300 秒），认证直接失败，所以 NTP 必须先保证；主机名反向解析要和 principal 里的主机名一致；keytab 文件权限要收紧到对应服务账号；长任务里 TGT 会过期，短任务可以每次 `kinit`，长任务要靠可续期票据或 delegation token，keytab 也要规划轮换。

```bash
# 调度账号获取票据并确认有效期
kinit -kt /etc/security/keytabs/etl-prod.keytab etl_prod@EXAMPLE.COM
klist -s || echo "kinit failed"

# Spark on YARN：cluster 模式把 principal 和 keytab 交给 YARN，由框架负责登录和续期
spark-submit \
  --master yarn --deploy-mode cluster \
  --principal etl_prod@EXAMPLE.COM \
  --keytab /etc/security/keytabs/etl-prod.keytab \
  --queue tenant_a \
  --conf spark.yarn.access.hadoopFileSystems=hdfs://nameservice1 \
  /opt/jobs/daily_agg.py
```

`--principal` 和 `--keytab` 的方式主要适用于 cluster 模式，由 ApplicationMaster 负责登录和续期；client 模式下 driver 跑在提交机上，提交机自己要提前 `kinit`。作业如果需要访问额外的 HDFS 联邦命名空间或外部集群，要用 `spark.yarn.access.hadoopFileSystems` 等配置申请对应服务的 delegation token。

## Ranger 的授权模型与插件

Ranger 是集中式授权管理：Admin 把策略存在数据库里，HDFS、Hive、Spark、HBase 等组件的插件定期调用 Admin REST 接口拉取策略，默认大约 30 秒一次，在本进程缓存并把策略落到本地文件，处理请求时本地判定。Ranger 不可用时插件会继续使用缓存策略工作，通常不在数据访问的关键路径上，但策略修改有传播延迟，排障时要留出窗口。策略由资源（库、表、列、路径、URL）、用户或组、权限、条件（IP 段、时间）以及行过滤和列脱敏组成，支持 allow 和 deny，deny 优先；用户和组一般从 LDAP 或 AD 同步，策略尽量授给组而不是个人。

HDFS 插件是联邦授权模式：NameNode 上的插件命中适用的 Ranger 策略时按策略判定；某个路径没有任何适用的策略时，才回退到 HDFS 原生的 POSIX 权限或 ACL。所以开启 Ranger 后不要以为目录权限不再重要，也别指望没配策略的路径天然拒绝；审计日志里的 enforcer 字段能看出访问是 Ranger 放行还是 Hadoop 原生权限放行。

一组简化的 Hive 策略可以展示访问、行过滤和列脱敏三类策略怎么配合，字段细节以实际版本的 Admin 导出为准：

```json
[
  {
    "service": "cm_hive",
    "name": "tenant_a_analyst_access",
    "policyType": 0,
    "resources": {
      "database": { "values": ["dwd"] },
      "table": { "values": ["user_profile"] },
      "column": { "values": ["*"] }
    },
    "policyItems": [
      { "groups": ["analyst"], "accesses": [{ "type": "select", "isAllowed": true }] }
    ]
  },
  {
    "service": "cm_hive",
    "name": "tenant_a_row_filter",
    "policyType": 2,
    "resources": {
      "database": { "values": ["dwd"] },
      "table": { "values": ["user_profile"] }
    },
    "rowFilterPolicyItems": [
      {
        "groups": ["analyst"],
        "accesses": [{ "type": "select", "isAllowed": true }],
        "rowFilterInfo": { "filterExpr": "tenant_id = 'tenant_a'" }
      }
    ]
  },
  {
    "service": "cm_hive",
    "name": "tenant_a_phone_mask",
    "policyType": 1,
    "resources": {
      "database": { "values": ["dwd"] },
      "table": { "values": ["user_profile"] },
      "column": { "values": ["phone"] }
    },
    "dataMaskPolicyItems": [
      {
        "groups": ["analyst"],
        "accesses": [{ "type": "select", "isAllowed": true }],
        "dataMaskInfo": { "dataMaskType": "MASK_SHOW_LAST_4" }
      }
    ]
  }
]
```

其中 `policyType` 0 是访问策略，1 是列脱敏，2 是行过滤。访问策略让 analyst 组能查 `dwd.user_profile`；行过滤策略把可见行限制在 `tenant_a`；脱敏策略挂在 `phone` 列上，只显示后四位。实际用 Admin 导出时还会有条件、审计、有效期等字段，这里省略了。行过滤和列脱敏策略不支持在库、表、列资源上写通配符或多个值，每张表、每个需要脱敏的列都要有各自对应的策略项。

## HDFS 配额、Hive doAs 与 Spark 路径

HDFS 侧建议按租户划目录，例如 `/warehouse/tenant_a/`，目录属主和权限设为 750，再配合 Ranger HDFS 插件配路径策略。配额用来防止单个租户写满磁盘：名字配额限制文件和目录数量（目录自身也计入），空间配额按文件大小计算并把副本数算进去，1GB 数据配 3 副本会占 3GB 配额：

```bash
# tenant_a 目录：名字配额 200 万，空间配额 2TB（按副本数计算）
hdfs dfsadmin -setQuota 2000000 /warehouse/tenant_a
hdfs dfsadmin -setSpaceQuota 2t /warehouse/tenant_a
```

配额超限后写入会失败，日常用 `hdfs dfs -count -q` 查看配额和已用量，配额最好在租户目录创建时就设好。

Hive 侧有一个关键配置：`hive.server2.enable.doAs` 默认就是 `true`，必须确认没有被人为关掉。如果关了，Hue 或 Beeline 以用户身份连上 HiveServer2 后，查询都会以 hive 服务账号执行，Ranger 只能看到 hive 用户，行过滤和权限判断全部失真。使用 Hue 这类代理用户时，还要配置 `hadoop.proxyuser.<user>.hosts` 和 `users`，否则 doAs 会直接失败；HiveServer2 也要启用 Ranger 的 Hive 授权器。另外，一旦表上对某个用户生效了行过滤或列脱敏，该用户对这张表的 insert、update、delete、export 等操作会被拒绝，业务上要提前确认导出需求。

Spark 要分清几条访问路径，这是多租户隔离里最容易漏的地方。通过 HiveServer2 提交的查询由 Hive 插件判定；直接提交到 YARN 的 Spark SQL 作业不经过 HiveServer2，需要在 Spark 侧部署 Ranger Spark 插件（复用 Hive 服务的策略），否则 Spark 读 Hive 表时只受 HDFS 文件权限约束，行过滤和列脱敏会被绕过。直接访问 `hdfs://...` 路径则只走 HDFS 插件。很多团队给 Spark 提交账号开了很宽的 HDFS 权限，作业就能直接读原始文件绕开 Hive 层。解决思路要么禁止业务账号直接读原始目录、统一经带鉴权的 SQL 层访问并在 Spark 侧启用 Ranger 插件，要么在 HDFS 层也收紧敏感目录，只把必要的表位置授权给对应计算身份并配合 doAs。

认证和授权解决“能不能看”，资源隔离解决“会不会挤爆别人”。YARN 用 Capacity 或 Fair 调度器按租户分队列，配置容量、最大容量和提交 ACL，提交任务时用 `--queue` 指定队列；Capacity 调度器里还要关注单用户资源限制，例如 `minimum-user-limit-percent` 和 `user-limit-factor`，避免队列里一个账号把资源吃光。

在基于 Hadoop + Ranger（如 HDP 或 CDP 7.x）的集群里，Ranger 的审计一般写入 Solr（CDH 6.x 时代默认配套的授权组件是 Sentry，升级到 CDP 7.x 后才统一到 Ranger）；审计量大时要配置保留期和清理任务，否则审计存储会先成为瓶颈。

## 启用顺序与容易漏配的地方

- 先认证后授权。Kerberos 没开就上 Ranger，用户可以换账号甚至直接访问 HDFS 绕过，顺序不能反。
- 存量集群开 Kerberos 对客户端和调度影响很大，建议在新集群启用，或低峰期按服务逐个切换，并先在非生产完整演练；NTP、反向解析、keytab 权限和代理用户配置都要提前核对。
- 组策略优先，个人例外和通配授权越少越好；每次加 deny 规则先在测试账号验证，避免把自己锁在数据之外。
- 行过滤和列脱敏不是加密。用户可能用 `CREATE TABLE AS SELECT` 把过滤后的结果写成新表再授权给别人，是否允许这类导出需要业务上明确约定；有脱敏或行过滤的表要收紧 ALTER、重建和导出权限，防止通过改表名、列名规避策略。
- 排障先看三处：Ranger Admin 策略是否下发到了插件（插件日志、本地 policy cache 文件、审计记录）、组件自身的授权日志、Ranger 审计记录。Kerberos 问题先查 `klist`、时间同步、主机名解析和 keytab 权限。
- Spark 直接读 HDFS 路径是常见绕过点，检查业务账号对原始目录的 HDFS 权限，并确认没有把 HDFS 权限当成 Hive 权限的替代品。

Kerberos 管身份，Ranger 管权限，YARN 与 HDFS quota 管资源，三者叠加才算多租户隔离。只做其中任意一层，都存在绕过路径或互相挤占的口子。先确认每类访问实际走了哪一层鉴权，再谈策略细化，比堆规则更有效。

## 参考文档

- [MIT Kerberos Documentation — krb5.conf](https://web.mit.edu/kerberos/krb5-1.20/doc/admin/conf_files/krb5_conf.html)
- [Apache Ranger — Policy Model](https://ranger.apache.org/blogs/policy_model.html)
- [Apache Ranger Wiki — Row-level Filtering and Column-masking in Apache Hive](https://cwiki.apache.org/confluence/spaces/RANGER/pages/65868896/Row-level+filtering+and+column-masking+using+Apache+Ranger+policies+in+Apache+Hive)
- [Apache Hadoop 3.3.4 — HDFS Quotas Guide](https://hadoop.apache.org/docs/r3.3.4/hadoop-project-dist/hadoop-hdfs/HdfsQuotaAdminGuide.html)
- [Apache Spark 3.3.0 — Security](https://archive.apache.org/dist/spark/docs/3.3.0/security.html)
