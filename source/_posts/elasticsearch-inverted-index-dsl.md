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

标题检索、分类过滤与价格排序需要不同的数据表达。把三者都当成字符串匹配，容易得到“字段存在却搜不到”的结果。倒排词项、精确值和搜索可见性应分别验证；一套不依赖中文插件的三文档实验，可以先排除分词与查询上下文的基本错误。

<!-- more -->

## 从文本到倒排词项

倒排索引把词项映射到文档集合，并记录词频和位置。分析器依次进行字符处理、分词和词项处理，查询能否匹配取决于索引与查询两端产生的词项。原文包含某个字符串，不代表倒排词典中存在这个完整字符串，大小写和词边界都会影响精确查找。

标准分析器适合验证英文词项，中文检索则需要先确认实际切分结果，再选择适合业务的分析器。索引时细分可能提高召回，也可能增加噪声；查询时粗分可能减少噪声，也可能漏掉可用词项。分词插件必须与服务版本匹配，不能让测试依赖未安装的插件。

### 原文、精确值与排序分开保存

原始文档保存在源字段中，全文字段用于倒排检索，精确字段适合过滤与聚合。列式值主要服务排序和聚合，全文字段默认不提供同样的排序路径。标题既要搜索又要完整值匹配，可以设置文本主字段和精确子字段，避免开启昂贵的全文字段内存加载。

映射应显式固定价格单位、日期类型和业务编号。严格动态模式可以拒绝未知字段，防止偶发脏数据扩展结构。它不能保证业务内容正确，价格负数和无效分类仍需上游校验。已有字段类型不能直接更换，结构变更需要新索引与重新导入。

## 布尔查询与评分边界

全文匹配会分析查询文本，精确词项查询直接查找给定词项。对已经转成小写的文本字段查询大写完整词，可能没有结果；精确分类和业务编号应使用精确字段。需要保留词组顺序时，应验证位置相关的词组查询，不要用多个独立词项替代。

布尔查询中的必须项和可选项参与评分，过滤项只判断是否匹配。分类与价格区间通常放在过滤上下文，标题保留相关度评分。过滤条件可能进入缓存，但缓存依赖复用频率和段状态，不能把“放入过滤”理解为每次命中缓存或零计算成本。

| 条件 | 推荐表达 | 需要确认 |
| --- | --- | --- |
| 标题全文 | `match` | 分析后的词项 |
| 分类精确值 | `term` 加 `keyword` | 大小写与枚举一致 |
| 价格区间 | `range` | 单位为整数分 |
| 完整标题 | 精确子字段 | 是否受长度限制 |
| 多个可选条件必须命中 | 显式最小匹配数 | 有无其他必须项 |

只有可选项的布尔查询，默认要求至少匹配一个；同时存在必须项或过滤项时，可选项默认可以只影响评分。业务要求命中某个可选条件，应显式写最小匹配数。默认评分使用词频饱和、文档长度和词项稀有度，分数不能直接当成业务置信度。

## 三文档复现分词与过滤

实验针对本地七点四单节点服务，不依赖插件，创建专用测试索引。执行前确认实例可删除测试数据；如果索引已存在，创建会失败，应停止并更换独立环境，不删除同名已有索引。所有文档为合成商品，最后只清理本次索引。

```bash
set -eu
ES=http://127.0.0.1:9200
created=0
cleanup() {
  if [ "$created" = 1 ]; then
    curl --fail --silent --show-error -X DELETE "$ES/lab_search_2019" || true
  fi
}
trap cleanup EXIT
curl --fail --silent --show-error -X PUT "$ES/lab_search_2019" \
  -H 'Content-Type: application/json' -d '{
    "settings":{"number_of_shards":1,"number_of_replicas":0},
    "mappings":{"dynamic":"strict","properties":{
      "title":{"type":"text","analyzer":"standard",
        "fields":{"keyword":{"type":"keyword"}}},
      "category":{"type":"keyword"},"price":{"type":"integer"},
      "created_at":{"type":"date"},"sort_id":{"type":"keyword"}
    }}
  }'
created=1
curl --fail --silent --show-error -X POST "$ES/lab_search_2019/_bulk?refresh=wait_for" \
  -H 'Content-Type: application/x-ndjson' --data-binary @- <<'NDJSON'
{"index":{"_id":"1"}}
{"title":"Wireless Keyboard","category":"keyboard","price":12000,"created_at":"2019-10-01","sort_id":"001"}
{"index":{"_id":"2"}}
{"title":"Mechanical Keyboard","category":"keyboard","price":30000,"created_at":"2019-10-02","sort_id":"002"}
{"index":{"_id":"3"}}
{"title":"Keyboard case","category":"accessory","price":1000,"created_at":"2019-10-03","sort_id":"003"}
NDJSON
curl --fail --silent --show-error -X POST "$ES/lab_search_2019/_analyze" \
  -H 'Content-Type: application/json' -d '{"analyzer":"standard","text":"Wireless Keyboard"}'
curl --fail --silent --show-error -X POST "$ES/lab_search_2019/_search" \
  -H 'Content-Type: application/json' -d '{"track_total_hits":true,"query":{"term":{"title":"Keyboard"}}}'
curl --fail --silent --show-error -X POST "$ES/lab_search_2019/_search" \
  -H 'Content-Type: application/json' -d '{
    "track_total_hits":true,
    "query":{"bool":{"must":[{"match":{"title":"keyboard"}}],
      "filter":[{"term":{"category":"keyboard"}},{"range":{"price":{"gte":10000,"lte":20000}}}]}},
    "sort":[{"created_at":"desc"},{"sort_id":"asc"}]
  }'
```

