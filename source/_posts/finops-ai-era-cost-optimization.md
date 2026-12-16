---
title: "成本优化：FinOps 在 AI 时代的落地"
date: 2026-10-06 22:35:00
description: "围绕 GPU、推理 token、存储与网络成本，讨论 AI 时代如何做成本归因、单位经济分析、预算控制与优化闭环，并避开只砍资源不顾质量的误区。"
categories:
  - 云原生
tags:
  - FinOps
  - 成本优化
cover: /img/covers/finops-ai-era-cost-optimization.svg
---

云成本治理早些年的主题大多是 Kubernetes 的资源 request 设置、自动扩缩容和闲置实例回收。现在账单里增长最快的部分换成了 GPU 实例和模型推理，归因方式和传统计算资源完全不同：一张卡可能同时服务多个团队，一次请求的成本取决于输入输出 token 数、是否命中缓存、模型路由，而不是占用了多少核时。继续用“按命名空间分摊节点费用”的老办法，推理成本就会变成一个大黑箱。

FinOps 在 AI 时代的落地，比较实际的路径是先把成本翻译成单位经济，再建立归因、预算和优化闭环。

<!-- more -->

## 从资源账单到单位经济

FinOps 的核心在于让花出去的每一笔钱都能对应到业务价值，而不只是把账单压低。传统云资源看实例、磁盘和流量，AI 负载还需要增加几个维度：团队、业务线、模型、请求类型、租户。最终和业务负责人讨论的不该只是“这个月 GPU 花了多少”，而是“每千次请求成本多少、每百万输出 token 成本多少、单位活跃用户的推理成本是多少”。

推理网关是获取这些数据的关键位置。网关天然知道调用方身份、使用的模型、输入输出 token 数、缓存命中、延迟和状态；这些字段按请求记入日志，再与模型单价关联，就能得到接近实时的成本视图，最后再与云账单对账。下面是一段示例 SQL，演示如何按团队和模型拆分一周的 token 成本：

```sql
SELECT
    team,
    model,
    sum(uncached_prompt_tokens) AS prompt_tokens,
    sum(cached_prompt_tokens)   AS cached_tokens,
    sum(completion_tokens)      AS completion_tokens,
    round(sum(
        uncached_prompt_tokens / 1e6 * prompt_price_per_m +
        cached_prompt_tokens   / 1e6 * cached_price_per_m +
        completion_tokens      / 1e6 * completion_price_per_m
    ), 2) AS cost_usd
FROM llm_request_usage
WHERE event_date >= today() - 7
GROUP BY team, model
ORDER BY cost_usd DESC;
```

计价维度必须和供应商的计费口径一致。缓存命中的输入 token 通常比普通输入便宜，但如果把 `prompt_tokens` 总量和缓存 token 同时乘单价相加，就会重复计费；部分供应商对缓存写入还收溢价，计费表要区分缓存读、缓存写和普通输入。失败的调用和重试也可能消耗 token，日志里要保留状态和请求 ID，否则成本会被系统性低估；推理模型的思考 token 也要确认是按输入还是输出计费。示例表假设这些字段已经拆分好，真实落地时通常需要在网关侧统一规范化。

## GPU 成本：利用率之外还要看有效产出

GPU 账单的优化不能只盯着利用率。常见的情况是平均利用率很高的卡吞吐却上不去，因为请求长度分布很不均衡，长上下文把 KV cache 占满，后面的请求排队；也有利用率只有三四成的卡，单位 token 成本反而更低，因为批处理做得好、输出稳定。

因此至少要看三组指标：GPU 的利用率与显存使用、推理服务的吞吐与排队时间、单位 token 成本。GPU 侧常用 DCGM exporter 的 `DCGM_FI_DEV_GPU_UTIL`、`DCGM_FI_DEV_FB_USED`；推理引擎侧以 vLLM 为例，`vllm:num_requests_running`、`vllm:num_requests_waiting` 反映排队，`vllm:kv_cache_usage_perc`（0 到 1 的比例）反映 KV cache 压力，`vllm:time_to_first_token_seconds` 和 `vllm:request_time_per_output_token_seconds` 描述延迟，`vllm:generation_tokens_total` 和 prefix cache 命中计数用来算吞吐与缓存收益。核算单位成本时，用“每小时 GPU 成本除以每小时实际输出 token 数”比看利用率更接近业务语言；成本要能从账单或内部计价表关联进来，而不是手填一个常数。

```promql
# 示意图：窗口内 GPU 成本 / 窗口内生成 token 数
# 假设 kube-state-metrics 和 node_hourly_cost 已按 node 标签对齐
sum(kube_node_status_capacity{resource="nvidia_com_gpu"} * on(node) node_hourly_cost)
/
sum(increase(vllm:generation_tokens_total[1h]))
```

优化手段按收益和风险可以排个优先级：

