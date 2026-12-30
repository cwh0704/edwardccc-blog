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

门户只保存仓库、流水线和看板的地址，无法回答服务归谁负责，也不能保证新项目具备可发布的配置。Backstage 的软件目录和模板把元数据与创建流程关联起来；黄金路径还需明确权限、产物版本和失败后的补偿，不能止于生成几个文件。

<!-- more -->

## 目录、模板与插件的职责

软件目录用 Component、API、Resource、System、Group 等实体及关系描述服务。`catalog-info.yaml` 通常随代码维护，目录同步并处理它，插件围绕实体展示相关系统信息。目录是元数据入口，不是部署系统，也不能独自保证外部资源存在。

实体身份由种类、命名空间和名称共同确定。相同名字出现在不同命名空间可以有不同含义，导入时需检查来源与所有权。自动发现得到的是候选数据，不应未经确认就将仓库访问者设成服务责任人。

Scaffolder 按模板参数执行有序动作，TechDocs 将文档构建产物挂到实体页面。目录、生成流程和文档存储各有失败路径：仓库创建成功不等于目录同步成功，目录已登记也不代表文档已经构建。

| 能力 | 负责内容 | 依赖事实 | 权限边界 |
| --- | --- | --- | --- |
| 软件目录 | 身份、所有权与关系 | 声明及同步结果 | 不自动授予外部资源权限 |
| Scaffolder | 参数与创建动作 | 动作、骨架和集成配置 | 服务端逐步授权 |
| TechDocs | 文档构建与展示 | 仓库、构建产物和存储 | 读取权限独立检查 |
| 外部插件 | 实体相关系统信息 | 外部接口与标识映射 | 不共享万能管理员令牌 |

后端插件通过服务依赖装配，共用身份、读取与配置等能力。插件之间存在版本和接口约束，新增一个面板还会增加升级与授权成本。先确定高频旅程，再决定插件范围，避免门户因为浅集成过多而难以维护。

实体 owner 表示责任归属，不会自动变成外部仓库、集群或文档的访问策略。登录身份需要映射到可核验的团队，插件再按具体动作授权。不能因为目录里声明某团队负责服务，就允许它使用平台所有资源或读取其他团队的文档。

## 黄金路径的生成契约

黄金路径为常见服务提供受维护的默认选择：目录声明、共享 CI、镜像与部署约束、日志监控和运行手册。例外通道需记录偏离原因、责任与有效期，不通过强迫所有工作负载使用同一个骨架来隐藏需求差异。

### 模板版本与权限分别验证

模板结构采用 `v1beta3`。示例的 GitLab 主机是结构样例，动作需预先安装并配置集成，骨架目录需准备完成；没有运行 Backstage 或创建仓库。服务名表单校验方便输入，后端还必须再次校验并检查调用人是否有权选择 owner。

```yaml
apiVersion: scaffolder.backstage.io/v1beta3
kind: Template
metadata:
  name: java-service
  title: Java 后端服务
  description: 基于标准骨架创建服务并注册目录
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

`catalog:register` 使用发布步骤的仓库内容地址，不是工作目录。模板、骨架和共享 CI 都记录不可变版本，不能只锁住模板却从浮动分支拉骨架。凭据留在后端集成中，不写入参数、生成文件或任务日志。

仓库和骨架来源限定到批准的集成，不接受任意参数拼成读取地址。参数进入文件、命令或仓库名称时分别校验，模板表单通过不能证明这些目标安全。骨架包含可执行构建脚本，更新前需要审查和受限测试，避免生成流程继承不受控代码。

一份生成后的实体声明保持明确所有权与引用，前提是 Group、System、Resource 和 API 已在目录存在。字段通过不等于引用正确，孤立关系要作为待修复状态展示，不能默认为依赖不存在。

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
    - resource:default/orders-mysql
  providesApis:
    - api:default/order-api-v1
```

生成配置需要和实际发布结果核对。声明生产生命周期只是元数据，不说明服务已运行；依赖关系也不替代运行时健康检测。技术文档来自仓库内容，构建进程不能继承部署管理员权限，文档读取与仓库读取分别授权。

## 目录治理与模板维护

目录所有权来自真实团队与责任契约，定期核对下线服务、改名团队和失效仓库。自动扫描不应无条件覆盖经确认的 owner；冲突保留来源并进入处理队列，避免门户把错误信息包装成单一可信事实。

注册与目录处理存在不同阶段。注册请求成功后，还需确认预期实体出现、来源正确、owner 和关系能够解析，才报告创建旅程完成。同步延迟时展示等待状态而非重复注册，失败时保留原始来源和处理结果，方便判断是权限、格式还是关系问题。

共享 CI 与基础设施模块独立维护，生成仓库记录模板版本并具备迁移路径。模板更新只影响新生成项目，旧项目不会自动升级。迁移使用可审查的变更和回退记录，不能批量覆盖团队已修改的业务代码。

模板测试分为字段契约、生成文件和外部动作三层。离线测试可以检查名称、owner 和产物内容，隔离集成测试再检查仓库、注册和流水线。外部动作有副作用，测试项目使用专门空间与清理规则，不复用生产发布凭据。

