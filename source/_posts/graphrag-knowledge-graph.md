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

普通向量检索擅长回答“某个功能的配置项叫什么”，因为答案基本落在几个相邻文本块里。问题一旦变成“哪些供应商的原料影响了这条产线，它们又分别涉及哪些合同”，答案就分散在十几份文档中，需要跨实体跳好几次才能拼出来，top-k 开得再高也容易缺一环。GraphRAG 把检索对象从扁平文本块扩展成显式实体关系图和分层社区摘要，让多跳关系和全局归纳有可检索的结构。

这类方法在 2024 年由微软研究院提出后很快分化出多种变体：基础检索、局部检索、全局检索、DRIFT，以及把模型调用推迟到查询期的 LazyGraphRAG。它确实补上了向量 RAG 的短板，但索引成本、实体消歧和更新维护都更重，值不值得用要按场景算账。

<!-- more -->

## 从切块到社区摘要

GraphRAG 的索引流程大致分四步：切块、抽取、建图和社区摘要。切块可以复用常规 RAG 的分块策略；重头在下一步，对每个文本块调用大模型抽取实体与关系，输出结构化 JSON。默认的实体类型通常只有组织、人物、地点、事件几类，垂直领域要换成自己的本体，并限制关系类型白名单，否则模型会自由发挥出一堆同义类型。实体和关系都要保留来源块编号，后面做引用和排查错误都靠它。

```json
{
  "entities": [
    {"title": "供应商 A", "type": "Supplier", "description": "向示例工厂供应 M-12 原料", "text_unit_ids": ["chunk-0012"]},
    {"title": "原料 M-12", "type": "Material", "description": "用于产线 P-3 的关键原料", "text_unit_ids": ["chunk-0012"]}
  ],
  "relationships": [
    {"source": "供应商 A", "target": "原料 M-12", "description": "供应", "weight": 8.0, "text_unit_ids": ["chunk-0012"]}
  ]
}
```

抽取之后必须做实体消歧与合并。同一实体在不同块里可能出现全称、简称或别名，直接建图会导致节点碎片化；合并过猛又会把不同实体揉成一个。常见做法是规范化名称加向量聚类先找候选合并，对高度数节点再引入规则或人工抽检，并给关键实体分配稳定的规范 ID，增量更新时才能接着用。

合并后的图通常存入图数据库或关系型边表，再做分层社区发现。GraphRAG 用 Leiden 算法把关系紧密的实体划成多层社区，从底层社区向上逐层汇总，由模型生成包含标题、摘要和关键发现的社区报告。查询时主要有四种模式：局部检索把问题映射到具体实体，沿邻居扩展一两跳并取回关联文本块；全局检索对各级社区报告做 map-reduce，适合“整体有哪些风险”这类全局问题；DRIFT 先用社区报告生成初始答案和追问，再走局部检索迭代；基础检索则退回普通向量 top-k。

```cypher
// 从产线出发查两跳：原料、供应商及其在该日期有效的合同
MATCH (l:Line {name: 'P-3'})-[:USES]->(m:Material)
MATCH (s:Supplier)-[:SUPPLIES]->(m)
OPTIONAL MATCH (s)-[p:PARTY_TO]->(c:Contract)
WHERE p.valid_from <= date('2026-01-01')
  AND (p.valid_to IS NULL OR p.valid_to >= date('2026-01-01'))
RETURN m.name AS material, s.name AS supplier,
       collect(DISTINCT c.id) AS active_contracts
LIMIT 50;
```

没有图数据库时，用两张表分别存实体和边、靠递归 CTE 做两三跳遍历也能跑通原型；查询模式变复杂或需要图算法后，专用存储省事得多。

## 与向量 RAG 的取舍

向量 RAG 的强项是单跳事实和语义相似匹配，索引便宜、更新简单、延迟低；弱项是跨文档关系推理和对整个语料的归纳。GraphRAG 与它互补，但索引成本高出不少：每个文本块都要一次抽取调用，实体合并和社区摘要再增加一轮模型调用，文档量一大，费用和时间都不容忽视。全局检索本身也是大量模型调用的 map-reduce，不适合低延迟在线问答。

后续出现的 LazyGraphRAG 走的是另一条路：索引阶段用名词短语共现提取概念图，不做前置的模型摘要，把大部分模型调用推迟到查询期，索引成本接近向量检索；DRIFT 则在局部检索里引入社区信息，缓解查询与抽取模板不匹配的问题。从这些变体看，图结构不必在索引期算完所有东西，把部分计算推迟到查询期是可行的。

判断要不要上 GraphRAG，先看三件事：问题是否真的需要多跳关系或全局归纳，领域是否关系密集、实体相对稳定，数据更新频率和预算能否承受较重的索引与维护。FAQ、配置手册或少量文档问答，做好混合检索加精排通常更划算；故障溯源、供应链分析、合规调查这类关系驱动的场景，显式图谱才更有优势。也可以做轻量混合：向量检索召回文本块，再用实体链接做一跳图扩展，覆盖部分多跳问题。

## 本体设计、消歧与增量更新

本体设计是第一道坎。实体和关系类型定得太细，图会稀疏嘈杂；定得太粗，关键区别又丢了。最好从真实问题反推需要的节点和边，例如“供应商—原料—产线—合同”这条链，别照搬通用知识图谱词表。抽取错误的累积效应同样麻烦：模型可能漏掉跨段指代、把关系方向搞反，或者凭空补全；单个块的错误经过实体合并和社区摘要会被放大。缓解手段包括限定输出 schema、对关系做规则校验、保留来源块、对高度数实体抽样复核。

实体消歧和时效性也要提前想清楚。同一名称可能对应不同组织，合同有生效和失效状态，图模型需要给关系或节点加时间字段，查询时带时间过滤，否则会答出过时结论。增量更新方面，官方实现提供基于差分文档的更新命令，能复用稳定实体 ID 做插入合并，但新增文档会影响社区划分和摘要，删除文档的处理也不如新增成熟；工程上通常接受一定的摘要延迟，按批次合并局部子图，对受影响的社区重算摘要，重大变更再全量重建。

权限容易被忽略。图上的邻居扩展很容易跨过权限边界，多租户环境里必须在遍历前按节点和边的权限过滤，而不是先取回再在回答层裁剪。评测方面，别只看几个演示问题，应准备多跳问答集和全局问题集，在同一语料上与向量 RAG 基线对比答案正确性、引用支撑率、延迟和单次查询成本，再决定是否上线以及上线哪种检索模式。评测结果只领先基线一点时，优先选维护成本最低的模式。

## 参考文档

- [GraphRAG Documentation — Indexing Overview](https://microsoft.github.io/graphrag/index/overview/)
- [GraphRAG Documentation — Query Overview](https://microsoft.github.io/graphrag/query/overview/)
- [Microsoft Research Blog — GraphRAG: Unlocking LLM discovery on narrative private data](https://www.microsoft.com/en-us/research/blog/graphrag-unlocking-llm-discovery-on-narrative-private-data/)
- [Microsoft Research Blog — LazyGraphRAG: Setting a new standard for quality and cost](https://www.microsoft.com/en-us/research/blog/lazygraphrag-setting-a-new-standard-for-quality-and-cost/)
- [From Local to Global: A Graph RAG Approach to Query-Focused Summarization (arXiv)](https://arxiv.org/abs/2404.16130)
