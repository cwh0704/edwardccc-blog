---
title: "RAG 的下一站：GraphRAG 与知识图谱"
date: 2026-03-19 20:12:00
description: "GraphRAG 用实体关系抽取和分层社区摘要补上向量检索的多跳与全局短板，拆解图谱构建、实体消歧和局部/全局/DRIFT 检索，讨论索引成本、增量更新、权限与评测。"
categories:
  - AI 工程
tags:
  - GraphRAG
  - RAG
cover: /img/covers/graphrag-knowledge-graph.svg
---

普通向量检索很擅长回答“某个服务的超时配置项叫什么”，因为答案大多集中在两三个语义相近的文本块里。问题一旦变成“哪些供应商的原料波动影响了 P-3 产线，它们分别关联哪些仍在有效期内的合同”，证据就散落在十几份不同文档中，需要跨实体连续跳转多次才能拼出答案，top-k 开得再大也容易漏掉关键一环。

GraphRAG 将检索对象扩展为实体关系图与分层社区摘要，为多跳查询和跨语料归纳提供结构。2024 年提出后，查询路线包括局部、全局、DRIFT，以及将部分模型调用延后到查询期的 LazyGraphRAG。关系密集型任务是否改善，需要与向量检索基线对照；索引构建、实体消歧、增量更新和权限隔离应分别记录成本与效果。

<!-- more -->

## 离线索引与在线查询架构

要判断 GraphRAG 的计算和存储开销花在哪里，最直接的办法是把它的离线构建与在线查询链路，与传统向量 RAG 放在同一张架构图里对照。

### 向量 RAG 与 GraphRAG 管线对照

普通向量 RAG 离线只需切块与计算 Embedding，在线是一次近似最近邻检索加精排；GraphRAG 则在离线增加了大模型实体抽取、消歧归一化、图聚类和分层摘要四道重工序，在线按问题类型分流到局部图遍历或全局社区 Map-Reduce。

```mermaid
flowchart TD
accTitle: 向量 RAG 与 GraphRAG 的离线及在线管线
  subgraph Vector["普通向量 RAG"]
    DocV["文档"] --> ChunkV["TextUnit 分块"] --> Embed["Embedding"] --> Index["向量索引"]
    QueryV["Query"] --> Recall["向量 Top-K 与可选混合检索、精排"]
    Index --> Recall --> Context["拼接上下文"] --> AnswerV["LLM 生成"]
  end
  subgraph Offline["GraphRAG 离线索引"]
    DocG["文档"] --> ChunkG["TextUnit 分块"]
    ChunkG --> Extract["实体与关系抽取：本体白名单及来源标识"]
    Extract --> Resolve["消歧与归一化：稳定 canonical_id"]
    Resolve --> Graph["图库或边表"] --> Leiden["Leiden 分层社区聚类"]
    Leiden --> Reports["逐层生成 Community Reports"]
  end
  subgraph Online["GraphRAG 在线双路径"]
    QueryG["Query"] --> Local["Local：实体向量召回"]
    Local --> Expand["邻居扩展、关联 TextUnit 与社区摘要"] --> AnswerL["生成局部答案"]
    QueryG --> Map["Global Map：扫描目标层社区报告并评分"]
    Map --> Reduce["过滤低分要点并合并"] --> AnswerG["生成全局答案"]
  end
  Graph --> Local
  Reports --> Expand
  Reports --> Map
```

后续出现的 DRIFT 检索介于两条路径之间：先拿社区报告生成初始假设与若干追问，再把追问送进局部检索迭代补充细节。LazyGraphRAG 则走另一条减负路线，在离线阶段用名词短语共现构建概念图而不调用大模型写摘要，把推理预算留到真正命中查询时再花，从而将离线索引成本压到接近向量检索的量级。

### 本体约束与结构化抽取

离线管线的质量瓶颈往往出在抽取环节。默认通用的实体类型通常只有人物、组织、地点、事件几类，直接套在企业内部文档上会抽出一堆噪声节点。工程实践应从真实业务问法反推领域本体，在提示词和 JSON Schema 里严格限定实体类型与关系类型白名单，同时强制为每条实体和边记录来源文本块编号 `text_unit_ids`，后续做引用核验和脏数据排查全靠这个锚点。

