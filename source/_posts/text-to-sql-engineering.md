---
title: "Text-to-SQL 工程化：Schema Linking、执行校验与权限"
date: 2025-11-15 21:30:00
description: "Text-to-SQL 从演示到生产，难点在 Schema 检索、语义校验、执行沙箱与权限控制。本文拆解生成之后的校验闭环，并给出评测与常见坑点的处理方式。"
categories:
  - AI 工程
tags:
  - Text-to-SQL
  - LLM
cover: /img/covers/text-to-sql-engineering.svg
---

给模型一句自然语言问题，让它吐出 SQL，这个演示十分钟就能做出来。但只要库里超过几十张表、指标口径存在歧义、数据还要按租户隔离，准确率和安全性就会同时出问题：模型会拼错列名、漏掉过滤条件、用一个看起来合理但会放大行数的 JOIN，最糟的是它生成的 SQL 执行成功了，返回的数字却是错的。

踩过几轮之后我的判断很简单：Text-to-SQL 里模型生成只占一小部分，真正的工作量在于把“模型不该负责的事”从它手里拿走——给它正确的 Schema 上下文，对输出做语法与语义校验，把执行放进受限沙箱，再用权限和评测兜底。

<!-- more -->

## Schema Linking：先把问题变成有限的候选

真实数仓动辄几百张表，全量 DDL 塞不进上下文，就算硬塞进去，模型也会被相似的表名干扰。Schema Linking 的目标是每轮只把相关的表和列挑出来，通常结合三路信号：表名、列名、注释上的词法匹配（如 BM25），向量召回，以及沿外键关系扩展一跳，避免漏掉 JOIN 必需的表。查询历史和已有问答对也是很好的补充，它们能告诉系统“用户说成交额时通常查哪张表”。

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

召回后还要裁剪：低基数的枚举列可以附带去重后的取值样例，敏感列只给类型不给样例，最终渲染成紧凑 DDL，给候选上下文设 token 上限。下面是一个简化的串联过程：

```python
def link_schema(question, catalog, embedder, top_k=8):
    # 1) 名称、注释与示例值的词法/向量混合召回
    candidates = catalog.search(question, embedder=embedder, k=top_k * 2)
    # 2) 沿外键扩展一跳，保证 JOIN 所需表不遗漏
    expanded = catalog.expand_foreign_keys(candidates, hops=1)
    # 3) 按相关性截断，只保留少数表和列，附带样例值与口径
    selected = catalog.prune(expanded, tokens=2500)
    return catalog.render_compact_ddl(selected)
```

## 生成之后：AST 校验与执行沙箱

模型输出绝不能直接拼到数据库连接上执行。我的做法是先解析成语法树，再做白名单校验：只允许单条 SELECT，拒绝 DDL、DML、多语句和危险函数，检查引用的表和列是否存在于候选 Schema，限制 JOIN 数量与嵌套层数。`sqlglot` 这类库可以同时处理多种方言，顺带统一引号、大小写和分页语法。

```python
import sqlglot
from sqlglot import exp

FORBIDDEN_TYPES = (exp.Insert, exp.Update, exp.Delete, exp.Drop,
                   exp.Create, exp.Command, exp.Merge)

def validate_sql(sql: str, dialect: str = "postgres"):
    statements = sqlglot.parse(sql, read=dialect)
    if len(statements) != 1 or not isinstance(statements[0], exp.Select):
        raise ValueError("只允许单条 SELECT")
    tree = statements[0]
    if any(tree.find(t) for t in FORBIDDEN_TYPES):
        raise ValueError("包含禁止的语句类型")
    if len(list(tree.find_all(exp.Join))) > 5:
        raise ValueError("JOIN 数量超过上限")
    return tree.sql(dialect=dialect)
```

AST 校验通过后，再到只读从库上做一次 `EXPLAIN` 或带超时的试执行。数据库侧也要硬限制，不能只靠应用层：

```sql
-- 只读账号：限制执行时间、事务类型与可见范围
CREATE ROLE t2sql_ro LOGIN PASSWORD :'ro_password';
GRANT USAGE ON SCHEMA analytics TO t2sql_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA analytics TO t2sql_ro;
ALTER ROLE t2sql_ro SET statement_timeout = '5s';
ALTER ROLE t2sql_ro SET default_transaction_read_only = on;

-- 行级权限：租户只能看到自己的数据
ALTER TABLE analytics.orders ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_only ON analytics.orders
  USING (tenant_id = current_setting('app.tenant_id')::bigint);
```

执行环节还需要结果行数上限、返回列脱敏和查询排队。若数据库返回报错，可以把脱敏后的错误信息与相关列说明回传给模型，让它修正一到两次；仍失败就转人工或要求澄清，不要无限循环重试。

## 语义校验：执行成功不等于答对

这是最容易被忽略的一层。一个多表 JOIN 如果没有带全关联键，或者一对多关系被当成一对一，`SUM` 的结果会被静默放大。我们会在 AST 上补几类规则：对多表 JOIN 检查是否覆盖了外键路径；聚合查询若没有分组键却引用了非聚合列就告警；时间范围缺失时要求补默认区间或反问用户；禁止 `SELECT *`；检查时区与日期边界。指标类问题优先引导模型复用语义层里的表达式，而不是自由拼 `SUM`。

当问题本身有歧义，比如“最近一周”是否含今天、“销售额”按含税还是不含税，好的交互是带着候选项提问，而不是硬猜一个答案。把澄清率和拒答率纳入指标，比单纯追求“每条都有 SQL”更健康。

## 权限、审计与评测

权限上遵循数据库原生能力优先：只读角色、独立从库、行级策略、敏感列放在脱敏视图后面。审计日志记录提问人、问题、生成的 SQL、访问的表与行数、耗时和执行结果状态，原始结果数据不落日志。还要注意 Schema 注释和数据值本身也可能被当作提示注入的载体，检索到的元数据应明确标记为“数据”，不能提升为系统指令。

评测要区分两层：语法与执行成功只是底线，真正要看的是结果集是否正确。基准集应包含简单查询、多表 JOIN、聚合口径、歧义问题和不存在的字段等类别，以执行结果比对为主，并保留人工抽检。每次改 Schema、改模型或改 Prompt 都跑一遍回归，观察各类别准确率与安全拦截率的变化。做到这一步，Text-to-SQL 才从一个玩具变成了能交给业务使用的功能。
