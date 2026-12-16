---
title: "多租户 AI 平台：配额、隔离与审计"
date: 2026-05-22 21:44:00
description: "共享模型池里，单个租户的批量任务就可能拖垮在线请求。从租户密钥模型、按 token 的令牌桶配额、数据面隔离到成本归因与不可篡改审计，说明多租户 AI 平台的设计要点。"
categories:
  - AI 工程
tags:
  - 多租户
  - AI 平台
cover: /img/covers/multi-tenant-ai-platform-quota-isolation.svg
---

共享模型池里，一个租户的批量任务突然把并发拉满，其他租户的在线请求开始排队超时，这是多租户 AI 平台最典型的事故形态。平台只有全局并发上限、没有租户级配额，批处理和在线流量混在同一个队列，结果单个租户的异常很快变成所有人的故障。发 API Key 只是入口，真正难的是配额、隔离、审计和成本归因。

<!-- more -->

## 租户、项目与密钥模型

不要把 API Key 直接挂在一级租户上。比较清晰的层级是“租户 → 项目 → Key”：租户对应合同与账单，项目对应一个应用或环境，Key 绑定项目并带模型白名单、接口类型、过期时间和速率等级。Key 只在创建时展示一次，库里存前缀和哈希，鉴权时通过前缀定位再校验哈希，吊销要能及时生效。高熵随机密钥直接存 SHA-256 足够，不需要像用户密码那样加盐慢哈希，但比较要用常量时间比较，避免时序侧信道。

```sql
CREATE TABLE api_key (
  id             BIGSERIAL PRIMARY KEY,
  tenant_id      BIGINT NOT NULL,
  project_id     BIGINT NOT NULL,
  key_prefix     VARCHAR(12) NOT NULL UNIQUE,
  key_hash       CHAR(64)    NOT NULL,          -- 高熵随机密钥，SHA-256 十六进制
  allowed_models TEXT[] NOT NULL DEFAULT '{}',
  allowed_scopes TEXT[] NOT NULL DEFAULT '{}',  -- online / batch / embedding
  rate_tier      VARCHAR(16) NOT NULL DEFAULT 'standard',
  expires_at     TIMESTAMPTZ,
  revoked_at     TIMESTAMPTZ,
  created_by     VARCHAR(64) NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

权限范围最好能收窄到模型、接口类型和速率等级，批量 Key 不允许调到在线池，嵌入 Key 不允许调用生成接口。鉴权结果通常有本地缓存，吊销要配合短 TTL 或广播失效事件，否则租户被吊销后还能在节点上继续用。Key 轮换要支持新旧密钥重叠一段时间。管理后台的所有变更都要写审计事件，不能直接改库了事。

## 配额维度与公平性

配额至少分四类：每分钟请求数、每分钟 token 数（输入输出可加权或分开算）、并发流式请求数、周期费用预算。前三个在网关实时校验，预算按小时或天聚合，另外可以给每个租户加日 token 上限防止预算校验延迟被钻空子。实现上常用 Redis 令牌桶加 Lua 原子扣减，流式请求先按输入 token 加 `max_completion_tokens` 预扣，结束时按实际 usage 结算并退回差额。超时或客户端取消时，上游可能已经产生部分费用，结算不能一律当成零消耗。

```lua
-- KEYS[1] = quota:{tenant}:{bucket}，同一租户的多个桶用 hash tag 落在同一 slot
-- ARGV[1] = capacity, ARGV[2] = refill_per_second, ARGV[3] = cost, ARGV[4] = idle_ttl_ms
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local data = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local capacity = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local tokens = tonumber(data[1])
local ts = tonumber(data[2])
if tokens == nil then
  tokens = capacity
  ts = now
end
local elapsed = math.max(0, now - ts) / 1000
tokens = math.min(capacity, tokens + elapsed * rate)
if tokens < cost then
  redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', now)
  redis.call('PEXPIRE', KEYS[1], ARGV[4])
  return -1
