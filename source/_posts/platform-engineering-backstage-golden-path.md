---
title: "平台工程 2.0：Backstage 与黄金路径"
date: 2025-09-06 20:29:00
description: "从 Backstage 的软件目录、脚手架与 TechDocs 出发，讨论内部开发者平台的黄金路径设计，以及目录治理、模板维护和插件升级中的常见问题。"
categories:
  - 云原生
tags:
  - 平台工程
  - Backstage
cover: /img/covers/platform-engineering-backstage-golden-path.svg
---

很多内部开发者门户上线时都长一个样：首页排满代码仓库、CI、测试看板、Wiki、工单系统的入口。用一段时间后会发现，访问量最高的还是聊天群里互相转发的链接。原因通常很直接：门户只记住了系统的地址，既不知道每个服务归谁负责，也没法把“建仓库、配流水线、部署、接监控”连成一条路径。平台工程里常说的黄金路径，以及 Backstage 这类开源框架，切入的正是服务元数据和创建流程的管理。

<!-- more -->

## Backstage 的四个核心部分

Backstage 最早由 Spotify 在内部用来治理快速膨胀的服务和工具链，2020 年开源，同年进入 CNCF 沙箱，2022 年成为 CNCF 孵化项目。它由 React 前端和 Node 后端组成，所有能力通过插件拼装。日常最常用的是四块：

**软件目录（Software Catalog）** 是服务元数据的单一事实来源。它用统一的实体模型描述 `Component`、`API`、`Resource`、`System`、`Domain`、`Group`、`User` 等对象，以及所有权、依赖、提供接口等关系。实体通常写成仓库根目录的 `catalog-info.yaml`，由一个或多个 `Location` 指向它。目录的输入可以静态写在 `catalog.locations` 里，也可以交给 GitLab、GitHub 等集成提供的实体提供者定期扫描，再经过 `catalog.processors` 做解析、校验和补充元数据。同名实体发生冲突时，后到的会被跳过并记日志，这也是目录治理要关注的地方。

**脚手架（Scaffolder）** 把“新建服务”做成模板。模板本身也是目录里的一个 `Template` 实体，用 YAML 描述表单参数和有序执行步骤，可以拉取骨架、创建仓库、注册到目录，甚至触发流水线。**TechDocs** 走文档即代码路线：仓库里放 `mkdocs.yml` 和 Markdown 文档，在实体上写 `backstage.io/techdocs-ref: dir:.`，由 MkDocs 构建后嵌进实体页面。**插件体系**负责把 CI/CD、Kubernetes、监控、费用等系统的信息挂到实体页面上，减少在多个系统之间来回切换。

在升级层面有一个现实变化需要提前考虑：2025 年 Backstage 的新后端系统已经在 v1.31 稳定，插件从前端、后端各自按环境装配，转向基于依赖注入的服务接口。新老后端插件混用会出现鉴权异常，因此新建平台最好直接采用新后端系统，存量平台则把插件迁移排进升级计划。

## 黄金路径：被信赖的默认选项

黄金路径是平台团队维护的一条有明确支持、开箱即用的路径：从模板生成的服务自带标准目录声明、CI 流水线、镜像构建与扫描、部署清单、日志监控告警和值班文档。它允许团队偏离，但偏离的团队需要自己承担额外成本。设计时有几条经验比较实用：模板只固化真正必需的约束；CI 和部署逻辑放在共享模板里，由平台统一升级，避免复制进每个仓库；衡量效果看“新建服务到首次上线耗时”和走默认路径的服务占比，门户日活参考价值不大。

下面是一个简化后的脚手架模板，生成服务仓库的同时完成目录注册：

