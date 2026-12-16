---
title: "平台工程与内部开发者平台（IDP）"
date: 2023-12-12 23:43:00
description: "从黄金路径、自助服务与开发者体验出发，梳理内部开发者平台的能力边界、最小落地方式和组织节奏，并总结门户先行、大而全等常见失败模式。"
categories:
  - 云原生
tags:
  - 平台工程
  - IDP
cover: /img/covers/platform-engineering-idp.svg
---

新服务上线通常要经过建仓库、配流水线、申请命名空间、接日志监控、配告警等七八个步骤，流程本身不算复杂，但分散在不同团队和不同系统里，新人往往不知道该找谁，等待时间以天计。2023 年平台工程成为热词，很多团队的第一反应是搭一个门户把这些系统聚合起来；如果底层流程没有简化，门户只会变成另一个提工单的壳。

内部开发者平台（Internal Developer Platform，IDP）要解决的是认知负荷和等待时间，而不是缺一个好看的界面。

<!-- more -->

## 黄金路径：有主见，但允许逃离

平台工程的核心概念是黄金路径（golden path）：平台团队为最常见的情况提供一条开箱即用、有明确默认值的路径，比如“一个标准 Web 服务”从代码模板到生产部署的全过程。路径是有主见的（opinionated）：日志在哪看、配置怎么注入、发布怎么回滚、告警怎么配，都已经做好；但它必须留出逃离通道（escape hatch），遇到特殊需求时团队仍然可以用底层工具自己实现，否则平台会变成新的瓶颈。

组织设计上可以按 Team Topologies 的划分，把平台当作一个内部产品团队，服务对象是内部开发者，用产品化的方式收集反馈、做路线图、衡量采用率。衡量指标不要选门户访问量，而应盯着交付相关的数据：部署频率、变更前置时间、变更失败率、平均恢复时间这些交付指标，加上新成员上手时间、首个提交到首次上线的时长和开发者满意度调查。这些指标能区分“平台有人在用”和“平台真的改善了交付”。

## 最小落地：目录、脚手架与护栏

一个能工作的最小 IDP 通常包含三块。第一是软件目录（software catalog），把服务、归属团队、仓库、依赖系统登记下来，推荐用 Git 里的声明式描述文件作为唯一事实源，由平台定期发现和同步，避免手工维护的表格腐烂。第二是脚手架（scaffolding），从模板生成项目骨架并自动接好流水线、部署清单和可观测性配置。第三是运行时自助与护栏，比如按模板自动创建命名空间和权限，用策略即代码限制不合规配置。

用 Backstage 这类开源门户时，目录描述文件 `catalog-info.yaml` 通常和服务代码放在同一个仓库里。Backstage 2022 年进入 CNCF 孵化，内置了 Component、System、API、Resource、Domain、Group、User 等实体类型，通过 `owner`、`system`、`dependsOn` 等字段把组织关系连起来：

```yaml
apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: order-service
  description: 订单领域服务，负责下单与状态流转
  annotations:
    backstage.io/techdocs-ref: dir:.
    example.com/pipeline: gitops-main
  tags:
    - java
    - mysql
spec:
  type: service
  lifecycle: production
  owner: team-checkout
  system: order-platform
  dependsOn:
    - resource:default/order-mysql
```

`owner` 要指向目录里真实存在的 Group 实体，`dependsOn` 引用的 Resource 也要能解析到，否则页面会显示缺失关系。插件通过 annotations 关联 TechDocs、CI、看板等外部系统，比把信息复制进门户更可持续。

模板则把参数和动作声明出来，例如必填的服务名、负责人，以及依次执行的“拉取骨架、创建仓库、注册目录”步骤：

