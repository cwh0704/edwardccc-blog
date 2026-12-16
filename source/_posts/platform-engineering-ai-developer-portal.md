---
title: "平台工程与 AI 开发门户：IDP 的新形态"
date: 2026-09-06 21:21:00
description: "讨论 2026 年内部开发者门户如何同时服务人和 AI 编码助手：用统一能力接口、黄金路径上下文、环境自助与合规前移，把平台团队做成可度量的产品。"
categories:
  - 云原生
tags:
  - 平台工程
  - IDP
cover: /img/covers/platform-engineering-ai-developer-portal.svg
---

越来越多开发者第一次“逛”内部开发者门户发生在 IDE 里：让编码助手查服务归属、找模板、申请测试环境。助手很擅长写代码，却不知道内部有几套脚手架、哪个命名空间配额还够、上线前必须过哪些检查；它只能生成一份看起来合理的通用工程，把平台团队维护的规范绕开。

这迫使内部开发者平台（IDP）重新定义自己的形态：门户不只服务人，也要成为 Agent 能调用的能力层；AI 助手的价值不在于给门户加一个聊天框，而在于让黄金路径更容易被找到、被执行和被度量。

<!-- more -->

## 一个后端，两类消费者：把能力暴露成工具

过去几代门户大多是一个聚合页面：软件目录、脚手架按钮、环境申请表单、文档链接，页面背后触发流水线或工单系统。问题是这些能力没有统一的接口契约，前端改字段，自动化脚本跟着坏。

在 Agent 场景下，更适合把门户当成一个内部 API 网关，同时提供 Web UI 和 MCP 工具。同一套能力、同一套鉴权、同一份审计，只是消费者不同。关键不在“暴露接口”，而在约束接口的粒度：搜索目录、按模板创建服务、申请预览环境、执行合规检查这类动作各自有明确参数、结构化返回，并遵循调用者的权限。

<!-- 下面的能力声明是示意配置，字段按团队实际情况定义 -->
```yaml
capabilities:
  - name: search_catalog
    exposure: [ui, mcp]
    scope: catalog:read
  - name: create_service_from_template
    exposure: [ui, mcp]
    scope: service:write
    approval: false
  - name: request_preview_env
    exposure: [ui, mcp]
    scope: env:write
    limits:
      ttl: 24h
      max_per_user: 2
  - name: promote_to_prod
    exposure: [ui]
    scope: deploy:prod
    approval: true
```

比较稳妥的原则是：读操作可以大胆开放给助手；写操作可以开放，但必须绑定用户身份（on-behalf-of），而不是用平台团队的超管令牌；影响生产的操作仍然留在人和审批流之后。每次工具调用带会话 ID 和调用者信息进审计日志，后续排障和合规检查都用得上。工具描述和参数 schema 本身也是契约，写得含糊会让模型乱填参数，必要时在服务端做二次校验和幂等键。

## 黄金路径要提供 Agent 可读的上下文

内部平台真正有价值的部分，是经过验证的工程约定：服务骨架、CI 模板、日志和指标规范、告警基线、发布流程、值班手册、架构决策记录。这些内容如果只存在于 Wiki 或老员工脑子里，编码助手只能靠猜。

实际落地时，两件事收益最高。一是把模板升级为真正的黄金路径：通过脚手架创建的服务，默认带好目录登记、流水线、监控、日志脱敏、基础网络策略和负责人字段，使用者只需要填服务名和所属团队。二是把这些上下文做成可检索、带来源链接、负责人和更新时间的文档数据集，通过门户的 MCP 服务提供给助手，而不是把过期 Wiki 直接灌进向量库。助手回答“订单服务的值班手册在哪”时，返回的是目录里的 owner、文档位置和最近修订时间，而不是一段可能过时的摘要。

脚手架模板本身也应支持参数校验和后续步骤。以 Backstage 风格的模板为例，参数约束和步骤可以在创建阶段就保证规范落地：

