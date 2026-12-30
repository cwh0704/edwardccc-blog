---
title: "平台工程与内部开发者平台（IDP）"
date: 2023-12-12 23:43:00
description: "从黄金路径、自助服务与开发者体验出发，梳理内部开发者平台的能力边界、最小可用形态和组织节奏，并总结门户先行、大而全等常见失败模式。"
categories:
  - 云原生
tags:
  - 平台工程
  - IDP
cover: /img/covers/platform-engineering-idp.svg
---

新服务创建涉及仓库、流水线、命名空间、配置、日志和告警，等待常发生在跨团队交接中。门户聚合地址只能减少寻找入口的时间。内部开发者平台（IDP）需要把常见旅程做成可授权、可观察、可恢复的自助流程，让开发者看到结果与失败原因。

<!-- more -->

## 黄金路径与团队契约

黄金路径为常见工作负载提供受维护的默认选择，包括代码骨架、CI、发布、监控和回滚。路径可以有明确主张，但需允许受控偏离。特殊任务采用底层工具时记录责任、支持范围和额外成本，不能将所有需求压进同一个模板。

平台作为内部产品服务开发团队。先选择高频、规则明确的旅程，与少量愿意参与的团队验证；改进等待点后再产品化。目标可以是缩短首次可用部署时间，但它是待验证的目标，不能把门户上线日期当成效率提升证据。

| 形态 | 解决的问题 | 仍需业务团队承担 | 主要失败 |
| --- | --- | --- | --- |
| 门户 | 发现系统与服务信息 | 实际申请和发布 | 入口变多、等待不变 |
| IDP 自助路径 | 组合能力与执行护栏 | 领域逻辑和例外决策 | 部分成功、权限或配额拒绝 |
| 底层工具 | 创建具体基础设施 | 参数、集成与运行责任 | 配置漂移和操作复杂度 |

平台团队维护可复用能力和约束，业务团队拥有领域服务与数据责任。高频标准操作尽量自助，真正例外才进入人工流程；如果每个发布都要平台值班确认，等待只是换了位置。培训与使能工作也需有退出目标，不能永久代替团队操作。

衡量部署频率、变更前置时间、失败率与恢复时间，还要区分新项目和迁移项目。开发者满意度帮助发现隐性认知负荷，门户访问量只作辅助。工具采用和交付改善可能不同步，应保留旅程级证据而非单一总分。

## 目录、脚手架与运行护栏

最小 IDP 包含服务目录、生成入口和受限运行能力。目录记录服务、团队、仓库与依赖，声明随代码维护并由平台同步。自动发现先形成候选，团队确认所有权后再纳入受支持范围，避免导入大量无人维护的实体。

Backstage 的 Component 声明可以连接组织和资源关系，字段是元数据，不会自动创建对应数据库或命名空间。owner 与资源引用要能解析，缺失关系应报告待治理。示例前提是团队、系统和数据库资源已经登记。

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

脚手架固化必需约束，共享 CI 和基础设施模块负责持续维护。生成一次文件不会让旧仓库自动升级，需要记录版本并提供迁移变更。流水线默认测试、镜像检查和发布回滚必须能运行，否则模板只完成了文本生成。

运行护栏包含资源配额、身份、网络范围和密钥注入。权限从可信调用身份判断，不能仅接受表单里的团队名称。创建权、读取权和删除权分别授权，平台进程不应为图方便使用覆盖所有团队的管理员令牌。

密钥由受控配置系统注入，不进入生成仓库、表单回显和任务日志。目录与文档可能暴露内部拓扑，也需按团队授权。拥有服务链接不等于拥有生产访问权，自助入口不能成为绕过底层权限的通道。

## 自助请求的状态与资源账本

### 逻辑请求与单次执行分开

请求记录调用身份、逻辑操作号、模板版本、参数摘要与预算。执行记录保存当前步骤、已创建资源和失败原因。网络超时不证明没有创建成功，重试先查询已有执行状态，再决定继续或补偿，不能用换一个名称逃避幂等检查。

自助流程至少区分待验证、已准入、执行中、成功、失败和拒绝。配额拒绝与内部失败不能混为同一类错误，用户才知道应缩小申请还是等待恢复。部分成功需要显式展示资源身份，不能只显示一个红色失败图标。

这个 JSON 是自定义请求契约，不是 Backstage 或 Kubernetes 的标准对象。示例只开放测试环境创建，每次申请一个环境，团队同时拥有的环境数量设上限。实际 CPU、内存、存储和外部服务费用需要独立预算。

```json
{
  "operation": "create-test-environment",
  "requestId": "synthetic-request-01",
  "owner": "team-checkout",
  "templateVersion": "web-v1",
  "environmentCount": 1,
  "policy": {"maxOwnedEnvironments": 2, "allowProduction": false},
  "onFailure": "remove-only-resources-created-by-this-request"
}
```

平台资源账本和实际基础设施状态定期核对，删除失败不能立即归还配额。回收流程验证资源仍属于原请求且未被业务接管，避免删除共享数据库或人工创建的命名空间。补偿失败时保留待处理状态，配额与资源账本按实际清理结果更新。