```yaml
apiVersion: scaffolder.backstage.io/v1beta3
kind: Template
metadata:
  name: java-service-template
  title: 标准 Java 服务
spec:
  type: service
  owner: team-platform
  parameters:
    - title: 基本信息
      required: [name, owner]
      properties:
        name: { type: string, title: 服务名 }
        owner: { type: string, title: 负责团队 }
  steps:
    - id: fetch
      name: 拉取骨架
      action: fetch:template
      input:
        url: ./skeleton
        values:
          name: ${{ parameters.name }}
          owner: ${{ parameters.owner }}
    - id: publish
      name: 创建仓库
      action: publish:github
      input:
        repoUrl: github.com?owner=example&repo=${{ parameters.name }}
        defaultBranch: main
    - id: register
      name: 注册目录
      action: catalog:register
      input:
        repoContentsUrl: ${{ steps.publish.output.repoContentsUrl }}
        catalogInfoPath: /catalog-info.yaml
```

`catalog:register` 用的是上一步 `publish:github` 输出的仓库地址，不是本地路径，写错参数模板会在最后一步失败。模板只是入口，真正决定体验的是模板背后的东西：生成的流水线是否默认跑测试、默认带 SLO 看板和告警、默认把密钥接入统一配置；如果这些还要开发者手动折腾，模板就只是个文件生成器。护栏不是靠审批堆出来的，用策略即代码、配额、RBAC 模板和统一的密钥注入，让合规路径同时成为最省事的路径。

## 建设节奏与边界

平台最容易犯的错是范围失控。合理的节奏是：先选一个最痛的场景，比如标准 Java 服务上线，和一到两个愿意配合的业务团队一起把端到端闭环打通，目标写成可度量的，例如把新服务首次上线时间压到一天内；再把这个路径产品化，补齐文档、CLI 或 API、状态反馈和失败提示；然后才考虑接入更多场景。

边界同样重要。平台团队不应该变成运维工单团队，凡是高频、重复、有明确规则的操作都应该自助化，真正的例外才走人工；平台也不应该替业务团队做领域决策，所有权归业务，平台提供的是能力和约束。另外要给平台自己定 SLO，例如脚手架创建失败率、部署流水线可用性、支持响应时间，否则平台会成为整个组织的单点故障。Team Topologies 里平台团队与赋能团队（enabling team）也有明确分工：有些能力前期靠赋能团队跟着业务团队做，稳定后再沉淀成平台能力。

## 常见失败模式

门户先行是最常见的失败：先买了或搭了 Backstage，底层流水线、权限、发布流程仍然是黑盒和人工审批，最后开发者还是要提工单，门户沦为摆设。第二种是大而全：把十几个系统都接进来，每个都只做浅集成，结果没有一个体验是完整的；不如把一个旅程做深。第三种是没有产品经理和用户反馈机制，平台团队按自己的理解堆功能，过一段时间看采用率很低。第四种是模板版本漂移：模板生成的代码没人升级，半年后新项目和平台最佳实践脱节，补救办法是模板版本化并提供升级 PR 或迁移工具。第五种是强制迁移：对已有服务搞一刀切，引发抵触，更好的方式是让新服务走黄金路径，给老服务一条渐进迁移路径，用体验差距吸引团队迁移。还有一种隐蔽的失败是把平台做成新的审批瓶颈，每个变更都要平台团队点一次确认，等于把等待时间从运维搬到了平台。

一个判断标准：IDP 不是必须从独立平台团队开始。小组织完全可以先指定平台职责，把 CI 模板、服务目录和基础设施模块维护好，等重复工作多到撑不住再拆团队。工具可以买，组织契约和产品运营是省不掉的。

## 参考文档

- [Backstage — Descriptor Format of Catalog Entities](https://backstage.io/docs/features/software-catalog/descriptor-format/)
- [Backstage — Writing Templates](https://backstage.io/docs/features/software-templates/writing-templates/)
- [CNCF Platforms White Paper](https://tag-app-delivery.cncf.io/whitepapers/platforms/)
- [CNCF TAG App Delivery — Announcing the Platform Engineering Maturity Model](https://tag-app-delivery.cncf.io/blog/announcing-the-platform-engineering-maturity-model/)
- [Red Hat — Designing Golden Paths](https://www.redhat.com/en/blog/designing-golden-paths)
