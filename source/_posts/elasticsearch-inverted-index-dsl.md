---
title: "Elasticsearch 入门：倒排索引与查询 DSL"
date: 2019-10-22 23:28:00
description: "从倒排索引和分词原理讲起，说明 Mapping 字段设计、查询与过滤上下文的区别、相关性评分和深分页限制，并给出可直接运行的查询示例。"
categories:
  - 数据与存储
tags:
  - Elasticsearch
  - 搜索
cover: /img/covers/elasticsearch-inverted-index-dsl.svg
---

要做商品搜索：按标题模糊匹配，支持分类过滤和价格排序。最初的实现是在 MySQL 上写 `WHERE title LIKE '%手机%'`，几十万数据时全表扫描已经明显变慢，更别说相关度排序和分词。换成 Elasticsearch 7.x 之后，性能问题解决了，但很快又在动态 Mapping、`term` 查 `text` 字段和深分页上各踩了一脚。

<!-- more -->

## 倒排索引与分词

MySQL 的普通索引是“文档 → 词项”的正排结构，`LIKE '%关键词%'` 前面的通配符让 B+ 树只能全表扫。Elasticsearch 用的是倒排索引：文本经过分析器（Analyzer）切分成词项（term），记录每个词项出现在哪些文档、出现次数和位置，查询时直接通过词典找到词项对应的文档列表，再计算相关度。

分析器由三部分组成：字符过滤器（Char Filter）先做字符级预处理，分词器（Tokenizer）把字符串切成词，词项过滤器（Token Filter）再做小写化、去停用词、同义词等处理。英文默认用 standard 分析器，中文可以用 IK 之类的插件，常见组合是索引时用 `ik_max_word` 细粒度切分，搜索时用 `ik_smart` 避免切得太碎。分词结果会直接决定“搜不到”还是“搜出一堆不相关的”。

一个文档写入后，除了倒排索引，还会生成 `doc_values` 列式存储供排序和聚合使用，以及 `_source` 原始文档。理解这三者和字段类型的关系，才能明白为什么 `text` 字段能搜不能直接排序，而 `keyword` 字段能过滤和聚合却不分词。

## Mapping 设计与查询 DSL

Mapping 相当于表结构。动态 Mapping 很方便，但生产索引最好显式定义：字符串自动映射在 7.x 里会变成 `text` 加一个 `.keyword` 子字段，看似省事，实际可能索引了根本不需要分词的字段，或者因为 JSON 里混进一个差异字段导致 mapping explosion。我习惯给业务索引加上 `dynamic: strict`，新增字段必须改 Mapping，避免脏数据悄悄改变索引结构。

```json
PUT /products
{
  "settings": {
    "number_of_shards": 1,
    "number_of_replicas": 0
  },
  "mappings": {
    "dynamic": "strict",
    "properties": {
      "title": {
        "type": "text",
        "analyzer": "ik_max_word",
        "search_analyzer": "ik_smart",
        "fields": { "keyword": { "type": "keyword", "ignore_above": 256 } }
      },
      "category": { "type": "keyword" },
      "price": { "type": "integer" },
      "created_at": { "type": "date" }
    }
  }
}
```

上面是本地示例配置，单分片零副本只适合开发环境，生产要看数据量和节点数。价格用整数“分”表示，避免浮点误差影响范围查询和排序。

查询 DSL 里最核心的区分是 query context 和 filter context。放进 `query`（如 `must`、`should`）的查询会计算相关性分数；放进 `filter` 的查询只判断“是否匹配”，不评分，而且可以利用缓存。分类过滤、价格区间、上架状态这类条件都应该放进 `filter`，把评分能力留给标题等文本字段：

```json
GET /products/_search
{
  "query": {
    "bool": {
      "must": [
        { "match": { "title": { "query": "机械键盘", "operator": "and", "boost": 2 } } }
      ],
      "filter": [
        { "term": { "category": "keyboard" } },
        { "range": { "price": { "gte": 10000, "lte": 50000 } } }
      ]
    }
  },
  "sort": [
    { "_score": { "order": "desc" } },
    { "created_at": { "order": "desc" } }
  ],
  "size": 20,
  "from": 0
}
```

几个新手常踩的坑：`term` 是精确匹配，对 `text` 字段查“机械键盘”会去倒排词典里找整个词，基本查不到，要做精确过滤请用 `category` 这种 `keyword` 字段；`match` 会先分词再查，需要保证词组顺序时用 `match_phrase`；`should` 默认不是必须满足，只有没有 `must`/`filter` 时它才会影响得分，需要“至少满足一个”时配 `minimum_should_match`。Mapping 一旦建好，已有字段的类型不能直接改，改字段只能新建索引再 reindex。

## 相关度评分与分页

Elasticsearch 5.x 之后默认用 BM25 而不是 TF-IDF。可以简单理解为：词在文档里出现越多越相关但收益递减（词频饱和），文档越短该词的权重越高（长度归一化），越稀有的词权重越高（逆文档频率）。调相关度优先用 `boost` 和字段权重，不要一上来就写复杂的 function_score；效果不对时加 `"explain": true` 看每个文档的分数怎么算出来的。

分页方面，`from` + `size` 在浅分页没问题，但深分页代价很大：每个分片都要取出 `from + size` 条文档，协调节点再排序截断，翻到第 1000 页时内存和延迟都不可控，索引默认的 `index.max_result_window` 是 10000，超过直接报错。导出少量数据用 `scroll`，类似数据库游标但会占用快照资源；用户连续翻页可以用 `search_after` 配合排序游标，逐页向后不回头。

写入上要知道索引是近实时的，文档默认 1 秒后才可被搜到，测试时 `index` 完立刻 `get` 未必能查到。批量导入用 `_bulk`，每批几百到几千条，别一条条单发。查询和写入使用的文档 ID 也有讲究：用业务 ID 覆盖写入能天然去重，但自定义 ID 会影响分片路由和写入分布，日志类只追加的数据用自动 ID 更合适。

回到开头的商品搜索，最终方案是：标题用 IK 分词做 `match` 打分，分类和价格放 `filter`，开销小的排序字段走 `doc_values`，前端限制最多翻到第 100 页。MySQL 负责交易数据和库存一致性，Elasticsearch 只做检索，中间用异步同步保证最终一致。两者各司其职，搜索体验和数据库负载都稳定了下来。