本地测试环境预期输出，按响应中的指定字段摘录，不包含未测量的耗时和评分：

```text
_analyze tokens: wireless, keyboard
term(title=Keyboard): hits.total.value=0, relation=eq
match + category + price: hits.total.value=1, relation=eq
hit: _id=1, title=Wireless Keyboard, price=12000
```

价格条件排除机械键盘，分类条件排除配件，结果只剩编号一。批量接口返回成功状态码也可能包含单项失败，复现时必须检查响应中的错误标志与每个条目。实验未连接真实搜索服务，输出为预期值，不声称已验证分片恢复或相关性质量。

## 刷新、写入确认与分页

搜索是近实时读取，写入确认不等于新文档已经进入可搜索的段。默认刷新周期约一秒，按编号读取默认可实时获得尚未搜索可见的文档。测试使用等待刷新，避免把短暂不可见误判为分词错误；该参数只等待可见性，不代表副本或磁盘耐久性得到额外保证。

大量写入时逐批强制刷新会增加小段与合并成本。临时调整刷新配置，需要记录旧值并保证导入结束或失败后恢复，不能把测试中的无副本配置复制到正式索引。刷新、日志持久化和段合并属于不同过程，排查时应分别确认状态。

### 游标需要可排序的唯一列

浅分页可以使用偏移加大小，深分页要求各分片保留更多候选并在协调节点归并。默认结果窗口为一万，调大限制会放大内存需求。连续向后翻页可使用排序游标，排序中增加专用的唯一精确字段；不要默认内部编号可以直接承担低成本排序。

游标依赖上一页最后一条的全部排序值，不支持随意跳页。翻页期间数据发生变化，可能造成重复或遗漏；连续浏览不提供固定快照，批量导出与交互翻页应分别设计。批量导出可使用滚动搜索，并及时清理上下文，避免长期占用段与文件资源。

## 映射迁移与数据回退

搜索索引适合检索投影，交易状态和库存仍应由事务数据库决定。异步同步需要稳定业务编号、幂等写入和版本顺序，旧事件覆盖新状态会留下错误搜索结果。编号递增不等于必然集中到少数分片，默认路由经过哈希，热点应根据实际路由与流量判断。

批量重试应区分可重试的临时错误与映射校验错误。后者重复发送不会自行修复，整批重发还可能覆盖已经成功的新状态。保留失败编号、错误原因和事件版本，只重试明确失败的条目；消费者检查点不能在部分失败尚未记录时推进，否则会永久跳过缺失文档。

精确子字段与原始文本也可能不完全对应。超过配置长度限制的值可以留在源文档中，却没有进入精确子字段的索引；展示内容存在不能证明可以排序或精确过滤。迁移校验应增加长标题和空值样本，分别验证全文命中、精确匹配与排序缺失行为。

新映射应建立新索引，校验字段类型、文档数量、抽样内容和查询结果后再切换别名。全量重新导入期间还会有增量事件，必须定义截止位置与追平流程，仅比较总数不足以发现漏更新和重复覆盖。别名切换能撤销流量路由，不能自动撤销错误数据。

保留旧索引、同步检查点与旧查询版本，出现相关性或字段回归时可以恢复读取路径。新旧分析器产生的词项不同，回滚后仍需确认新增文档已进入旧索引。失败预算应覆盖同步延迟、批量单项错误与刷新等待，不能只把服务可连通作为验收条件。

## 参考文档

- [Elasticsearch 7.4 Reference — Query DSL](https://www.elastic.co/guide/en/elasticsearch/reference/7.4/query-dsl.html)
- [Elasticsearch 7.4 Reference — Query and filter context](https://www.elastic.co/guide/en/elasticsearch/reference/7.4/query-filter-context.html)
- [Elasticsearch 7.4 Reference — Mapping](https://www.elastic.co/guide/en/elasticsearch/reference/7.4/mapping.html)
- [Elasticsearch 7.4 Reference — Analysis](https://www.elastic.co/guide/en/elasticsearch/reference/7.4/analysis.html)
- [Lucene 8.2.0 API — org.apache.lucene.index](https://lucene.apache.org/core/8_2_0/core/org/apache/lucene/index/package-summary.html)
- [Elastic Blog — In which order are my Elasticsearch queries/filters executed?](https://www.elastic.co/blog/elasticsearch-query-execution-order)
