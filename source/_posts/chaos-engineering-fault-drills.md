---
title: "混沌工程与故障演练：从脚本到平台"
date: 2026-09-25 23:55:00
description: "从故障假设、稳态指标和爆炸半径出发，讲清 Chaos Mesh 实验编排、自动中止、清理与权限治理，以及混沌工程从零散脚本演进为常态化平台的关键环节。"
categories:
  - 架构与分布式
tags:
  - 混沌工程
  - 稳定性
cover: /img/covers/chaos-engineering-fault-drills.svg
---

早期做故障演练，常见方式是登录测试机手动注入：kill 一个进程，用 tc 给网络加延迟，或者在 iptables 里丢包。手工演练结束忘了清理 tc 规则，测试环境网络抖动一整天，大家还以为是基础设施问题的情况并不少见。脚本化的演练最大的问题不在技术难度，而在不可复现、没有边界、没有自动恢复，也无法说明结果算不算通过。

把演练从“临时脚本”做成平台，核心是让实验变成声明式的：有稳态假设、有爆炸半径、有自动中止和记录，任何一次演练都能回放和复盘。下面梳理这套演进的思路和落地细节。

<!-- more -->

## 从故障假设开始，而不是从工具开始

混沌工程最常见的误区，是先想“今天用哪个注入工具”，而不是先问“系统在什么条件下仍然算正常”。一个合格的实验应当包含三部分：

1. **假设**：在某个依赖变慢或部分实例失效时，核心接口的延迟和错误率仍能维持在目标内，降级策略按预期生效。
2. **稳态指标**：用可观测数据定义“正常”，例如核心下单接口 P99 低于 500ms、5xx 比例低于 1%、补偿任务积压不持续增长。
3. **中止条件**：稳态一旦被破坏到什么程度立即停止注入，例如错误率连续一分钟超过 5%，或合成拨测失败。

爆炸半径必须显式约定：先在隔离的演练环境或专用节点池进行，再按命名空间、标签选择器、Pod 比例逐步扩大；生产环境的实验要避开业务高峰、限制持续时间、准备好一键停止和人工值班。不要把“注入成功”当作演练成功，真正的产出是发现了哪些隐藏耦合、降级缺失或监控盲区。

## 用声明式实验替代一次性脚本

Kubernetes 环境中，Chaos Mesh 这类工具把故障注入变成了自定义资源。实验对象里写清楚选择器、动作、持续时间和作用方向，控制器负责下发和恢复。下面是一个给库存服务访问 Redis 的路径注入延迟的实验示例：

```yaml
apiVersion: chaos-mesh.org/v1alpha1
kind: NetworkChaos
metadata:
  name: inventory-redis-delay
  namespace: staging
spec:
  action: delay
  mode: all
  selector:
    namespaces: ["staging"]
    labelSelectors:
      app: inventory
  direction: to
  target:
    mode: all
    selector:
      namespaces: ["staging"]
      labelSelectors:
        app: redis
  delay:
    latency: "200ms"
    correlation: "25"
    jitter: "50ms"
  duration: "10m"
```

周期性演练不再依赖旧版本里的 `scheduler` 字段，而是用独立的 `Schedule` 资源包一层：在 `spec.schedule` 里写 cron 或 `@every 168h`，用 `historyLimit` 控制保留的历史实验数，用 `concurrencyPolicy: Forbid` 防止上一轮还没结束就叠加下一轮，并把上面的实验内容放到 `spec.networkChaos` 下。一个最小示例如下：

```yaml
apiVersion: chaos-mesh.org/v1alpha1
kind: Schedule
metadata:
  name: inventory-redis-delay-weekly
  namespace: staging
spec:
  schedule: "@every 168h"
  historyLimit: 2
  concurrencyPolicy: Forbid
  type: NetworkChaos
  networkChaos:
    action: delay
    mode: all
    selector:
      namespaces: ["staging"]
      labelSelectors:
        app: inventory
    direction: to
    target:
      mode: all
      selector:
        namespaces: ["staging"]
        labelSelectors:
          app: redis
    delay:
      latency: "200ms"
      correlation: "25"
      jitter: "50ms"
    duration: "10m"
```

声明式的好处是可以进 Git、走评审，也能在 CI 里做单元验证，但工具只是执行器，演练平台还要在它周围补齐能力：参数合法性校验（例如单次持续时间不得超过 15 分钟）、配额（同一时间只允许有限个实验）、目标黑名单（禁止选中 kube-system、存储组件和控制面），以及实验前后的检查。Chaos Mesh 的 Workflow 可以把多个实验按串行、并行编排并设置截止时间，适合“先注入延迟，再验证降级，最后恢复”的组合场景，但稳态判断和审批流仍需要平台自己补。

## 稳态校验与自动中止

如果实验期间没人盯着仪表盘，注入就变成了碰运气。可以用一段轮询脚本在演练窗口内不断检查关键指标，超过阈值就主动终止实验并标记失败。下面是在本地测试环境通过 Prometheus 查询错误率和 P99 的示意命令：