```json
{
  "entities": [
    {
      "title": "华东精化材料有限公司",
      "type": "Supplier",
      "description": "向示例制造基地供应 M-12 树脂原料",
      "text_unit_ids": ["doc-401#chunk-0012"]
    },
    {
      "title": "原料 M-12",
      "type": "Material",
      "description": "产线 P-3 核心投料原料",
      "text_unit_ids": ["doc-401#chunk-0012"]
    }
  ],
  "relationships": [
    {
      "source": "华东精化材料有限公司",
      "target": "原料 M-12",
      "type": "SUPPLIES",
      "description": "按季度框架协议供货",
      "weight": 8.0,
      "text_unit_ids": ["doc-401#chunk-0012"]
    }
  ]
}
```

抽取完成后不能直接入图。单块抽取常见的错误包括关系方向写反、跨段代词指代漏抽、以及同一实体在不同文档里使用全称和简称，这些问题如果不在建图前收敛，经过社区聚类和摘要汇总会被成倍放大。

## 实体消歧与归一化实现

实体消歧决定同源记录能否归并到稳定节点，以及关联边能否形成连通的图谱。

### 碎片化与过度合并的平衡

“华东精化材料有限公司”“华东精化”“华东精化(上海)”如果被当成三个独立节点写入，查询某条产线关联的合同时，边会在简称节点处直接断掉；反过来，如果仅靠宽松的字符模糊匹配做合并，又容易把名字相近的两家子公司揉成一个节点，把毫无关系的合同和故障串到一起。

稳妥的做法是采用两阶段消歧：先对实体名做确定性文本规范化（统一全半角、去多余空格和常见公司后缀），再在同类型实体内按名称与描述向量召回高相似候选，结合相似度阈值、别名词典和规则校验决定是否归并。归并后的实体分配稳定的 `canonical_id` 并保留 `aliases` 列表，对度数排在前 1% 的核心枢纽节点配合人工抽样复核，防止单个错误合并污染整片子图。

### 别名规范化与向量候选合并示例

一段不依赖外部图框架的 Python 消歧核心逻辑示例，演示文本规范化、向量余弦召回、类型校验与文档溯源合并：

```python
import math
import re
from dataclasses import dataclass, field


@dataclass
class RawEntity:
    title: str
    entity_type: str
    doc_id: str
    embedding: list[float]


@dataclass
class CanonicalEntity:
    canonical_id: str
    entity_type: str
    primary_name: str
    aliases: set[str] = field(default_factory=set)
    source_doc_ids: set[str] = field(default_factory=set)
    embedding: list[float] = field(default_factory=list)


SUFFIX_RE = re.compile(r"(股份有限公司|有限责任公司|有限公司|集团)$")


def normalize_name(name: str) -> str:
    text = re.sub(r"[\s\(\)（）\-_]+", "", name.strip().lower())
    return SUFFIX_RE.sub("", text)


def cosine_sim(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    return dot / (na * nb) if na and nb else 0.0


def resolve_entities(raw_items: list[RawEntity], sim_threshold: float = 0.88) -> list[CanonicalEntity]:
    resolved: list[CanonicalEntity] = []
    norm_index: dict[tuple[str, str], CanonicalEntity] = {}

    for item in raw_items:
        norm_key = (item.entity_type, normalize_name(item.title))
        target = norm_index.get(norm_key)

        # 精确规范化未命中时，仅在同类型实体内按向量相似度召回最佳候选
        if target is None:
            best_score, best_cand = 0.0, None
            for cand in resolved:
                if cand.entity_type != item.entity_type:
                    continue
                score = cosine_sim(item.embedding, cand.embedding)
                if score > best_score:
                    best_score, best_cand = score, cand
            if best_cand is not None and best_score >= sim_threshold:
                target = best_cand

        if target is None:
            cid = f"{item.entity_type.lower()}-{len(resolved) + 1:04d}"
            target = CanonicalEntity(
                canonical_id=cid,
                entity_type=item.entity_type,
                primary_name=item.title,
                aliases={item.title},
                source_doc_ids={item.doc_id},
                embedding=item.embedding,
            )
            resolved.append(target)
            norm_index[norm_key] = target
        else:
            target.aliases.add(item.title)
            target.source_doc_ids.add(item.doc_id)
            norm_index[norm_key] = target

    return resolved
```