```yaml
apiVersion: scaffolder.backstage.io/v1beta3
kind: Template
metadata:
  name: java-service
  title: Java 后端服务
  description: 基于标准骨架创建可部署的 Java 服务
spec:
  owner: group:default/platform-team
  type: service
  parameters:
    - title: 基本信息
      required: [name, owner]
      properties:
        name:
          title: 服务名
          type: string
          pattern: '^[a-z][a-z0-9-]{2,20}$'
        owner:
          title: 负责团队
          type: string
          ui:field: OwnerPicker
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
      action: publish:gitlab
      input:
        repoUrl: gitlab.example.com?owner=platform&repo=${{ parameters.name }}
        defaultBranch: main
    - id: register
      name: 注册目录
      action: catalog:register
      input:
        repoContentsUrl: ${{ steps.publish.output.repoContentsUrl }}
        catalogInfoPath: /catalog-info.yaml
```

这里的 `fetch:template` 读取模板所在仓库里的 `./skeleton` 目录，把占位符替换成表单值；`publish:gitlab` 创建项目并返回 `repoContentsUrl`，`catalog:register` 再用这个地址把仓库里的 `catalog-info.yaml` 注册进目录。模板的 `spec.owner` 最好指向已存在的 `Group` 实体，模板本身也需要先在目录中登记才能出现在创建向导里。

生成出来的仓库会带一份目录声明，描述所有权、所属系统和依赖关系：

```yaml
apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: order-api
  description: 订单查询接口
  annotations:
    gitlab.com/project-slug: platform/order-api
    backstage.io/techdocs-ref: dir:.
  tags: [java, spring-boot]
spec:
  type: service
  owner: group:default/order-team
  lifecycle: production
  system: order-system
  dependsOn:
    - resource:orders-mysql
  providesApis:
    - order-api-v1
```

引用可以写成 `resource:orders-mysql` 这种带种类前缀的形式，也可以省略种类由字段语义推断；被引用的实体必须先存在，否则关系图里会出现悬空引用。

## 落地时最容易踩的坑

**目录越全越没人信。** 把所有 Git 仓库自动导入听起来省事，结果几千个实体里一半没人认领、一半已经下线，搜出来的责任团队是错的。目录应该只收录确认过的服务和资源，所有权必须绑定到真实团队和值班组，再由处理器从部署系统或代码仓库补充信息，并定期清理僵尸实体。自动发现可以作为候选队列，不经确认直接进主目录，很快会变成新的垃圾场。

**模板与基础设施脱节。** 骨架生成的服务跑了一年，流水线已经改了三版，新模板和旧仓库渐行渐远，业务遇到问题还是找平台团队。可行的做法是把 CI 定义做成共享模板统一维护，模板仓库本身在 CI 里做冒烟测试，每次改动真实拉起一个测试仓库，跑到构建和注册通过为止。

**插件贪多。** 每个插件都带来版本升级、权限配置和安全审查成本。上线初期只装目录、脚手架和 TechDocs，再挑一两个解决高频需求的监控或 Kubernetes 面板就够；其余入口先用文档链接顶着，等明确有人用再加。定制插件越多的平台，上游升级时越容易卡住。

**别把黄金路径做成唯一路径。** 如果平台只接受“按模板来”，很快就会冒出绕过平台的影子流程。应该保留例外通道，记录模板满足不了的需求，用这些反馈迭代模板；同时把平台当产品运营，有值班、有反馈渠道、有版本节奏。Backstage 按月发布小版本，插件和核心框架都需要持续跟版本，没有稳定的专人投入时，先把服务目录、共享 CI 模板和文档规范做扎实，比急着上一个大而全的门户更划算。

## 参考文档

- [Backstage Software Catalog](https://backstage.io/docs/features/software-catalog/)
- [Backstage Software Templates](https://backstage.io/docs/features/software-templates/)
- [TechDocs Documentation](https://backstage.io/docs/features/techdocs/)
- [The Backend System](https://backstage.io/docs/backend-system/)
- [What the Heck is Backstage Anyway?](https://engineering.atspotify.com/2020/03/what-the-heck-is-backstage-anyway)
