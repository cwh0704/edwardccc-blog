---
title: "大数据权限与多租户：Ranger + Kerberos 入门"
date: 2022-11-24 22:30:00
description: "结合实例介绍 Kerberos 认证、Ranger 授权策略与 HDFS、Hive、Spark 的集成方式和常见配置陷阱，并结合 YARN 队列与 HDFS 配额讨论多租户隔离的落地顺序、绕过路径与排查思路。"
categories:
  - 大数据
tags:
  - CDH
  - Ranger
  - Kerberos
cover: /img/covers/ranger-kerberos-multi-tenant.svg
---

集群刚建起来时只给一个数据组用，HDFS 目录是 755，Hive 里给大家发权限，Spark 任务用同一个账号提交，相安无事。后来几个业务团队共用同一套集群，问题一个个冒出来：有人写 Spark 程序直接读另一个团队的 HDFS 目录，有人在 Hive 里看到了不该看的明细列，还有人一个任务把 YARN 队列占满，别人的调度全在排队。只靠目录权限和口头约定已经不够，这才开始认真上 Kerberos 和 Ranger，并按租户拆队列和配额。

<!-- more -->

## Kerberos 只负责“你是谁”

Kerberos 是认证协议，不负责授权。用户执行 `kinit` 拿到 TGT，访问 HDFS、Hive、YARN 时再换取对应服务的 service ticket；服务端通过自己的 keytab 证明身份。集群启用 Kerberos 后，所有守护进程、客户端、调度任务都要带 principal 和 keytab。定时任务常见做法是先 `kinit` 再提交，或者对 Spark on YARN 使用 `--principal` 和 `--keytab`，由 YARN 管理票据续期。

落地时最常踩的坑：节点或客户端时钟偏差超过默认的 5 分钟，认证直接失败，所以 NTP 必须先保证；主机名反向解析要和 principal 里的主机名一致，改过 hostname 的机器容易在这里卡住；keytab 文件权限要收紧到对应服务账号，不能让所有人可读；长任务里 TGT 会过期，短任务可以每次 `kinit`，长任务要靠可续期票据或 delegation token。

```bash
# 调度账号获取票据并确认有效期
kinit -kt /etc/security/keytabs/etl-prod.keytab etl_prod@EXAMPLE.COM
klist

# Spark on YARN：把 principal 和 keytab 交给 YARN，由框架负责续期
spark-submit \
  --master yarn --deploy-mode cluster \
  --principal etl_prod@EXAMPLE.COM \
  --keytab /etc/security/keytabs/etl-prod.keytab \
  --queue tenant_a \
  --conf spark.yarn.access.hadoopFileSystems=hdfs://nameservice1 \
  /opt/jobs/daily_agg.py
```

## Ranger 的授权模型与插件

Ranger 是集中式授权管理：Admin 把策略存在数据库里，HDFS、Hive、Spark、HBase 等组件的插件定期拉取策略并在本进程缓存，处理请求时本地判定。Ranger 不可用时插件会尽量使用缓存策略继续工作，所以它通常不在数据访问的关键路径上。策略由资源（库、表、列、路径、URL）、用户或组、权限（select、update、create 等）、条件（IP 段、时间）以及行过滤和列脱敏组成，支持 allow 和 deny，deny 优先。用户和组一般从 LDAP 或 AD 同步，策略尽量授给组而不是个人。

下面是一个 Hive 策略的简化 JSON，展示“analyst 组可查 dwd.user_profile，但只能看本租户行、手机号只显示后四位”的表达方式，字段细节以实际版本的 Admin 导出为准：

```json
{
  "policyName": "tenant_a_analyst_user_profile",
  "serviceName": "cm_hive",
  "resources": {
    "database": { "values": ["dwd"] },
    "table": { "values": ["user_profile"] }
  },
  "policyItems": [
    {
      "groups": ["analyst"],
      "accesses": [{ "type": "select", "isAllowed": true }]
    }
  ],
  "rowFilterPolicyItems": [
    {
      "groups": ["analyst"],
      "accesses": [{ "type": "select", "isAllowed": true }],
      "rowFilterInfo": { "filterExpr": "tenant_id = 'tenant_a'" }
    }
  ],
  "dataMaskPolicyItems": [
    {
      "groups": ["analyst"],
      "accesses": [{ "type": "select", "isAllowed": true }],
      "dataMaskInfo": { "dataMaskType": "MASK_SHOW_LAST_4", "valueExpr": "phone" }
    }
  ]
}
```

## HDFS、Hive 与 Spark 的集成细节

HDFS 侧建议按租户划目录，例如 `/warehouse/tenant_a/`，目录属主和权限设为 750，再用 Ranger HDFS 插件配路径策略。Hive 侧有一个关键配置：`hive.server2.enable.doAs=true`。如果关了，Hue 或 Beeline 以用户身份连上 HiveServer2 后，查询都会以 hive 服务账号执行，Ranger 只能看到 hive 用户，行过滤和权限判断就全部失真。启用后要以实际登录用户身份执行，用户组信息要能被正确解析。

Spark 要分清两条访问路径：Spark SQL 读写 Hive 表走 Hive 的 Ranger 插件；直接访问 `hdfs://...` 路径走 HDFS 插件。很多团队为了省事给 Spark 提交账号开了很宽的 HDFS 权限，结果它可以直接读原始文件，绕过 Hive 层的行过滤和列脱敏。这是最常见的隔离漏洞。解决思路要么禁止业务账号直接读原始目录，统一经 Hive 表访问，要么在 HDFS 层也收紧敏感目录，只把必要的表位置授权给对应计算身份，并配合 doAs。

认证和授权解决“能不能看”，资源隔离解决“会不会挤爆别人”。YARN 用 Capacity 或 Fair 调度器按租户分队列，配置容量、最大容量和提交 ACL，提交任务时用 `--queue` 指定队列；HDFS 用配额限制租户目录占满磁盘：

```bash
# 示例：限制 tenant_a 目录的空间配额与文件数配额
hdfs dfsadmin -setSpaceQuota 2t  /warehouse/tenant_a
hdfs dfsadmin -setQuota 2000000  /warehouse/tenant_a
```

CDH 6.x 里 Ranger 的审计一般写入 Solr，策略多、任务多时审计量很大，需要配置保留期和清理任务，否则审计存储会先成为瓶颈。

## 落地顺序与常见坑

- 先认证后授权。Kerberos 没开就上 Ranger，用户可以换账号甚至直接访问 HDFS 绕过，顺序不能反。
- 存量集群开 Kerberos 对客户端和调度影响很大，建议在新集群启用，或在低峰期按服务逐个切换，并先在非生产完整演练。
- 组策略优先，个人例外和通配授权越少越好；每次加 deny 规则先在测试账号验证，避免把自己锁在数据之外。
- 行过滤和列脱敏不是加密。用户可以用 `CREATE TABLE AS SELECT` 把过滤后的结果写成新表再授权给别人，是否允许这类导出需要业务上明确约定。
- 排障先看三处：Ranger Admin 策略是否下发到了插件、组件自身的授权日志、Ranger 审计记录。Kerberos 问题先查 `klist`、时间同步和主机名解析。

Kerberos 管身份，Ranger 管权限，YARN 与 HDFS quota 管资源，三者叠加才算多租户隔离。只做其中任意一层，都存在绕过路径。