在本地测试脚本中喂入 4 条同源异名和 1 条不同类型实体运行上述合并逻辑，终端打印结果（本地示例输出）：

```text
canonical_id=supplier-0001 | type=Supplier | primary=华东精化材料有限公司 | aliases=['华东精化', '华东精化(上海)', '华东精化材料有限公司'] | docs=['doc-401', 'doc-418', 'doc-425']
canonical_id=material-0002 | type=Material | primary=原料 M-12            | aliases=['M-12 树脂', '原料 M-12']                        | docs=['doc-401', 'doc-430']
```

当实体规模超过十万级时，把中间的线性扫描替换成向量索引（如 HNSW）召回 Top-5 同类型候选，再对临界分数区间（如 0.82 至 0.88）送小模型或规则引擎二次确认，即可在吞吐和精度之间取得平衡。

## 检索模式与 Token 成本核算

不同查询模式的检索范围与模型调用次数不同，延迟和成本需分别测量。下表响应时间仅作规划示例，不是模式的固有性能；正式比较应固定语料、模型、并发、缓存与预算，再记录各模式的 P99 延迟分布和任务质量。

### 四种查询模式的延迟与适用边界

| 检索模式 | 依赖的数据结构 | 适合的问题形态 | 响应延迟（规划示例） | 单次查询成本 |
| --- | --- | --- | --- | --- |
| Basic Search | 文本块向量索引 | 单跳事实查询、参数与条款定位 | 1~3 秒 | 低（1 次生成） |
| Local Search | 实体向量 + 子图邻居 + 关联文本块 | 指定实体的 1~3 跳关联溯源 | 3~6 秒 | 中（1~2 次生成） |
| Global Search | 指定层级的全部社区摘要报告 | 跨语料全局总结、共性风险归纳 | 15~45 秒 | 极高（多次 Map + Reduce） |
| DRIFT / LazyGraphRAG | 社区概览 + 局部迭代 / 概念共现图 | 开放式复杂探索、预算受限的中等跳数 | 8~20 秒 | 中高（按需扩展调用） |

路由器层可以根据意图分类把简单事实问句直接分给混合向量检索，把带明确实体名的多跳问题送进 Local Search，仅将明确需要全库归纳的分析类任务放行到 Global Search，并走异步任务或流式进度提示。

### Global Search 的 Token 成本公式与估算

Global Search 的开销可以按社区数量直接算出来。设选定层级的社区总数为 $C$，单份社区报告平均长度为 $T_r$ tokens，单次 Map 调用可装入的有效报告预算为 $B$ tokens，单次 Map 的提示词模板加问题固定开销为 $T_p$ tokens，单次 Map 返回的评分要点平均长度为 $T_{mo}$ tokens，经相关性过滤后进入 Reduce 阶段的保留比例为 $r$，则单次 Global Search 的 Token 消耗为：

```text
Map 批次数 N     = ceil( (C * T_r) / B )
Map 总输入 Token = C * T_r + N * T_p
Map 总输出 Token = N * T_mo
Reduce 输入 Token = N * T_mo * r + T_p
```

以一份包含 10,000 篇技术文档、切分出约 80,000 个文本块的示例语料为例，假设单份社区报告均值 $T_r = 800$ tokens、单批装填上限 $B = 8,000$ tokens（即每批打包 10 个社区）、固定模板 $T_p = 500$ tokens、单批输出 $T_{mo} = 400$ tokens、过滤保留率 $r = 0.25$，不同社区层级的单次查询成本对比就很直观：