end
tokens = tokens - cost
redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', KEYS[1], ARGV[4])
return 1
```

脚本里用 Redis 自己的 `TIME` 而不是网关机器传时间，避免多实例时钟漂移；同一请求涉及 RPM、TPM、并发多个桶时，要在同一个脚本里全部检查成功后再一起扣减，否则只扣了一半会很难对账。预扣要保守但不能离谱：按 `prompt + max_completion_tokens` 预扣，结束后退回未用部分，否则短请求会被误限流。被限流时返回 429，带上 `Retry-After` 和命中的配额类型，租户才能自助排查。

还要把在线交互和离线批处理拆成不同配额池与不同队列，给交互请求预留容量；批处理可以接受排队和更低优先级，配合加权公平队列，避免一个租户的五千个任务排在另一个租户一个请求前面。Provider 侧如果支持按项目或 workspace 设独立限额，可以给大租户单独配置，但那只能限制大租户，不保证小租户有专属容量，真正的隔离还得靠平台自己的分池与预留。

## 隔离不是「有租户 ID」就够了

逻辑隔离最便宜：每个租户独立配额、队列和路由，共享推理副本。再往上可以给大租户固定副本或专属 endpoint，或者独立部署一套推理服务。共享 GPU 时，批处理拼批和 KV Cache 仍可能让大租户拖慢邻居，所以需要准入控制：共享池排队时间超过阈值就限制新请求进入，按优先级丢弃低优请求。多 LoRA 共享基座时，适配器加载、缓存和路由也要按租户校验，别把 A 租户的适配器挂到 B 租户的请求上。

数据面隔离更容易被忽略。语义缓存的键必须带租户，或者确认内容完全全局通用；向量检索要在索引查询或命名空间层就带租户和权限条件，不能先取全库 top-k 再在应用层过滤，否则不仅浪费召回名额，结果数量、分数分布和耗时也会泄露其他租户的信息。日志、trace、prompt 审计按租户分区存储和授权；降级模型池也要有租户级配额；对象存储和缓存同样按租户前缀隔离。

关系库里存元数据、提示词模板和配置的表，可以用行级安全（RLS）兜底，避免某个查询忘了写 `tenant_id` 条件：

```sql
ALTER TABLE prompt_template ENABLE ROW LEVEL SECURITY;
ALTER TABLE prompt_template FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON prompt_template
  USING (tenant_id = current_setting('app.tenant_id')::bigint)
  WITH CHECK (tenant_id = current_setting('app.tenant_id')::bigint);

-- 每个事务开始后、查询之前执行，SET LOCAL 随事务结束自动失效
SET LOCAL app.tenant_id = '42';
```

`FORCE ROW LEVEL SECURITY` 让表属主也受策略约束，但超级用户和带 `BYPASSRLS` 的角色仍可绕过，所以应用连接必须使用普通角色。连接池场景要用事务级 `SET LOCAL`，不要用会话级 `SET`，否则连接归还池子后租户上下文可能串到下一个请求。

## 成本归因与审计

每一次调用记录请求 ID、租户、项目、Key、模型、输入输出 token、缓存命中 token、推理 token、实际计费、延迟、供应商和追踪 ID，日志异步写入，不能阻塞流式响应。计费要按微单位整数存储，避免浮点误差；重试、降级、缓存命中、限流拒绝都要有明确规则：重试成功按一次计，缓存命中按配置决定是否计入，失败但已产生 token 的请求也要记录。按小时和按天把平台账本与供应商账单对账，否则成本归因很快会失真。

内容审计采取分级策略：默认只存元数据和脱敏摘要，开启内容留存需要租户授权、加密存储并设置保留期，删除流程要同时覆盖日志、缓存、向量索引和备份策略。管理操作、配额调整、Key 吊销、权限变更、提示词模板修改必须记录操作人、租户、动作、前后值、来源 IP 和请求 ID。审计日志应当是追加写入、防篡改的，比如哈希链或对象存储的合规保留模式，应用自身的服务账号不能改写历史。配额窗口、账单周期和定时重置统一使用 UTC，否则月底对账时各系统对“一天”的定义不同，会很难解释。

配额、隔离和审计最终都要落到可演练的制度上：用一个大流量测试租户周期性压测共享池，验证其他租户的 P95 延迟、限流响应和公平队列是否按预期工作；把租户级 token 配额而不是请求数作为主要闸门，把数据面过滤放在索引和查询内部，把审计做成应用改不了的历史。做到这些，多租户平台才不至于在某次批任务上线时被一个租户拖垮。

## 参考文档

- [PostgreSQL 18 Documentation — Row Security Policies](https://www.postgresql.org/docs/18/ddl-rowsecurity.html)
- [PostgreSQL 18 Documentation — CREATE POLICY](https://www.postgresql.org/docs/18/sql-createpolicy.html)
- [Kubernetes Documentation — Multi-tenancy](https://kubernetes.io/docs/concepts/security/multi-tenancy/)
- [Kubernetes Documentation — Resource Quotas](https://kubernetes.io/docs/concepts/policy/resource-quotas/)
- [AWS Well-Architected SaaS Lens — Tenant Isolation](https://docs.aws.amazon.com/wellarchitected/latest/saas-lens/tenant-isolation.html)