| 手段 | 主要收益 | 风险与验证 |
| --- | --- | --- |
| 连续批处理与调度参数调优 | 提升吞吐，降低单 token 成本 | 需压测尾延迟，关注长请求对短请求的影响 |
| 量化与更适配的推理引擎 | 显存占用下降，可部署更大模型或更多副本 | 用评测集验证质量，尤其看长尾任务 |
| 模型路由（小模型处理简单请求） | 显著降低平均单价 | 路由规则与评测要可解释，防止质量静默下降 |
| 显存共享与分时复用 | 提高闲置卡利用率 | 注意隔离、显存溢出和性能抖动 |
| 预留与竞价实例搭配 | 降低训练与稳定推理的单价 | 训练需断点续训，竞价回收会影响交付时间 |

显存共享要特别小心归因：MIG 能提供相对独立的显存和故障隔离，但切分粒度受硬件限制；时间片复用和 MPS 的隔离更弱，邻居争抢显存或算力时单租户指标容易失真。监控侧可以把 GPU 指标按命名空间聚合，观察哪些团队占用了卡却几乎没有推理请求。这类“占而不用”的预留通常意味着调度策略或资源申请流程有问题，比单纯利用率低更值得优先处理。

## 归因、预算与组织闭环

AI 时代的成本治理有一个现实难题：共享推理池。多个业务共用一组 GPU 和网关时，按申请配额分摊会让先申请的人吃亏，按实际消耗分摊又受批处理策略影响。比较实际的原则是：可计量的变动成本按实际用量归因，固定或共享成本按事先约定规则分摊并在月度复盘时调整。GPU 预留的闲置成本归给发起预留的团队，能减少囤卡；向量库和对象存储按集合、桶或租户打标签归因；跨区流量和外部 API 费用单独列出。展示口径和真实扣费口径要区分清楚，否则财务和工程会围绕数字反复扯皮。

预算是把成本治理变成日常工作的抓手。与其月底被账单吓一跳，不如在网关和平台上设置分层控制：成本达到月预算的 70% 和 90% 时通知负责人；对研发和测试环境设置 token 上限和最大输出长度；对 Agent 类应用单独限制最大步数和重试次数，因为它们很容易在一次异常循环里消耗远超预期的 token。下面是一份示意性的预算策略：

```yaml
budgets:
  - team: search-qa
    monthly_usd: 8000
    alert_at: [0.7, 0.9]
    hard_limit: false
    default_model: "small-chat"
    max_output_tokens: 1024
    disallow_models: ["large-reasoning"]
  - team: agent-platform
    monthly_usd: 15000
    alert_at: [0.6, 0.85]
    hard_limit: true
    fallback_model: "medium-chat"
    max_agent_steps: 8
```

硬限制要慎用：直接切断核心业务的调用，可能带来更严重的可用性和收入损失。更稳妥的做法是降级到更小模型、缩短输出或要求人工确认，同时把异常告警发给 owner。离线批处理任务适合走批处理接口或延长队列等待以换取更低单价；在线交互则要守住首 token 延迟，优化方向完全不同。预算和告警数据最好能在团队自己的看板上看到，而不是只存在于财务邮件里。

FinOps 还需要固定的节奏：每周发布按团队和产品的成本看板，每月与业务负责人做一次回顾，讨论异常增长、优化进展和下月容量规划；每季度重新审视预留实例和供应商协议。只有把成本和技术指标（延迟、错误率、质量评测）放在同一张表里，讨论才不会变成单纯的砍预算。

## 边界与容易走偏的地方

- **不要用质量换成本**：先确定可接受的质量门槛，再优化单价。用小模型路由或量化前，要有评测集兜底，避免线上答案静默变差。
- **单位成本比总账单可靠**：业务增长时总成本上涨很正常，如果单位成本在下降，说明效率在改善。
- **数据延迟与对账**：云账单通常有延迟，内部统计用于快速决策，财务口径用于结算，两者要能解释差异；折扣、赠金和税费要单独处理。
- **日志里的隐私**：token 计量只需要请求 ID、模型、数量、耗时和归属，不要把完整 prompt 落盘；必要时先做脱敏。
- **不要忽略存储与网络**：向量索引、模型权重、日志留存和跨区流量常常是小刀割肉式的长期支出，且比 GPU 更难被人注意到。

AI 时代的 FinOps，本质上是把工程系统和财务语言接起来。每次请求、每张 GPU、每个索引都能被归因到具体的人和业务，优化才有讨论基础；单位成本和质量、延迟一起被度量，成本优化才不会沦为只看数字的短期运动。

## 参考文档

- [FinOps Framework — Allocation Capability](https://www.finops.org/framework/capabilities/allocation/)
- [FinOps Foundation — AI FinOps Overview: Managing AI Cost and Usage](https://www.finops.org/wg/finops-for-ai-overview/)
- [FinOps Foundation — Optimizing GenAI Usage: A FinOps Perspective on Cost, Performance, and Efficiency](https://www.finops.org/wg/optimizing-genai-usage/)
- [Kubernetes 文档 — Resource Management for Pods and Containers](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/)
- [vLLM 文档 — Metrics](https://docs.vllm.ai/en/latest/design/metrics.html)
