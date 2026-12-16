---
title: "Text-to-SQL 工程化：Schema Linking、执行校验与权限"
date: 2025-11-15 21:30:00
description: "从 Schema 检索、SQL 生成到 AST 校验、执行沙箱、权限与评测，讨论 Text-to-SQL 从演示走向生产时真正需要补齐的工程环节。"
categories:
  - AI 工程
tags:
  - Text-to-SQL
  - LLM
cover: /img/covers/text-to-sql-engineering.svg
---

给模型一句自然语言问题，让它吐出 SQL，这个演示十分钟就能做出来。但只要库里超过几十张表、指标口径存在歧义、数据还要按租户隔离，准确率和安全性就会同时出问题：模型会拼错列名、漏掉过滤条件、写一个看起来合理但会放大行数的 JOIN，最糟的情况是 SQL 执行成功，返回的数字却是错的。

把这类系统放到真实环境里，主要的工程量在模型生成之外：把“模型不该负责的事”从它手里拿走，给它正确的 Schema 上下文，对输出做语法与语义校验，把执行放进受限沙箱，再用权限和评测兜底。

<!-- more -->

## Schema Linking：把问题变成有限的候选

真实数仓动辄几百张表，全量 DDL 塞不进上下文，就算硬塞进去，模型也会被相似的表名干扰。Schema Linking 的目标是每轮只挑出相关的表和列，常见做法结合三路信号：表名、列名、注释和示例值上的词法匹配（如 BM25），向量召回，以及沿外键关系扩展一跳，避免漏掉 JOIN 必需的表。查询历史和已有问答对也是很好的补充，它们能告诉系统“用户说成交额时通常查哪张表”。上线前应单独评测 Schema Linking 的表级和列级召回率，漏掉一张必要的表，后面的生成再强也补不回来。

比表结构更重要的是业务语义层。同一个词在不同团队口径不同，与其让模型猜，不如把指标定义单独维护，检索命中后作为术语表放进上下文：

```yaml
# 指标语义层：模型检索到指标后，把它当作术语表放进 prompt
metrics:
  paid_amount:
    description: 已支付且未退款的订单金额
    expression: SUM(orders.pay_amount)
    filters:
      - orders.status IN ('paid', 'shipped', 'completed')
      - orders.refunded_at IS NULL
    synonyms: [成交额, 支付金额, GMV]
```

召回后还要裁剪：低基数枚举列可以附带去重后的取值样例，敏感列只给类型不给样例；用户问题里出现的实体值可以做值链接，映射到枚举编码或业务主键；最终渲染成紧凑 DDL，给候选上下文设 token 上限。下面是一个简化的串联过程：

```python
def link_schema(question, catalog, embedder, top_k=8):
    # 1) 名称、注释与示例值的词法/向量混合召回
    candidates = catalog.search(question, embedder=embedder, k=top_k * 2)
    # 2) 沿外键扩展一跳，保证 JOIN 所需表不遗漏
    expanded = catalog.expand_foreign_keys(candidates, hops=1)
    # 3) 按相关性和 token 预算截断，附带样例值与口径
    selected = catalog.prune(expanded, tokens=2500)
    return catalog.render_compact_ddl(selected)
```

## 生成之后：AST 校验与执行沙箱

模型输出绝不能直接拼到数据库连接上执行。做法是先用解析器转成语法树，再做白名单校验：只允许单条 SELECT，拒绝 DDL、DML、多语句和危险函数，检查引用的表和列是否存在于候选 Schema，限制 JOIN 数量与嵌套层数。`sqlglot` 这类库支持多种方言，顺带统一引号、大小写和分页语法，也方便拦截藏在 CTE 里的写操作和 `SELECT ... INTO`、`FOR UPDATE` 这类会产生副作用或加锁的写法。

```python
import sqlglot
from sqlglot import exp

FORBIDDEN_TYPES = (exp.Insert, exp.Update, exp.Delete, exp.Drop, exp.Create,
                   exp.Alter, exp.Merge, exp.Command, exp.Into, exp.Lock)

def validate_sql(sql: str, dialect: str = "postgres"):
    statements = sqlglot.parse(sql, read=dialect)
    if len(statements) != 1 or not isinstance(statements[0], exp.Select):
        raise ValueError("只允许单条 SELECT")
    tree = statements[0]
    # find 会递归搜索子查询和 CTE，嵌套的 DML 也会被拦住
    if any(tree.find(t) for t in FORBIDDEN_TYPES):
        raise ValueError("包含禁止的语句类型")
    if len(list(tree.find_all(exp.Join))) > 5:
        raise ValueError("JOIN 数量超过上限")
    return tree.sql(dialect=dialect)
```

