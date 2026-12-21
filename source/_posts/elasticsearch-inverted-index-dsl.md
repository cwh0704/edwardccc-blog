---
title: "Elasticsearch 入门：倒排索引与查询 DSL"
date: 2019-10-22 23:28:00
description: "从倒排索引和分词讲起，说明 Mapping 设计、query 与 filter 上下文、相关性评分、深分页限制和写入可见性，并给出可直接运行的 DSL 示例。"
categories:
  - 数据与存储
tags:
  - Elasticsearch
  - 搜索
cover: /img/covers/elasticsearch-inverted-index-dsl.svg
---

商品搜索的需求很典型：标题模糊匹配、分类过滤、价格排序。在 MySQL 上写 `WHERE title LIKE '%手机%'`，前导通配符让 B+ 树索引用不上，数据到几十万时全表扫描已经明显变慢，分词和相关度排序更无从谈起。Elasticsearch 用倒排索引解决检索问题，但用顺手之前，动态 Mapping、`term` 查 `text` 字段、深分页和写入可见性这几处基本都会碰到。

<!-- more -->

## 倒排索引与分词

MySQL 的 B+ 树索引按列值排序组织，适合等值、范围和前缀匹配；`LIKE '%关键词%'` 无法定位起始位置，只能逐行扫描。Elasticsearch 用的是倒排索引：文本经过分析器（Analyzer）切成词项（term），记录每个词项出现在哪些文档、出现次数和位置，查询时通过词典直接找到词项对应的文档列表（posting list），再按相关性评分排序。

分析器由三部分组成：字符过滤器（Char Filter）做字符级预处理，分词器（Tokenizer）把字符串切成词，词项过滤器（Token Filter）做小写化、去停用词、同义词等处理。英文默认的 standard 分析器能应付大部分场景；中文通常装 IK 插件，索引时用 `ik_max_word` 细粒度切分提高召回，搜索时用 `ik_smart` 粗粒度切分减少噪声。分词结果直接决定“搜不到”还是“搜出一堆不相关”，可以用 `_analyze` 接口先验证同一段文本在索引和搜索两个分析器下的输出。

一个文档写入后，除了倒排索引，还会生成 `doc_values` 列式存储供排序和聚合使用，以及 `_source` 保存原始 JSON。`text` 字段只用于全文检索，默认关闭 fielddata，不能直接排序和聚合，需要精确值、排序或聚合的字段要用 `keyword`。这也是 7.x 动态映射把字符串同时建成 `text` 主字段和 `.keyword` 子字段的原因。另外 7.0 起一个索引只允许一个 mapping type（`_doc`），不要再按 6.x 的写法给 mapping 套一层类型名。

## 显式 Mapping 与 bool 查询

Mapping 相当于表结构。动态 Mapping 方便，但生产索引最好显式定义：字符串自动映射会生成 `text` 加 `.keyword` 子字段，索引了并不需要分词的字段，或者 JSON 里混进一个差异字段导致 mapping explosion。业务索引可以加上 `"dynamic": "strict"`，让新增字段直接报错，避免脏数据悄悄改变索引结构。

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

这套配置只适合本地单节点开发，生产分片数和副本数要按数据量和节点数设置；价格用整数“分”存储，避免浮点误差影响范围查询和排序。

查询 DSL 里最要紧的区分是 query context 和 filter context。`must`、`should` 里的查询参与相关性打分；`filter` 和 `must_not` 只判断是否匹配，不计算分数，还能利用查询缓存。分类过滤、价格区间、上架状态这类条件都应该放进 `filter`，把评分留给标题等文本字段：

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

几个容易踩的点：`term` 是精确匹配，对 `text` 字段传“机械键盘”会去词典里找整个词，通常查不到，做精确过滤请用 `keyword` 字段或用 `match`；需要保证词组顺序时用 `match_phrase`；`should` 的默认语义要分清，bool 里只有 `should` 而没有 `must`/`filter` 时，至少匹配一个（默认 `minimum_should_match` 为 1），一旦有 `must` 或 `filter`，`should` 默认只影响得分、不强制匹配，需要“至少满足一个”时必须显式设置 `minimum_should_match`。Mapping 建成后已有字段类型不能直接修改，只能新建索引再 reindex。7.x 还引入了 `track_total_hits`，默认最多精确统计到 10000 条，超出时 `hits.total.relation` 是 `gte`，需要准确总数时要显式设为 `true` 并评估代价。