TechDocs 构建成本与读取路径分开管理。将构建放在受限 CI 中，发布静态产物，服务端只获得所需读取权限。文档可能含内部地址或客户信息，目录可见不意味着所有文档都应公开，索引也要符合相同权限范围。

## 离线回放生成与注册失败

保存为 `golden_path_fixture.py`，执行 `python3 -I golden_path_fixture.py`。夹具模拟仓库创建与目录注册，不调用真实动作。第一次注册失败保留已创建的仓库，第二次复用它；临时文件仅用于检查生成契约，JSON 表示实体字段，不验证 Backstage 解析器。

```python
import json
import pathlib
import re
import tempfile

repos = {}
catalog = {}
owners = {"group:default/order-team"}

def create(name, owner, fail_register=False):
    if not re.fullmatch(r"[a-z][a-z0-9-]{2,20}", name):
        raise ValueError("invalid_name")
    if owner not in owners:
        raise ValueError("owner_not_allowed")
    if name in repos and repos[name]["owner"] != owner:
        raise ValueError("ownership_conflict")
    repos.setdefault(name, {"owner": owner, "template": "v1"})
    if fail_register:
        return "register_failed"
    entity = {"apiVersion": "backstage.io/v1alpha1", "kind": "Component",
              "metadata": {"name": name},
              "spec": {"owner": owner, "type": "service", "lifecycle": "experimental"}}
    catalog.setdefault(name, entity)
    return "ready"

assert create("order-api", "group:default/order-team", True) == "register_failed"
print(f"first=register_failed repos={len(repos)} catalog={len(catalog)}")
assert create("order-api", "group:default/order-team") == "ready"
assert create("order-api", "group:default/order-team") == "ready"
assert len(repos) == len(catalog) == 1
print(f"retry=ready repos={len(repos)} catalog={len(catalog)}")
with tempfile.TemporaryDirectory() as directory:
    root = pathlib.Path(directory)
    (root / "catalog-info.json").write_text(json.dumps(catalog["order-api"]), encoding="utf-8")
    (root / "mkdocs.yml").write_text("site_name: order-api\n", encoding="utf-8")
    (root / "docs").mkdir()
    (root / "docs/index.md").write_text("# Order API\nSynthetic runbook\n", encoding="utf-8")
    generated = json.loads((root / "catalog-info.json").read_text())
    assert generated["spec"]["owner"] in owners
    assert generated["metadata"]["name"] == "order-api"
    print("generated_contract=valid files=3")
for name, owner in [("../escape", "group:default/order-team"),
                    ("new-api", "group:default/admin")]:
    try:
        create(name, owner)
        raise AssertionError("unauthorized generation")
    except ValueError as error:
        print(str(error) + "=rejected")
```

本地生成契约与副作用账本实测输出：

```text
first=register_failed repos=1 catalog=0
retry=ready repos=1 catalog=1
generated_contract=valid files=3
invalid_name=rejected
owner_not_allowed=rejected
```

结果验证本地名称与 owner 护栏、重试不重复创建和部分成功的状态可见。字典未实现事务与并发保护；插件权限、模板引擎、GitLab、TechDocs 构建及真实目录同步均未验证，需在专门环境中测试。

## 预算、补偿与升级退路

每次创建设置步骤超时、输出大小和总任务预算。发布成功、注册失败时记录仓库身份和请求摘要，重试先查已有资源，再继续未完成步骤；不因重试换名称创建第二份仓库。外部系统之间没有统一事务，补偿必须按动作定义。

清理只删除本次请求确实创建且仍未被接管的资源。团队已经提交代码、已有流水线运行或共享资源被引用时，自动删除可能扩大损失，应转人工。任务日志保留短期审计证据，不输出访问令牌和完整配置秘密。

补偿本身也可能失败，创建、注册和清理分别记录状态，保留待人工处理的资源。多实例执行使用统一请求身份和原子执行权，单进程字典无法阻止并发重复创建。超时后先核对外部事实，再决定补偿，不能依据本地连接中断立即删除仓库。

插件升级在独立环境核对身份解析、目录关系、模板动作与文档读取，新旧版本保留迁移与回退配置。黄金路径不满足特殊需求时允许受控偏离，平台团队提供支持边界，业务团队承担自己的领域配置与运行责任。

效果衡量首次可用部署的时间、创建失败分类和迁移完成情况，门户访问量只作辅助。离线夹具不能证明交付效率提高，真实采用与失败数据需要持续记录。没有维护资源时缩小支持路径，优先维护可验证的目录和共享模板。

## 参考文档

- [Backstage — Descriptor Format of Catalog Entities](https://backstage.io/docs/features/software-catalog/descriptor-format/)
- [Backstage — Writing Templates](https://backstage.io/docs/features/software-templates/writing-templates/)
- [Backstage — TechDocs Architecture](https://backstage.io/docs/features/techdocs/architecture/)
- [Backstage — Backend Services](https://backstage.io/docs/backend-system/architecture/services/)
- [What the Heck is Backstage Anyway?](https://engineering.atspotify.com/2020/03/what-the-heck-is-backstage-anyway)
