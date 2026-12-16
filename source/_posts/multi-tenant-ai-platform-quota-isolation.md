---
title: "多租户 AI 平台：配额、隔离与审计"
date: 2026-05-22 21:44:00
description: "从租户密钥模型、多层配额、共享推理隔离到成本归因与审计，结合 Redis 令牌桶和 SQL 表结构，说明多租户 AI 平台如何避免单个租户异常拖垮其他租户。"
categories:
  - AI 工程
tags:
  - 多租户
  - AI 平台
cover: /img/covers/multi-tenant-ai-platform-quota-isolation.svg
---

晚上十点，一个租户把批量任务切到默认共享模型池，单分钟请求量冲高，其他租户的在线请求开始排队超时。复盘时我们发现平台只有全局并发上限，没有租户级配额，批处理和在线流量混在同一个队列。多租户 AI 平台真正难的不是发 API Key，而是让一个租户的异常不变成所有人的故障。

<!-- more -->

## 租户、项目与密钥模型

不要把 API Key 直接挂在一级租户上。比较清晰的层级是「租户 → 项目 → Key」：租户对应合同与账单，项目对应一个应用或环境，Key 绑定项目并带模型白名单、过期时间和限流归属。Key 只在创建时展示一次，库里存前缀和哈希，鉴权时通过前缀定位再校验哈希，吊销即时生效。

```sql
CREATE TABLE api_key (
  id          BIGSERIAL PRIMARY KEY,
  tenant_id   BIGINT NOT NULL,
  project_id  BIGINT NOT NULL,
  key_prefix  VARCHAR(12) NOT NULL UNIQUE,
  key_hash    VARCHAR(64) NOT NULL,          -- 高熵随机密钥，存 SHA-256 即可
  allowed_models TEXT[] NOT NULL DEFAULT '{}',
  expires_at  TIMESTAMPTZ,
  revoked_at  TIMESTAMPTZ,
  created_by  VARCHAR(64) NOT NULL
);
```

Key 的权限范围要能收窄到模型、接口类型（在线、批处理、嵌入）和速率级别。管理后台的所有变更都要写审计事件，不能直接改库了事。

## 配额维度与公平性

配额至少分四类：每分钟请求数、每分钟 token 数（输入输出分开算更准）、并发流式请求数、周期费用预算。前三个在网关实时校验，预算按小时或天聚合。实现上常用 Redis 令牌桶加 Lua 原子扣减，流式请求先按 `max_tokens` 预扣，结束时按实际 usage 结算差额。

```lua
-- KEYS[1]=quota:{tenant}:tpm, ARGV[1]=请求预扣token, ARGV[2]=窗口秒数, ARGV[3]=上限
local used = tonumber(redis.call('GET', KEYS[1]) or '0')
local cost = tonumber(ARGV[1])
if used + cost > tonumber(ARGV[3]) then
  return -1
end
redis.call('INCRBY', KEYS[1], cost)
if redis.call('TTL', KEYS[1]) < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[2])
end
return 0
```

预扣的关键是估算要偏保守但不能离谱：预扣 `prompt + max_completion_tokens`，结束后退回未用部分，否则短请求会被误限流。还要把在线交互和离线批处理拆成不同配额池与不同队列，给交互请求预留容量；批处理可以接受排队和更低的优先级，必要时做加权公平队列，避免一个租户的大任务饿死小租户。

## 隔离不是「有租户 ID」就够了

逻辑隔离最便宜：每个租户独立配额、队列和路由，共享推理副本。再往上可以给大租户固定副本或专属 endpoint，或者独立部署一套推理服务。共享 GPU 时，batching 和 KV cache 仍可能让大租户拖慢邻居，所以需要准入控制：当共享池排队时间超过阈值，就限制新请求进入或按优先级丢弃低优请求。

数据面隔离容易被忽略的几处：语义缓存的键必须带租户，或确认内容完全全局通用；向量检索必须在 SQL 或过滤条件里带租户和权限条件，不能先取 top-k 再在应用层过滤；日志、trace、prompt 审计按租户分区存储和授权；降级模型池也要有租户级配额，否则小模型会被一起打爆。若使用多 LoRA 共享基座，适配器加载与隔离同样需要单独校验。

## 成本归因与审计

每一次调用记录请求 ID、租户、项目、Key、模型、输入输出 token、推理 token、实际计费、延迟和追踪 ID，日志异步写入，不能阻塞流式响应。计费要按微单位整数存储，避免浮点误差；重试、降级、缓存命中都要有明确规则：重试成功按一次计，缓存命中按配置决定是否计入。

内容审计采取分级策略：默认只存元数据和脱敏摘要，开启内容留存需要租户授权、加密存储并设置保留期；管理操作、配额调整、Key 吊销、权限变更必须记录操作人、前后值和来源 IP。最后，配额变更走审批和审计，定时任务重置窗口要统一使用 UTC，否则月底对账时各系统对「一天」的定义不同，会很难解释。
