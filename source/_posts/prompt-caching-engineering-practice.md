---
title: "Prompt Caching 工程实践：命中率、失效与成本"
date: 2026-11-25 20:35:00
description: "拆解显式断点、自动前缀与磁盘缓存三类机制，讲清提示词排布、失效与版本管理、写入溢价和读取折扣的核算方法，以及多租户与流式下的监控口径。"
categories:
  - AI 工程
tags:
  - Prompt Caching
  - LLM
  - 推理成本
cover: /img/covers/prompt-caching-engineering-practice.svg
---

系统提示、工具定义和长资料反复发送时，前缀缓存可以复用预填充状态。命中率低却未必是缓存服务异常：时间戳放在第一行，工具顺序漂移，或模板每轮变化，都可能让后面的稳定内容失去匹配机会。检查实际渲染后的请求，比只看开关更有效。

缓存复用计算，不保存一个保证相同的答案。模型仍会处理新增输入并生成输出，成本、留存和隔离也需要单独核验。

<!-- more -->

## 显式断点、自动前缀与持久缓存

显式断点选择可复用前缀的结束位置；自动前缀由平台寻找可复用部分；持久缓存描述存储方式。控制粒度与存储介质是不同维度，不能看到“磁盘缓存”就推断它支持手工指定断点或长期保证命中。

Messages 的 `cache_control` 与 Bedrock 的缓存检查点属于各自接口约定，自动前缀接口和显式内容管理又有不同接线方式。模型支持、最小长度、TTL、写入价与读价需按目标接口确认，不把一家平台的字段和倍率直接套到另一家。

| 机制 | 应用控制 | 常见失效 | 额外预算 |
| --- | --- | --- | --- |
| 显式断点 | 稳定前缀的结束位置 | 断点之前内容变化 | 写入、TTL 档位 |
| 自动前缀 | 请求排布与稳定性 | 路由、长度或内容不匹配 | 未命中输入 |
| 显式内容对象 | 内容版本与有效期 | 对象过期或引用不匹配 | 存储与更新 |
| 持久缓存 | 依平台提供的能力而定 | 淘汰、未落盘或前缀不完整 | 留存与数据治理 |

最低长度不满足时，请求仍可能成功但缓存计数为零。满足长度也不承诺命中，路由、可用容量和写入完成时机都会影响结果。高并发冷请求可能各自重算，不能把一次预热成功推广成全部请求都已预热。

缓存价格是模型与服务档位的参数，不能用固定“节省百分之九十”概括所有账单。只减少输入的一部分时，输出、检索、工具和网络成本仍存在。核算先明确计价项，文章中的倍率与金额只采用公开的示例假设，不作为供应商报价。

## 把稳定内容放在断点之前

稳定工具定义、系统约束和可共享资料靠前，当前问题、时间戳和请求编号靠后。Messages 的前缀包含工具、系统和消息，改动前面任一部分都会影响后续匹配；其他接口的渲染顺序不能直接照搬。

断点落在每轮变化的消息末尾，可能每次都写新条目。稳定内容即便相同，也需要有可读取的对应前缀记录。检查断点、缓存计数和完整请求摘要，不能只比较业务代码中的几个字符串。

工具列表固定排序，对象字段统一序列化，空字段与省略字段使用同一策略。`json.dumps(..., sort_keys=True)` 只排序对象键，不会替应用排序工具数组。工具说明、模板空白和聊天格式变化也可能影响实际渲染结果。

### 离线检查前缀与序列化漂移

保存为 `prefix_fixture.py`，执行 `python3 -I prefix_fixture.py`。数字是人为设定的 token 编号，不经过真实 tokenizer。代码比较两个序列的公共前缀，并检查对象排序与租户作用域；不调用任何模型 API。