除了语句类型，还要限制函数：`pg_sleep`、`pg_read_file`、`pg_ls_dir`、`lo_import`、`dblink` 之类不应出现在模型生成的 SQL 里，最好维护函数白名单或黑名单，并检查 Schema 中确实存在被引用的表和列。AST 校验通过后，再到只读从库上做带超时的试执行；数据库侧也要硬限制，不能只靠应用层：

```sql
-- 只读账号：限制执行时间与事务类型
CREATE ROLE t2sql_ro LOGIN PASSWORD :'ro_password';
GRANT USAGE ON SCHEMA analytics TO t2sql_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA analytics TO t2sql_ro;
ALTER ROLE t2sql_ro SET statement_timeout = '5s';
ALTER ROLE t2sql_ro SET lock_timeout = '1s';
ALTER ROLE t2sql_ro SET default_transaction_read_only = on;

-- 行级权限：租户只能看到自己的数据
ALTER TABLE analytics.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE analytics.orders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_only ON analytics.orders
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::bigint);
```

这里有两个容易漏掉的细节。表的所有者默认绕过行级策略，必须 `FORCE ROW LEVEL SECURITY` 才会对 owner 生效，应用角色也不应拥有表或继承 owner 的角色，更不能带 `BYPASSRLS` 属性。`current_setting` 在设置不存在时若不传第二个参数会直接报错，传入 `true` 后在新会话里得到 NULL、在设置过又被清空的会话里可能得到空字符串，所以用 `NULLIF(..., '')` 统一处理；租户值应通过 `SET LOCAL` 在同一个事务里设置，避免连接复用时串到下一个请求。

执行环节还需要结果行数上限、返回列脱敏和查询排队，可以在外层再包一层 `LIMIT` 或使用游标分批取数。若数据库返回报错，可以把去掉内部细节的报错信息与相关列说明回传给模型，让它修正一到两次；仍失败就转人工或要求澄清，不要无限循环重试。

## 语义校验：执行成功不等于答对

这是最容易被忽略的一层。一个多表 JOIN 如果没有带全关联键，或者把一对多关系当成一对一，`SUM` 的结果会被静默放大。可以在 AST 上补几类规则：多表 JOIN 检查是否覆盖了外键路径；聚合查询检查分组键和聚合粒度，发现一对多连接上的直接求和时提示先按明细预聚合；时间范围缺失时要求补默认区间或反问用户；禁止 `SELECT *`；检查时区与日期边界，默认采用左闭右开区间。指标类问题优先引导模型复用语义层里的表达式，减少自由拼 `SUM` 的机会。

执行结果也可以做廉价的一致性检查：与上一周期的量级对比、行数是否异常膨胀、金额是否出现负数或空值比例突变。这些规则抓不到所有语义错误，但能把一部分“语法完全正确、业务上荒谬”的结果挡在返回之前。

问题本身有歧义时，比如“最近一周”是否含今天、“销售额”按含税还是不含税，好的交互会带着候选项向用户确认，硬猜一个答案往往更糟。把澄清率和拒答率纳入指标，比单纯追求“每条都有 SQL”更健康。

## 权限、审计与评测

权限上优先使用数据库原生能力：只读角色、独立从库、行级策略、敏感列放在脱敏视图后面，应用层只负责传递租户上下文。审计日志记录提问人、问题、生成的 SQL、访问的表与行数、耗时和执行状态，原始结果数据不落日志。还要注意 Schema 注释、表名和示例值本身也可能被用作提示注入的载体，检索到的元数据要在 prompt 里明确标记为“数据”，不能提升为系统指令。

评测要区分两层：语法与执行成功只是底线，真正要看的是结果集是否正确。基准集应覆盖简单查询、多表 JOIN、聚合口径、歧义问题、不存在的字段和需要拒答的危险请求；结果比对前统一列顺序、数值容差和空值处理，执行准确率之外再看完全匹配率和安全拦截率。每次改 Schema、换模型或调 Prompt 都跑一遍回归，观察各类别准确率与延迟、成本的变化。做到这一步，Text-to-SQL 才从一个玩具变成能交给业务使用的查询入口。

## 参考文档

- [PostgreSQL Documentation — Row Security Policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)
- [PostgreSQL Documentation — GRANT](https://www.postgresql.org/docs/current/sql-grant.html)
- [Spider: A Large-Scale Human-Labeled Dataset for Text-to-SQL](https://arxiv.org/abs/1809.08887)
- [Can LLM Already Serve as A Database Interface? (BIRD Benchmark)](https://arxiv.org/abs/2305.03111)
- [Practical Text-to-SQL for Data Analytics](https://www.linkedin.com/blog/engineering/ai/practical-text-to-sql-for-data-analytics)
