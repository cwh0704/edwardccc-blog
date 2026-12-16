---
title: "平台工程 2.0：Backstage 与黄金路径"
date: 2025-09-06 20:29:00
description: "以 Backstage 的软件目录、脚手架、TechDocs 和插件体系为线索，讨论内部开发者平台从门户堆砌转向黄金路径的设计方法，以及目录治理与升级维护中的常见问题。"
categories:
  - 云原生
tags:
  - 平台工程
  - Backstage
cover: /img/covers/platform-engineering-backstage-golden-path.svg
---

前年部门做过一个内部开发者门户，首页排了二十多个入口：代码仓库、CI 系统、测试集群看板、Wiki、工单系统。上线半年后统计访问量，大家还是习惯在聊天群里问链接。后来复盘发现，它本质上只是一个导航页，既不知道每个服务归谁负责，也没法把“建仓库、配流水线、部署、接监控”连成一条龙。平台工程这两年强调的黄金路径，以及 Backstage 这套开源框架，解决的正是这个问题。

<!-- more -->

## Backstage 的四个基础组件

Backstage 是由 Spotify 开源、后来捐给 CNCF 的内部开发者平台框架，核心是一套前端 React 应用加 Node 后端，功能靠插件拼装。最常用的是四块：

**软件目录（Software Catalog）** 是单一事实来源。它用统一的实体模型描述 `Component`、`API`、`Resource`、`System`、`Domain`、`Group`、`User` 等对象以及它们的关系，比如某个服务归哪个团队所有、依赖哪个数据库、提供哪个接口。实体定义通常以 `catalog-info.yaml` 的形式放在代码仓库根目录，目录发现机制周期性地从 Git 或 Kubernetes 拉取并解析。

**脚手架（Scaffolder）** 把“新建服务”做成模板。模板用 YAML 定义表单参数和有序执行步骤，从骨架仓库生成代码、创建 Git 仓库、注册到目录，甚至触发流水线。**TechDocs** 走文档即代码路线，用 MkDocs 从仓库内文档构建站点并集成进实体页面。**插件体系**则把 CI/CD、Kubernetes、监控、费用等系统的信息挂到实体页面上，避免用户来回切换。

## 黄金路径：不是强制，而是被信赖的默认选项

所谓黄金路径，是平台团队维护的一条有明确支持、开箱即用的路径：从模板生成的服务天然带好标准目录、CI 流水线、镜像构建与扫描、部署清单、日志监控告警和值班文档。它允许团队偏离，但偏离的团队要自己对额外成本负责。设计黄金路径时，我坚持几个原则：模板只放最必需的约束，别把平台团队的偏好全塞进去；把标准 CI 和部署逻辑放在共享模板里而不是复制到每个仓库，否则骨架更新后老服务会逐渐漂移；用“新建服务到首次上线耗时”和走黄金路径的服务占比来衡量效果，而不是数门户日活。

下面是一个简化的脚手架模板，生成服务仓库的同时完成注册：

```yaml
apiVersion: scaffolder.backstage.io/v1beta3
kind: Template
metadata:
  name: java-service
  title: Java 后端服务
  description: 基于标准骨架创建可部署的 Java 服务
spec:
  owner: platform-team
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

生成出来的仓库里会带一份目录声明，描述所有权、所属系统和依赖关系：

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
  owner: group:order-team
  lifecycle: production
  system: order-system
  dependsOn:
    - resource:orders-mysql
  providesApis:
    - order-api-v1
```

## 落地时最容易踩的坑

**目录越全越没人信。** 一开始就把所有 Git 仓库自动导入，结果几千个实体里一半没人认领、一半已经下线，搜索出来的责任团队是错的。目录应该只收录确认过的服务和资源，所有权必须绑定到真实团队和值班组，再通过处理器从代码和部署系统补充元数据，定期清理僵尸实体。没有人工确认的自动发现，很快会变成新的垃圾场。

**模板与真实基础设施脱节。** 骨架生成的服务跑了一年后，流水线已经改了三版，新模板和旧仓库渐行渐远；业务遇到问题还是找平台团队。解决办法是把 CI 定义做成共享模板由 Git 统一管理，模板本身在 CI 里做冒烟测试，每次改动都真实拉起一个测试仓库跑到构建通过。

**插件贪多。** 每个插件都意味着版本升级、权限配置和安全审查。我们上线前三个月只装了目录、脚手架和 TechDocs，另外只挑了一个监控面板插件解决高频需求；其余入口先保持文档链接，等明确有人用再加。

**把黄金路径变成唯一路径。** 平台如果只接受“按模板来”，很快会出现绕过平台的影子流程。更好的做法是保留例外通道，记录哪些需求模板满足不了，用这些反馈迭代模板，同时把平台当产品运营：有值班、有反馈渠道、有版本节奏。另外要正视维护成本，Backstage 发布节奏快，上游框架和插件需要持续跟版本，定制插件越多升级越痛；没有稳定的专人投入，与其仓促上马，不如先把通用模板仓库、服务目录和文档规范做扎实。