```yaml
apiVersion: scaffolder.backstage.io/v1beta3
kind: Template
metadata:
  name: java-service
  title: Java 业务服务
spec:
  type: service
  owner: platform-team
  parameters:
    - title: 服务信息
      required: [name, owner]
      properties:
        name:
          type: string
          pattern: "^[a-z][a-z0-9-]{2,20}$"
        owner:
          type: string
          description: "所属团队，会写入目录和成本标签"
  steps:
    - id: fetch
      name: 拉取骨架
      action: fetch:template
      input:
        url: ./skeletons/java-service
        values:
          name: ${{ parameters.name }}
          owner: ${{ parameters.owner }}
    - id: publish
      name: 创建仓库
      action: publish:github
      input:
        repoUrl: github.com?owner=example-org&repo=${{ parameters.name }}
    - id: register
      name: 注册到目录
      action: catalog:register
      input:
        repoContentsUrl: ${{ steps.publish.output.repoContentsUrl }}
        catalogInfoPath: "/catalog-info.yaml"
```

注意模板里没有任何“跳过检查”的参数。助手调用和人工点击走同一套模板，生成出来的代码仍然要经过相同 CI；这样 AI 提效不会变成绕过规范的捷径。模板变更最好也进代码评审，避免某个参数放宽后悄悄绕过校验。

## 环境自助与合规前移

预览环境是另一个高频浪费点。过去每个 PR 找运维手工建一套测试环境，改成门户自助申请后，很快又发现按需申请并不能自动控制成本：有人申请完忘了释放，一个环境挂几周。更稳妥的做法是把预览环境做成黄金路径的一部分：PR 打开时由流水线创建，带 TTL 和配额，用完自动回收；环境上的标签同时用于成本归因和负责人追溯。

合规检查也应该从“上线前审批”前移到模板和 CI 里。与其让评审人逐条对照安全清单，不如用策略即代码把硬性要求表达出来，在创建部署清单时就给出明确原因和修复建议。OPA 1.0 之后 Rego 默认使用 v1 语法，多值规则要写成 `deny contains msg if`，下面是一段简化的策略：

```rego
package portal.deploy

deny contains msg if {
  input.kind == "Deployment"
  not input.metadata.labels["team"]
  msg := "Deployment 缺少 team 标签，无法做成本归因"
}

deny contains msg if {
  input.kind == "Deployment"
  some c in input.spec.template.spec.containers
  endswith(c.image, ":latest")
  msg := sprintf("容器 %s 使用了 latest 标签，请固定版本或 digest", [c.name])
}
```

CI 里的策略检查可以快速反馈，但真正兜底的是集群准入控制：有人绕过流水线直接 `kubectl apply` 时，准入 webhook 仍要执行同一份规则。合规结果要能反馈回门户和助手：哪个检查失败、违反了哪条规范、去哪里看修复示例。只有错误信息足够具体，助手才有机会一次性改对，人也不会把检查当成噪音直接绕过。

## 把平台当产品：指标、边界与安全

平台团队最容易犯的错误，是沉迷于门户功能数量。内部平台也是产品，需要看结果指标：新服务从创建到首次部署的耗时、黄金路径模板采用率、自助操作占比、平台相关工单数量、变更失败率，以及助手参与产生的 PR 返工率。页面访问量意义不大，因为大家可能只是来复制一个链接；工具调用次数也要结合成功率和人工接管率一起看。

同时要守住两条边界。第一，门户不是新的审批中枢。如果每个能力最后都落成“提单等平台团队处理”，只是把分散的入口换了个地方。第二，Agent 接入带来新的安全面：目录内容、文档和仓库里的 README 都可能包含恶意提示，诱导助手执行越权工具调用；工具服务要按最小权限发放令牌，限制外发网络，写操作要求显式确认并保持幂等。编码助手生成的变更也必须有明确的责任人，不能因为“是 AI 写的”就降低评审标准。

平台团队规模不需要很大，但需要同时具备产品意识、基础设施能力和对开发者日常工作的理解。AI 开发门户更像一层统一契约，把已有的软件目录、黄金路径、自助能力和合规规则整理起来，让自动化工具和编码助手都能以受控方式使用它们。

## 参考文档

- [Backstage 文档 — Software Catalog](https://backstage.io/docs/features/software-catalog/)
- [Backstage 文档 — Software Templates](https://backstage.io/docs/features/software-templates/)
- [CNCF Platforms White Paper](https://tag-app-delivery.cncf.io/whitepapers/platforms/)
- [Model Context Protocol Specification — Server Tools](https://modelcontextprotocol.io/specification/2025-06-18/server/tools)
- [Platform Engineering — What are golden paths?](https://platformengineering.org/blog/what-are-golden-paths-a-guide-to-streamlining-developer-workflows)
