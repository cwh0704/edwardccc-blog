---
title: "数据架构 2026：Lakehouse、Data Mesh 与 AI 就绪数据"
date: 2026-07-21 22:05:00
description: "区分 Lakehouse 的技术收敛与 Data Mesh 的组织前提，讨论数据产品契约与治理落地方式，并总结面向检索、特征和评测的 AI 就绪数据要求。"
categories:
  - 大数据
tags:
  - 数据架构
  - Lakehouse
cover: /img/covers/data-architecture-2026-lakehouse-mesh.svg
---

最近几次数据架构讨论里，最常见的分歧是把 Lakehouse 和 Data Mesh 放在一起比较：一个讲的是存储格式和计算引擎，一个讲的是谁拥有数据、谁对数据质量负责。落地时它们并不冲突，反而是配套关系。到了 2026 年，架构讨论又多了一个新变量：下游除了 BI 报表，还有 RAG、特征平台和评测系统，它们对数据的要求并不相同。

<!-- more -->

## Lakehouse：技术层面的默认选项

Lakehouse 的本质是开放表格式加对象存储加多引擎计算：元数据、事务、快照和 schema 由表格式管理，计算引擎可以按任务选择，存储和计算独立扩容。近几年 Iceberg、Paimon、Delta 的生态逐渐靠拢，catalog 的互操作也在推进，企业不再需要把数据复制到各个专有仓库里。

但它不是免费午餐。流式写入的小文件、海量分区的元数据性能、多引擎并发写同一个表、权限与血缘跨引擎不一致，这些问题依然存在。选型时要看主要负载：CDC 更新多、实时链路重，Paimon 这类支持更新的 LSM 表更顺手；批分析和跨引擎生态优先，Iceberg 更稳。别为了「统一」强推一个格式覆盖所有场景。

```sql
-- 示例：Lakehouse 表的分区与治理属性
CREATE TABLE lake.dwd_orders (
  order_id BIGINT,
  tenant_id BIGINT,
  amount DECIMAL(18, 2),
  event_time TIMESTAMP(3),
  dt STRING,
  PRIMARY KEY (order_id) NOT ENFORCED
) PARTITIONED BY (dt) WITH (
  'format-version' = '2',
  'bucket' = '8',
  'snapshot.time-retained' = '7 d'
);

-- 质量门禁：关键字段空值或金额异常时阻断发布
SELECT count(*) AS bad_rows
FROM lake.dwd_orders
WHERE dt = '${bizdate}'
  AND (order_id IS NULL OR tenant_id IS NULL OR amount < 0);
```

## Data Mesh：先有组织前提再谈

Data Mesh 的四个原则——领域所有权、数据即产品、自助平台、联邦计算治理——听起来很好，但它首先是一场组织设计。领域团队必须有能力自己构建和运营数据管道，平台团队提供 paved road，治理通过自动化的契约和策略执行，而不是靠中央团队审批。缺了这些前提，Mesh 只会变成「每个部门各搞一套数据孤岛，再换成好听的名字」。

比较现实的路径是混合模式：中央平台团队维护存储、目录、调度、权限和血缘基座；业务领域在团队内嵌数据工程师，拥有自己的域数据集和制品；跨域指标由明确的指标 owner 统一口径。是否叫 Mesh 不重要，重要的是责任边界清晰、平台不自建重复管道。

```yaml
# 数据产品契约示例：schema、SLA、负责人和消费方式
product: orders.daily_kpi
domain: order
owner: order-data@example.com
version: 2.1.0
schema:
  - name: dt
    type: date
    required: true
  - name: tenant_id
    type: long
    required: true
  - name: gmv
    type: decimal(18,2)
    required: true
sla:
  freshness_minutes: 30
  availability: "99.9%"
  partition_columns: [dt]
quality:
  - rule: not_null
    columns: [dt, tenant_id, gmv]
  - rule: non_negative
    columns: [gmv]
access:
  classification: internal
  default_mask: [tenant_name]
```

契约不是写完放文档里，而要接入发布流水线：schema 破坏性变更先跑兼容性检查，质量规则不通过则阻断下游发布并通知 owner。

## AI 就绪数据：多出来的要求

BI 喜欢聚合、口径稳定的宽表，AI 系统却常需要原文、细粒度元数据、权限信息和版本。为 RAG 准备数据至少要做到：文档切分策略与业务语义匹配；每个 chunk 带来源、更新时间、版本、租户和 ACL；去重并下线失效文档；保留端到端血缘，方便答案引用与追责。权限过滤必须在下发检索时完成，不能检索后再在应用层删结果，否则会泄露敏感片段。

特征和训练数据则要求时间点正确性，避免用未来信息污染训练集；离线特征和在线特征用同一份定义生成，减少训练与服务偏差。多模态与 Agent 场景还要给工具接口准备结构化数据视图，带 schema 校验和速率限制。凡是给 AI 用的数据集，都应该附带版本号、评测样本和指标基线，没有评测集的数据「就绪」只是口头就绪。

## 判断与反模式

我常用三个问题判断架构该走到哪一步：业务是否已经有多个独立数据域、领域团队是否有工程能力、平台是否已经能提供自助发布与治理。三个都满足，再谈 Data Mesh；否则先把中央平台和开放表格式做扎实。常见反模式包括：把目录当元数据文档站、血缘在文件拷贝处断裂、质量门禁静默降级、AI 团队绕过治理把数据复制出去另建影子管道。与其事后追责，不如把受治理的 AI-ready 数据集作为平台的一等产品提供出去。
