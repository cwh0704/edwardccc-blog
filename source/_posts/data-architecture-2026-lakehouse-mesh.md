---
title: "数据架构 2026：Lakehouse、Data Mesh 与 AI 就绪数据"
date: 2026-07-21 22:05:00
description: "区分 Lakehouse 的技术收敛与 Data Mesh 的组织前提，讨论开放表格式、Catalog 互操作和数据契约的维护方式，并梳理面向 RAG、特征和评测的 AI 就绪数据要求。"
categories:
  - 大数据
tags:
  - 数据架构
  - Lakehouse
cover: /img/covers/data-architecture-2026-lakehouse-mesh.svg
---

数据架构讨论里常见的分歧，是把 Lakehouse 和 Data Mesh 放在一起比较：一个讲存储格式和计算引擎，一个讲谁拥有数据、谁对数据质量负责。实际使用时两者并不冲突，是配套关系。现在架构讨论又多了一个变量：下游除了 BI 报表，还有 RAG、特征平台和评测系统，它们对数据的要求并不相同。

<!-- more -->

## Lakehouse 的存储与计算分工

Lakehouse 由开放表格式、对象存储和多引擎计算三部分组成：元数据、事务、快照和 schema 由表格式管理，计算引擎按任务选择，存储和计算独立扩容。Iceberg、Paimon、Delta 在往互通方向走，Catalog 层面的进展尤其明显：Iceberg REST Catalog 协议让不同引擎通过统一接口访问表，Apache Polaris 这类开源实现已在 2026 年初成为 Apache 顶级项目；

Delta 的 UniForm 能在每次提交后额外生成 Iceberg 元数据，Apache XTable（仍在孵化）则通过同步作业在 Hudi、Iceberg、Delta、Paimon 和 Parquet 之间转换元数据，不复制底层数据文件。跨格式互操作仍有边界：UniForm 和 XTable 都不携带 deletion vectors，版本历史和快照编号也不对齐，且通过第二格式写入往往受限，不能把它当成完全透明的免费互通。

Lakehouse 也有自己的成本。流式写入的小文件、海量分区的元数据性能、多引擎并发写同一张表的提交冲突、权限与血缘跨引擎不一致，这些问题依然存在。选型要看主要负载：CDC 更新多、实时链路重，Paimon 这类支持主键更新的 LSM 表更顺手；批分析和跨引擎支持优先，Iceberg 更稳；已经深度绑定 Databricks 平台则 Delta 更省事。表格式和 Catalog 可以分开选，别为了“统一”强推一个格式覆盖所有场景。

```sql
-- 示例：Spark SQL 建 Iceberg 表，按天分区并启用 v2 格式
CREATE TABLE lake.dwd_orders (
  order_id BIGINT,
  tenant_id BIGINT,
  amount DECIMAL(18, 2),
  event_time TIMESTAMP,
  dt STRING
) USING iceberg
PARTITIONED BY (dt)
TBLPROPERTIES (
  'format-version' = '2',
  'write.parquet.compression-codec' = 'zstd'
);

-- 质量门禁：关键字段为空或金额异常时阻断发布
SELECT count(*) AS bad_rows
FROM lake.dwd_orders
WHERE dt = '${bizdate}'
  AND (order_id IS NULL OR tenant_id IS NULL OR amount < 0);
```

这里用的是 Iceberg 语法，注意它和 Paimon 的差异：Paimon 的主键表要求分区字段包含在主键里，而 Iceberg 的分区列是独立的分区规范。质量查询里的 `${bizdate}` 通常由调度系统替换成业务日期。Iceberg v3 规范已经完成，加入了 deletion vectors、row lineage 和 variant 等新类型，但各引擎版本支持程度不一，升级前要确认查询引擎、Catalog 和下游工具都能正确处理。

## Data Mesh 的组织前提

Data Mesh 的四个原则是领域所有权、数据即产品、自助平台、联邦计算治理。它更像一场组织设计，不是买一个平台就能做起来：领域团队必须有工程能力自己构建和运营数据管道，平台团队提供 paved road 和自助发布能力，治理通过自动化的契约、策略和血缘执行，而不是靠中央团队逐个项目审批。缺少领域工程能力、自助发布与自动化治理时，各部门的数据管道仍可能独立建设，责任、权限和质量规则难以统一落实。