## 相关度评分与分页

Elasticsearch 5.x 之后默认用 BM25 替换 TF-IDF。可以把它记成三件事：词在文档里出现越多越相关但收益递减（词频饱和），文档越短该词权重越高（长度归一化），越稀有的词权重越高（逆文档频率）。调相关度优先用字段权重、`boost` 和布尔组合，不要一上来就写复杂的 `function_score`；效果不对时加 `"explain": true` 看每个文档的分数怎么算出来，但这个参数开销大，别在线上大量请求里开。

分页方面，`from` + `size` 在浅分页没问题，深分页代价很大：每个分片都要取出 `from + size` 条文档，协调节点再归并排序截断，翻到很深时内存和延迟都不可控。索引默认的 `index.max_result_window` 是 10000，超过直接报错。导出全量或大量数据用 `scroll`，它依赖搜索上下文，会占用资源，用完记得清理；用户翻页用 `search_after` 配合排序游标，排序里要加一个唯一的 tie-breaker（例如 `created_at` 加业务 ID 或 `_id`），下一页把上一页最后一条的排序值放进 `search_after`，只能向后翻，不能跳页。

## refresh 与写入可见性

索引是近实时的：文档写入后默认要等 1 秒的 refresh 周期才能被搜索到，所以写完立刻 `_search` 未必查得到。需要马上搜到时，测试和验收可以带 `refresh=wait_for` 甚至 `refresh=true`，生产批量导入则相反，先调大 `refresh_interval` 或关闭刷新，导完再恢复并手动 `_refresh`。按 ID 的 `GET` 默认是实时（realtime）读取，能读到尚未对搜索可见的文档，不要拿 `get` 有没有结果来判断 refresh 是否发生。

批量写入用 `_bulk`，请求体是 NDJSON，最后一行也要换行；每批大小按文档大小控制在几 MB 到十几 MB，别一条条单发。文档 ID 的选择也影响写入分布：自定义 ID 能覆盖写入天然去重，但默认路由按 `_id` 哈希，顺序递增的 ID 容易集中到少数分片；日志类只追加的数据用自动生成的 ID 分布更均匀。需要乐观并发控制时，7.x 可以用 `if_seq_no` 和 `if_primary_term` 做条件更新，比带版本字段更省事。

回到商品搜索的场景，MySQL 负责交易和库存的一致性，Elasticsearch 只做检索，通过 binlog 订阅或业务消息异步同步，消费端按业务 ID 做幂等 upsert。涉及修改 Mapping 或分词器时，用别名指向线上索引，建新索引、reindex、校验后再切别名，别在原索引上直接改。搜索结果允许秒级延迟，交易数据不能，这条边界划清楚了，两个系统各自都稳。

## 参考文档

- [Elasticsearch 7.4 Reference — Query DSL](https://www.elastic.co/guide/en/elasticsearch/reference/7.4/query-dsl.html)
- [Elasticsearch 7.4 Reference — Query and filter context](https://www.elastic.co/guide/en/elasticsearch/reference/7.4/query-filter-context.html)
- [Elasticsearch 7.4 Reference — Mapping](https://www.elastic.co/guide/en/elasticsearch/reference/7.4/mapping.html)
- [Elasticsearch 7.4 Reference — Analysis](https://www.elastic.co/guide/en/elasticsearch/reference/7.4/analysis.html)
- [Lucene 8.2.0 API — org.apache.lucene.index](https://lucene.apache.org/core/8_2_0/core/org/apache/lucene/index/package-summary.html)
- [Elastic Blog — In which order are my Elasticsearch queries/filters executed?](https://www.elastic.co/blog/elasticsearch-query-execution-order)