权限和配额需在执行前检查，也需防止多实例同时通过。生产实现采用原子预留和唯一约束，单进程计数不能抵御并发争抢。请求参数变化必须产生新的审查结果，同一操作号不能静默切换模板或扩大资源需求。

## 离线回放配额与受限补偿

保存为 `idp_request_fixture.py`，执行 `python3 -I idp_request_fixture.py`。数据全部是合成记录，不调用云 API。已有共享环境不归本次请求，创建失败只删除新环境；成功请求重复提交复用记录，额外请求因配额拒绝。

```python
import hashlib
import json

quota = {"team-checkout": 2}
spaces = {("team-checkout", "shared"): {"operation": "manual"}}
records = {}

def usage(owner):
    return sum(team == owner for team, _ in spaces)

def create(owner, operation, version="web-v1", fail=False):
    if owner not in quota:
        raise ValueError("owner_not_allowed")
    key = (owner, operation)
    digest = hashlib.sha256(json.dumps({"version": version, "count": 1},
                                      sort_keys=True).encode()).hexdigest()
    if key in records:
        if records[key]["digest"] != digest:
            raise ValueError("payload_conflict")
        return records[key]["state"], "reused"
    if usage(owner) >= quota[owner]:
        records[key] = {"digest": digest, "state": "rejected"}
        return "rejected", "quota"
    records[key] = {"digest": digest, "state": "working"}
    resource = (owner, "env-" + operation)
    spaces[resource] = {"operation": operation}
    if fail:
        if spaces[resource]["operation"] == operation:
            del spaces[resource]
        records[key]["state"] = "failed"
        return "failed", "rolled_back"
    records[key]["state"] = "ready"
    return "ready", "created"

state, reason = create("team-checkout", "bad", fail=True)
assert (state, reason) == ("failed", "rolled_back")
assert usage("team-checkout") == 1
print(f"failure={state} usage={usage('team-checkout')} shared=True")
state, _ = create("team-checkout", "ok")
_, repeated = create("team-checkout", "ok")
assert state == "ready" and repeated == "reused" and usage("team-checkout") == 2
print(f"success={state} duplicate={repeated} usage={usage('team-checkout')}")
state, reason = create("team-checkout", "extra")
assert (state, reason) == ("rejected", "quota")
print(f"extra={state} reason={reason}")
for owner, operation, version in [("admin", "new", "web-v1"),
                                  ("team-checkout", "ok", "web-v2")]:
    try:
        create(owner, operation, version)
        raise AssertionError("unauthorized request")
    except ValueError as error:
        print(str(error) + "=rejected")
assert ("team-checkout", "shared") in spaces
```

本地自助请求账本实测输出：

```text
failure=failed usage=1 shared=True
success=ready duplicate=reused usage=2
extra=rejected reason=quota
owner_not_allowed=rejected
payload_conflict=rejected
```

结果验证这组规则下的配额、重复请求与删除归属。共享存在由断言核验，不代表真实基础设施拥有同样标签。实验没有持久化、并发或外部系统，不能证明 RBAC、网络隔离、云端回收与平台交付效率。

失败与配额拒绝在此夹具中是终态，不会自动重试；重新执行需新记录关联原操作并再次检查预算。真实补偿也可能失败，需要专门状态和人工队列。简单字典能够说明预期行为，但不能作为多实例生产实现。

## 维护成本与平台退出路径

平台自身设可用性、任务完成率和支持响应目标，失败分类区分用户输入、策略拒绝与基础设施异常。统计成功率时同时公布各类分母，拒绝和超时单独列出，避免用筛选后的完成比例代替整体请求结果。任务日志限制大小和保留期。

共享模块与模板逐步升级，旧服务提供可审查迁移和旧版本回退。新模板成功生成不能证明旧项目可以直接覆盖，先识别团队自定义部分。所有权由业务团队确认，平台负责兼容与支持范围，不替团队决定业务部署策略。

平台不可用时保留经过授权的底层 CLI、CI 与运行手册路径，审计和预算仍然有效。紧急操作有单独授权与事后核对，不能因门户故障开放管理员权限。已有环境继续运行，创建入口故障不应被扩大成所有业务停机。

小团队可以先指定平台职责，维护目录、共享流水线与基础设施模块，不必立即成立独立平台团队。重复工作和支持负担明确后再扩大能力。离线账本只验证护栏设计，真实价值需要从等待时间、失败恢复和开发者反馈持续观察。

## 参考文档

- [Backstage — Descriptor Format of Catalog Entities](https://backstage.io/docs/features/software-catalog/descriptor-format/)
- [Backstage — Writing Templates](https://backstage.io/docs/features/software-templates/writing-templates/)
- [CNCF Platforms White Paper](https://tag-app-delivery.cncf.io/whitepapers/platforms/)
- [CNCF TAG App Delivery — Announcing the Platform Engineering Maturity Model](https://tag-app-delivery.cncf.io/blog/announcing-the-platform-engineering-maturity-model/)
- [Red Hat — Designing Golden Paths](https://www.redhat.com/en/blog/designing-golden-paths)