| 社区层级 | 社区数量 C | Map 批次数 N | Map 总输入 Tokens | Map 总输出 Tokens | Reduce 输入 Tokens | 单次查询合计 Tokens |
| --- | --- | --- | --- | --- | --- | --- |
| L0（最顶层粗粒度） | 180 | 18 | 153,000 | 7,200 | 2,300 | 约 162,500 |
| L1（中层主题社区） | 1,200 | 120 | 1,020,000 | 48,000 | 12,500 | 约 1,080,500 |
| L2（底层细粒度） | 4,500 | 450 | 3,825,000 | 180,000 | 45,500 | 约 4,050,500 |

即使只扫描 L1 层，单次 Global Search 也会吃掉超过 100 万输入 Token，触发上百次并发 LLM 请求。面对这类全局归纳需求，工程上通常会把 Map 阶段下放到更便宜的轻量模型，或只对 L0 顶层做全扫，再按高分社区下钻展开局部细节。

## 增量更新与删除一致性

业务文档的修订和作废需要纳入索引更新流程；每次变动都重跑全库抽取和 Leiden 聚类，会增加索引费用并延长重建窗口。

### 文档级溯源表与局部重算机制

增量更新与删除一致性的前提，是绝对不能只存合并后的节点和边，必须维护文档到实体、文档到边的多对多溯源表（`entity_sources` 与 `edge_sources`）。当文档 `doc-401` 被修改或删除时，更新流水线按四步推进：

1. 在溯源表中定位所有由 `doc-401` 贡献的边和实体记录，先删除旧版本贡献行并重新统计引用计数。

2. 仅删除引用计数归零的边；当某实体的全部关联边与来源文档均归零时才清理该孤立实体，避免误删仍被其他文档支撑的共享实体。

3. 若为文档修订，仅对变动后的新文本块跑抽取和消歧，借助已有 `canonical_id` 映射表挂接到现有图上。

4. 收集本次被增删边触及的实体集合及其所属社区 ID，只对受影响的局部连通分量更新社区归属，并仅重算这些脏社区的摘要报告。

这套局部重算策略把日常变更开销从全库降到了受影响社区级。当累积增量变更比例超过总边数的 15% 至 20%、导致局部社区边界明显漂移时，再在低峰期安排一次全量 Leiden 重聚与摘要重建。

### 变更切换与时效性字段

知识图谱还容易答出“已经过期但仍在图里”的旧事实，例如去年已终止的供货合同。建图时应把有效期字段（`valid_from`、`valid_to`、`status`）显式落到关系属性上，在查询条件里强制过滤时间窗口。同时，增量社区摘要生成过程应写入带版本号的草稿表，待整批脏社区摘要校验通过后再通过原子指针切换生效版本，防止在线请求读到节点已更新但摘要还是旧版的撕裂状态。

## 多租户权限下推与上线评测

在企业内部知识库里，多跳图遍历天然会跨越单篇文档的可见范围。如果用户 A 无权查看财务合同，却能从公开的产线节点顺着边跳到合同金额，即便回答层事后尝试做关键词过滤，泄露风险依然极高。

### 遍历期权限下推（SQL 与 Cypher 示例）

权限控制必须在图遍历的每一跳就地生效，严禁“先取回两跳全量子图，再在组装 Prompt 前裁剪”。如果团队使用 PostgreSQL 边表配合递归 CTE 跑 2 跳多租户查询，每一步连接都必须强制下推 `tenant_id` 和角色交集条件 `acl_roles && $user_roles`：