```bash
# 每 30 秒采样一次，错误率超过 2% 立即中止（示例环境）
for i in $(seq 1 20); do
  p99=$(curl -sG 'http://127.0.0.1:9090/api/v1/query' \
    --data-urlencode 'query=histogram_quantile(0.99, sum by (le) (rate(http_server_requests_seconds_bucket{app="order",env="staging"}[2m])))' \
    | python3 -c 'import json,sys; r=json.load(sys.stdin)["data"]["result"]; print(r[0]["value"][1] if r else "NaN")')
  err=$(curl -sG 'http://127.0.0.1:9090/api/v1/query' \
    --data-urlencode 'query=sum(rate(http_server_requests_seconds_count{app="order",status=~"5.."}[2m])) / sum(rate(http_server_requests_seconds_count{app="order"}[2m]))' \
    | python3 -c 'import json,sys; r=json.load(sys.stdin)["data"]["result"]; print(r[0]["value"][1] if r else "NaN")')
  echo "$(date +%T) p99=${p99}s error_rate=${err}"
  if [ "$err" = "NaN" ] || [ "$p99" = "NaN" ]; then
    echo "指标缺失，按保守策略中止"; exit 133
  fi
  awk -v e="$err" 'BEGIN { exit !(e > 0.02) }' && { echo "触发中止条件，停止实验"; exit 133; }
  sleep 30
done
```

这里用的是 Micrometer 风格的 `http_server_requests_seconds_count`（Timer 导出的是 `_count`，不是 `_total`），换成其他指标库时名字和状态码标签要相应调整。平台化之后，这个检查应由编排控制器统一执行：把稳态查询和阈值写进平台实验配置，后台周期评估，失败就删除对应的混沌资源触发恢复，并把结果写入实验记录。恢复后还要验证两件事：注入规则确实清理干净，系统指标在合理时间内回到基线。

## 平台化：流程、权限与常态化

演练从脚本走向平台，核心是把它嵌入研发流程，而不是多装一个工具。

- **实验目录**：把验证过的故障场景沉淀为模板，例如“下游超时”“单实例宕机”“消息积压”“DNS 解析失败”，每个模板带假设、所需环境、推荐稳态指标和预期降级行为。
- **权限与审批**：测试环境可由服务 owner 自助发起；生产环境必须经过审批，并且实验选择器、时长、影响范围受策略限制。Chaos Mesh 的守护进程以高权限运行在节点上，对它的 RBAC 和镜像来源要按特权组件管理；用户只应拿到命名空间内创建特定混沌资源的权限，避免变成任意代码执行入口。
- **与发布和演练日结合**：每月安排固定的故障演练窗口，选取一两条核心用户旅程做端到端验证；新引入关键依赖时，把对应的故障实验加入回归套件。实验结果与变更评审、应急预案更新关联，而不是做完就散。
- **结果与复盘**：每次演练生成记录，包含假设是否成立、观察到的异常、发现的问题、改进项和负责人。失败的实验同样有价值，尤其要区分“系统没扛住”和“实验本身配置错误”。

## 常见坑点与边界

- **注入组件自身搞挂集群**：节点级 CPU/内存压力或 DNS 故障可能影响同节点其他租户。生产节点池要隔离，控制面组件明确排除。
- **归因被其他事件干扰**：实验窗口内不要和发布、扩缩容或定时任务重叠，否则指标波动说不清来源。
- **只看基础设施指标**：CPU 没涨不代表业务没事，要同时看用户旅程的成功率、延迟和业务量指标。
- **残留状态**：网络规则、临时 Pod、挂载的卷都需要清理路径；依赖控制器 finalizer 也要定期检查遗留资源。
- **不要把生产当实验室**：破坏性强的实验先在独立环境证明可控，再逐步提高真实度；对客户有影响的场景需要提前评估并准备回滚。
- **缺少稳态定义就没有学习**：没有事前指标，演练就只是制造了一次故障，无法转化为工程改进。

混沌工程的目标是在可控代价下验证系统假设，故障强度本身不是成绩。当实验能被审批、编排、监控和复盘，团队讨论稳定性时才会从“希望它没事”变成“我知道它在什么情况下会怎样”。

## 参考文档

- [Chaos Mesh 文档 — Create Chaos Mesh Workflow](https://chaos-mesh.org/docs/create-chaos-mesh-workflow/)
- [Chaos Mesh 文档 — Define Scheduling Rules](https://chaos-mesh.org/docs/define-scheduling-rules/)
- [Chaos Mesh 文档 — Simulate Pod Faults](https://chaos-mesh.org/docs/simulate-pod-chaos-on-kubernetes/)
- [Google SRE Book — Testing for Reliability](https://sre.google/sre-book/testing-reliability/)
- [Gremlin — Chaos Engineering: the history, principles, and practice](https://www.gremlin.com/community/tutorials/chaos-engineering-the-history-principles-and-practice)