```python
import json

stable = [11, 12, 13, 14]
def common_prefix(a, b):
    count = 0
    for left, right in zip(a, b):
        if left != right:
            break
        count += 1
    return count

stable_match = common_prefix(stable + [101], stable + [102])
volatile_match = common_prefix([101] + stable, [102] + stable)
left = [{"name": "lookup", "description": "readonly"}]
right = [{"description": "readonly", "name": "lookup"}]
def render(tools):
    return json.dumps(sorted(tools, key=lambda tool: tool["name"]),
                      sort_keys=True, separators=(",", ":"))
def scoped_key(scope):
    return (scope, "template-v1", tuple(stable))
assert stable_match == 4 and volatile_match == 0
assert render(left) == render(right)
assert scoped_key("tenant-a") != scoped_key("tenant-b")
print(f"stable_prefix={stable_match} volatile_prefix={volatile_match}")
print("canonical_equal=" + str(render(left) == render(right)))
print("private_scope_equal=" + str(scoped_key("tenant-a") == scoped_key("tenant-b")))
```

本地合成前缀夹具实测输出：

```text
stable_prefix=4 volatile_prefix=0
canonical_equal=True
private_scope_equal=False
```

结果建立了前缀位置、规范序列化和本地作用域键的性质，不能证明平台按字节或按这组编号建立缓存。真实 tokenizer、隐藏系统内容、路由与淘汰均未覆盖，也没有建立模型服务的命中率和延迟收益。

## 提示词、工具与模型变更的发布方式

发布记录包含模型标识、工具 schema、系统提示和模板版本的摘要。摘要用于定位请求变化，指标标签只保留受控版本名，避免每条请求都创建新序列。原始提示可能含私有资料，不能为排查缓存而无条件完整打印。

模板变更先升版本，灰度流量按版本分流，各自建立缓存。缓存不可用时应回到相同授权与相同模型语义的普通请求，不能把旧模板输出当成新模板结果。模型或 tokenizer 改变后重新建立基线，不假定旧前缀状态仍能复用。

新旧模板并行会增加冷写入，预热也会产生实际推理和账单。预热只使用已经授权的资料，次数计入发布预算，不能为维持命中不停发送无意义请求。这里不执行预热，只有离线夹具，真实命中需要目标服务的用量字段验证。

TTL 是服务契约，不是应用定时器。流式生成可能占用保留窗口，下一轮开始时前缀已过期；也可能因淘汰而提前失去复用机会。有限重试后恢复普通处理，缓存异常不应造成业务请求无限等待。

回退需要同时恢复模板、工具和解析器。只回退提示文字可能仍因工具定义变化而失效；旧缓存也可能已经淘汰，回退容量规划按冷流量准备。业务正确性门禁独立于命中率，不能为了恢复折扣而保留错误模板。

## 成本、命中率与回本计算

回本比较总调用次数，包含首次写入一次和后续复用若干次。假设同一完整前缀只写一次，写倍率为 `w`、读倍率为 `r`，总调用次数为 `n`，前缀成本条件是 `w + (n-1)r < n`。TTL 内没复用足够次数，写入溢价可能得不偿失。

稳态核算应区分读取、写入和普通未命中，三个比例加起来为一。有些接口不独立收写入费，不能把全部非读取都套写入倍率。多个 TTL 档位并存时分别计价；输出和其他服务费用另列，不能混进输入命中率。

保存为 `cache_cost.py`，执行 `python3 -I cache_cost.py`。假定输入每百万计价三、输出十五，前缀四万、后缀八百、输出六百，读取比例九成、写入一成，写读倍率分别一点二五和零点一，单次收费零点一五。计价单位全部是假设。