```sql
WITH RECURSIVE graph_walk AS (
    -- 起点实体必须属于当前租户且满足角色权限
    SELECT e.canonical_id, e.primary_name, 0 AS depth, ARRAY[e.canonical_id] AS path
    FROM kg_entities e
    WHERE e.tenant_id = $1
      AND e.primary_name = '产线 P-3'
      AND e.acl_roles && $2::text[]

    UNION ALL

    -- 每一跳的边与目标节点同时校验租户、ACL 角色及关系有效期
    SELECT nxt.canonical_id, nxt.primary_name, gw.depth + 1, gw.path || nxt.canonical_id
    FROM graph_walk gw
    JOIN kg_edges ed
      ON ed.src_id = gw.canonical_id
     AND ed.tenant_id = $1
     AND ed.acl_roles && $2::text[]
     AND ed.valid_from <= CURRENT_DATE
     AND (ed.valid_to IS NULL OR ed.valid_to >= CURRENT_DATE)
    JOIN kg_entities nxt
      ON nxt.canonical_id = ed.dst_id
     AND nxt.tenant_id = $1
     AND nxt.acl_roles && $2::text[]
    WHERE gw.depth < 2
      AND NOT (nxt.canonical_id = ANY(gw.path))
)
SELECT canonical_id, primary_name, depth
FROM graph_walk
LIMIT 100;
```

若底层使用 Neo4j 等原生图数据库，Cypher 同样要把权限过滤写进路径匹配条件里，并注意社区摘要本身也必须按租户与权限域分开聚类生成，不能把高密级文档混进公共社区报告：

```cypher
MATCH (l:Line {name: $lineName, tenant_id: $tenantId})
WHERE any(r IN l.acl_roles WHERE r IN $userRoles)
MATCH (l)-[u:USES]->(m:Material {tenant_id: $tenantId})
WHERE any(r IN u.acl_roles WHERE r IN $userRoles)
  AND any(r IN m.acl_roles WHERE r IN $userRoles)
MATCH (s:Supplier {tenant_id: $tenantId})-[sup:SUPPLIES]->(m)
WHERE any(r IN sup.acl_roles WHERE r IN $userRoles)
  AND any(r IN s.acl_roles WHERE r IN $userRoles)
OPTIONAL MATCH (s)-[p:PARTY_TO]->(c:Contract {tenant_id: $tenantId})
WHERE any(r IN p.acl_roles WHERE r IN $userRoles)
  AND any(r IN c.acl_roles WHERE r IN $userRoles)
  AND p.valid_from <= date($asOfDate)
  AND (p.valid_to IS NULL OR p.valid_to >= date($asOfDate))
RETURN m.name AS material, s.name AS supplier,
       collect(DISTINCT c.id) AS active_contracts
LIMIT 50;
```

当一条边的来源文档分属不同权限组时，该边的 `acl_roles` 应采用可见集合策略或按权限域拆分成独立边，确保无权用户在任何一跳都无法触达受限节点及其关联文本块。

### 对比基线的量化评测维度

GraphRAG 的采用决策需要覆盖真实问题分布，不能只依据少量演示问答。上线前应准备单跳事实题、2 至 3 跳关系溯源题和跨文档全局汇总题，在同一份业务语料上与“混合检索（向量 + BM25）+ 精排”基线对照。

评测指标需要同时记录四项：答案事实正确率、引用片段支撑率（能否精确追溯到原始 `text_unit_ids`）、查询 P95 延迟，以及按月折算的索引加查询总成本。如果 GraphRAG 在真实问题分布里只比成熟混合检索高出两三个百分点，却要引入图存储、消歧流水线和局部摘要重算，更务实的做法往往是留在轻量混合方案，只对明确的多跳高频子域补一张小而精的关系边表。

## 参考文档

- [GraphRAG Documentation — Indexing Overview](https://microsoft.github.io/graphrag/index/overview/)
- [GraphRAG Documentation — Query Overview](https://microsoft.github.io/graphrag/query/overview/)
- [Microsoft Research Blog — GraphRAG: Unlocking LLM discovery on narrative private data](https://www.microsoft.com/en-us/research/blog/graphrag-unlocking-llm-discovery-on-narrative-private-data/)
- [Microsoft Research Blog — LazyGraphRAG: Setting a new standard for quality and cost](https://www.microsoft.com/en-us/research/blog/lazygraphrag-setting-a-new-standard-for-quality-and-cost/)
- [From Local to Global: A Graph RAG Approach to Query-Focused Summarization (arXiv)](https://arxiv.org/abs/2404.16130)