比较现实的路径是混合模式：中央平台团队维护存储、Catalog、调度、权限、血缘和可观测性基座；业务领域在团队内嵌数据工程师，拥有自己的域数据集和数据产品；跨域指标由明确的指标 owner 统一口径。是否叫 Mesh 不重要，重要的是责任边界清晰、平台不自建重复管道，并且把内部团队当成有 SLO 的客户来服务。

```yaml
# 数据产品契约示例：schema、SLA、质量、访问和废弃策略
product: orders.daily_kpi
domain: order
owner: order-data-team
version: 2.1.0
consumers: [bi_finance, feature_orders]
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
deprecation:
  policy: two_minor_versions
```

契约写完放进文档站只是开始，还要接入发布流水线：schema 破坏性变更先跑兼容性检查，质量规则不通过则阻断下游发布并通知 owner，消费方在流水线里跑契约测试，废弃字段前按声明周期给出迁移窗口。SLA 也要有实际度量，否则新鲜度和可用性只是纸面数字。

## AI 就绪数据：多出来的要求

BI 喜欢聚合、口径稳定的宽表，AI 系统却常需要原文、细粒度元数据、权限信息和版本。为 RAG 准备数据至少要做到：文档切分策略与业务语义匹配，标题、表格和代码块尽量不要被硬切断；每个 chunk 带来源、更新时间、版本、租户和 ACL；去重并下线失效文档，删除要同步到索引、缓存和嵌入；保留端到端血缘，方便答案引用与追责。

权限过滤必须在下发检索时用当前 ACL 完成，不能检索后再在应用层删结果，否则会泄露敏感片段；权限变更也要有同步链路，别等全量重建索引才生效。嵌入模型和维度版本要记录在元数据里，模型更换时能按版本重嵌入并重跑评测，评测集本身也要带版本和基线指标，避免被训练数据污染后还以为在进步。

特征和训练数据则要求时间点正确，按事件时间做 as-of join，不能用未来信息污染训练集；离线特征和在线特征尽量用同一份定义生成，减少训练与服务偏差。合规方面，PII 要最小化采集和展示，文档授权、数据许可和来源要能追溯；用户删除请求要能覆盖湖表快照、向量索引、嵌入缓存和评测集，并设置快照和备份的保留策略。多模态与 Agent 场景还要给工具接口准备结构化数据视图，带 schema 校验、只读权限和速率限制。

没有评测样本和指标基线，所谓“就绪”只是口头就绪。

## 推进顺序与常见反模式

判断架构该走到哪一步，先看三个前提：业务是否已经有多个独立数据域，领域团队是否有工程能力和预算长期运营数据，平台是否已经能提供自助发布、契约校验和自动化治理。三个都满足，再谈 Data Mesh；否则先把中央平台、开放表格式、Catalog 和数据契约做扎实。

常见反模式包括：把 Catalog 当元数据文档站；血缘在文件拷贝处断裂；质量门禁告警后静默放行；AI 团队绕过治理把数据复制到影子管道和私有向量库；文档更新或权限回收后嵌入索引长期不刷新；把 Lakehouse 当选型口号却不解决小文件和元数据治理；或者把 Data Mesh 等同于部门改名。

将受治理的 AI 就绪数据集作为平台产品，明确发布契约、责任人与验收指标。度量覆盖契约执行、SLA 达成率、血缘覆盖率、ACL 正确性测试和嵌入新鲜度，按这些结果调整治理与发布流程。

## 参考文档

- [Martin Fowler — How to Move Beyond a Monolithic Data Lake to a Distributed Data Mesh](https://martinfowler.com/articles/data-monolith-to-mesh.html)
- [Martin Fowler — Data Mesh Principles and Logical Architecture](https://martinfowler.com/articles/data-mesh-principles.html)
- [Databricks Blog — What Is a Lakehouse?](https://www.databricks.com/blog/2020/01/30/what-is-a-data-lakehouse.html)
- [Apache Iceberg — Table Spec](https://iceberg.apache.org/spec/#iceberg-table-spec)
- [Hidden Technical Debt in Machine Learning Systems (NeurIPS 2015)](https://papers.nips.cc/paper_files/paper/2015/hash/86df7dcfd896fcaf2674f757a2463eba-Abstract.html)