```python
from decimal import Decimal, ROUND_HALF_EVEN

def per_call(prefix, suffix, output, read_share, write_share,
             base_in, out_price, write, read):
    read_share, write_share, base_in, out_price, write, read = [
        Decimal(str(value)) for value in
        (read_share, write_share, base_in, out_price, write, read)]
    ordinary = Decimal(1) - read_share - write_share
    if min(read_share, write_share, ordinary) < 0:
        raise ValueError("invalid_shares")
    charged = prefix * (read_share * read + write_share * write + ordinary) + suffix
    return (charged * base_in + output * out_price) / Decimal(1_000_000)

def min_total_calls(write, read):
    write, read = Decimal(str(write)), Decimal(str(read))
    if write < 0 or not 0 <= read < 1:
        raise ValueError("unsupported_cost_assumption")
    n = 1
    while write + (n - 1) * read >= n:
        n += 1
    return n

cached = per_call(40_000, 800, 600, 0.9, 0.1, 3, 15, 1.25, 0.1)
ordinary = per_call(40_000, 800, 600, 0, 0, 3, 15, 1.25, 0.1)
margin = 1 - cached / Decimal("0.15")
assert cached == Decimal("0.0372") and ordinary == Decimal("0.1314")
assert min_total_calls("1.9", "0.1") == 3
assert [min_total_calls(w, 0.1) for w in [1.25, 2, 2.5]] == [2, 3, 3]
for shares in [("-0.1", "0"), ("0.8", "0.3")]:
    try:
        per_call(1, 0, 0, shares[0], shares[1], 3, 15, 1.25, 0.1)
        raise AssertionError("invalid shares accepted")
    except ValueError as error:
        assert str(error) == "invalid_shares"
unit = Decimal("0.0001")
shown_old = ordinary.quantize(unit, rounding=ROUND_HALF_EVEN)
shown_new = cached.quantize(unit, rounding=ROUND_HALF_EVEN)
print(f"uncached={shown_old:.4f} cached={shown_new:.4f} margin={margin:.1%}")
print("minimum_total_calls=" + " ".join(str(min_total_calls(w, 0.1)) for w in [1.25, 2, 2.5]))
```

本地成本算术实测输出：

```text
uncached=0.1314 cached=0.0372 margin=75.2%
minimum_total_calls=2 3 3
```

算例用 Decimal 从十进制字符串构造比例，按四位小数、半偶舍入展示金额，比较条件使用未舍入值。额外测试写倍率一点九、读倍率零点一：两次总调用成本恰好等于普通输入，第三次才严格回本，避免浮点误差改变边界。

算例只证明给定价格和完整复用假设下的账本，未验证任何模型价格、真实毛利或生产节省。部分读取、并发多次冷写和 TTL 过期会改变结果；人工运维、检索与工具成本不在此公式中，应在完整预算里补齐。

## 多租户、流式与监控口径

公共手册本来允许共享时，可以将公共前缀与私有后缀分开。租户编号挪到后面只改变匹配位置，不提供权限隔离。私有文档、租户工具 schema 和敏感历史不能因追求命中而进入共享前缀，缓存键也不能替代每次授权。

平台隔离范围与应用租户范围分别验证，不能默认组织、项目或工作区等于终端租户。明确谁能读取缓存、数据留存多久以及能否符合删除要求；不满足敏感数据政策时停止缓存复用，普通请求同样需要符合数据处理规则。

用量适配层按接口分别映射。存在独立读、写与未缓存计数时可相加；总输入已包含缓存部分的接口不能再重复相加。按 token 加权统计命中率，请求命中过一小段与完整读取长前缀的经济效果不同。

流式取消可能拿不到完整用量，标为未知并与账单对账，不能填零。TTFT、输出长度与完整请求延迟分别记录，离线前缀相同不保证远端更快。突降时检查模板版本、渲染摘要、读取与写入计数，避免以未经验证的供应商默认值解释故障。

## 参考文档

- [Claude Platform Docs — Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)
- [OpenAI API Docs — Prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching)
- [Gemini API Docs — Context caching](https://ai.google.dev/gemini-api/docs/caching)
- [DeepSeek API Docs — Context Caching](https://api-docs.deepseek.com/guides/kv_cache)
- [Amazon Bedrock User Guide — Prompt caching for faster model inference](https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html)
- [Prompt Cache: Modular Attention Reuse for Low-Latency Inference](https://arxiv.org/abs/2311.04934)
