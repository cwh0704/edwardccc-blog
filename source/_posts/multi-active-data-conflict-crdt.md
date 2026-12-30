---
title: "多活架构的数据冲突：CRDT、LWW 与业务合并"
date: 2026-12-25 20:00:00
description: "分析多活写入下的写写冲突与更新丢失，讲清 LWW 对时钟的依赖及 HLC 的作用，介绍 CRDT 家族、字段级合并，以及库存余额类不变量的分区归属与条件更新。"
categories:
  - 架构与分布式
tags:
  - 多活
  - CRDT
  - 数据一致性
cover: /img/covers/multi-active-data-conflict-crdt.svg
---

两个地域同时接收同一笔订单或用户资料的写入，复制追平后，其中一边的修改消失，而两边的请求日志都显示成功。多活里的写写冲突躲不开复制层，只能在合并规则上做选择：LWW 实现简单，代价是可能静默丢掉更新；CRDT 能自动合并计数器、集合这类可交换的数据，库存、余额这类带全局不变量的字段仍需要分区归属和条件更新兜底。

<!-- more -->

## 冲突的形态与检测

冲突至少有几类：两边改同一个字段后互相覆盖；两边都按旧值做读改写，库存从 10 各自改成 9，合并后只扣了一次；两边改同一实体的不同字段，按整行 LWW 合并时会丢掉一方；一方删除、另一方更新；以及跨地域同时注册同一个用户名，单条记录的合并规则解决不了唯一约束。

检测并发需要因果信息。单值时间戳只能给写入排出先后，无法区分“后写”和“并发”。版本向量给每个副本记一个计数，A 的每个分量都不小于 B 且至少一个大，说明 A 看到了 B 的写入；两边各有领先分量就是并发。Cassandra 这类系统用单元格时间戳和 LWW 直接定序，CouchDB 用修订号做冲突检测并保留冲突版本给应用裁决。

## LWW 对时钟的依赖

LWW-Register 比较写入时间戳，大的赢；时间戳相同再按副本标识或值做确定性比较。前提是时钟足够准，NTP 只能把偏差控制在一定范围，跨地域、虚拟机迁移、宿主机负载高时偏差会放大。新节点时钟回拨，或者一次写入的物理时间落在另一地域较早的写入之前，后发生的修改就会输给旧值。

混合逻辑时钟 HLC 把物理时间和逻辑计数组合成 `(l, c)`。处理事件或发送消息时，节点把 `l` 推进到本地物理时间、已知物理时间和收到的 `l` 三者最大值，必要时递增 `c`，接收消息时按同一规则更新。HLC 保持 happened-before 关系，又贴近 NTP 物理时间，CockroachDB 的事务时间戳就基于 HLC。

HLC 不校准物理时钟，也不自行保证真实时钟偏差有界；偏差约束依赖外部时钟同步与系统假设。时间戳比较仍需确定性 tie-break，例如副本 ID 或值，否则同一时间戳下不同副本可能选择不同结果。

Cassandra 的写法能看清 LWW 的落点。每条 mutation 带微秒时间戳；未指定 `USING TIMESTAMP` 时用协调节点执行语句时的本地时间。副本按单元格时间戳比较，时间戳相同则 delete 优先于 insert 和 update，类型又相同则字典序更大的值获胜。客户端自填时间戳可能让旧写入覆盖新写入；删除依赖 tombstone 在 `gc_grace_seconds`（默认十天）内不被回收，否则离线副本恢复后可能把已删数据带回来。

## CRDT 的合并规则与墓碑回收

CRDT 把合并定义成数据类型自身的性质：副本各自本地更新，交换状态后按满足交换律、结合律、幂等律的合并函数求并，所有副本最终收敛，不需要协调。按状态传递的是 state-based，按操作广播的是 op-based；delta-state 只传变化部分，合并仍是半格上的 join，代价是 delta 要缓冲和去重。

常见结构有计数器、单值寄存器和集合：G-Counter 为每个副本保存独立计数，合并取逐项最大值，读时求和；PN-Counter 用两个 G-Counter 分别记录增减，读时相减；LWW-Register 是带时间戳的单值寄存器；OR-Set 给每次添加分配唯一 dot，删除时移除本地已见的 dot，并发添加保留，属于 add-wins 语义。

State-based OR-Set 要保存已删除 dot 的集合作为 tombstone，否则离线副本的旧状态合并回来时，已删除的元素会复活。tombstone 要等所有副本都观察到删除，达到因果稳定后才能回收。Redis Software 的 Active-Active 数据库按类型内置 CRDT 规则，删除的键先保留为 tombstone，等所有实例都观察到删除后才由垃圾回收器移除。

Python 简化实现中，OR-Set 的 merge 只依赖集合运算，顺序和重复调用不影响最终结果。

```python
def or_add(s, elem, dot):
    s[0].setdefault(elem, set()).add(dot)

def or_remove(s, elem):
    s[1] |= s[0].get(elem, set()); s[0].pop(elem, None)

def or_merge(a, b):
    dots = {e: a[0].get(e, set()) | b[0].get(e, set()) for e in a[0].keys() | b[0].keys()}
    return dots, a[1] | b[1]

def or_members(s):
    return {e for e, ds in s[0].items() if ds - s[1]}

# s = (dots: {elem: {(region, seq)}}, removed: {dot})；removed 同时是 tombstone
a, b = ({}, set()), ({}, set())
or_add(a, "tag-x", ("sh", 1))
b = or_merge(b, a)            # 同步到另一个地域
or_remove(b, "tag-x")         # b 删除它观察到的 dot
or_add(a, "tag-x", ("sh", 2)) # a 同时并发添加
print(or_members(or_merge(a, b)))   # {'tag-x'}，并发添加保留
```

合并函数必须对所有副本产生同一个结果，无法先确认全局条件再接受写入；把不变量写进合并函数通常行不通。

## 字段级合并与业务语义

整条记录做 LWW 会覆盖并行编辑中的部分修改。用户在一个地域改手机号、另一个地域改城市，记录只带一个版本号时，后合并的一方会把另一方整行覆盖。字段级版本能缩小粒度：每个字段存 `(timestamp, replica id)` 或字段级版本向量，合并时逐字段比较，未改动的字段保持原值。需要保留每次修改时，可以存操作日志或 OR-Set，由读侧决定展示什么。

合并函数还要自洽：同一份输入在任何语言、任何部署版本上必须得到相同结果。字符串排序、浮点运算、时区转换、集合遍历顺序都可能让不同实现产生差异，跨语言共用规则时最好有测试向量；合并依赖当前时间或随机数，副本之间就会分叉。

业务语义常常比数据结构决定冲突归属。购物车加商品和减商品适合 OR-Set 或按商品数量的 PN-Counter；“用户改昵称”和“运营审核改昵称”同时发生时，简单 LWW 可能让审核结果被用户覆盖，需要优先级、保留两个版本或让审核操作带更高的版本。订单状态更不能只取时间戳较大的值：已支付和已取消并发出现时，应按状态机拒绝非法迁移，把冲突留给人工或补偿流程。

把进入合并的写入带上基础版本，冲突时保留失败版本：CouchDB 的修订树冲突就是这种模式，两个并发分支都保留在文档中，由应用决定合并还是删除其中一个。

## 分区归属与条件更新

库存、账户余额、优惠券额度、座位和唯一用户名都不能用 PN-Counter 解决。两个地域各剩 1 件库存，各自收到下单请求并本地扣减，合并后计数收敛到 -1：副本一致了，业务不变量却已经破坏。收敛性只保证副本相同，不保证值有意义。

这类数据先确定归属。按业务键（SKU、账户 ID）哈希到 home 区域，写请求路由到 home 处理，其他区域只承接本地读或把写转发过去；故障切换时把归属连同 fencing token 一起转移，旧的 home 拿到的 token 已过期，写入在存储侧被拒绝，避免脑裂后两边同时扣减。

条件更新把不变量压到单条语句里。这段事务在归属分片执行，幂等键和库存检查在同一个本地事务内：

```sql
BEGIN;
INSERT INTO inventory_ledger (idempotency_key, sku, delta)
VALUES ('order-9f2-deduct', 'A-1001', -1);   -- 唯一键冲突说明已扣过，捕获后返回
UPDATE inventory
SET stock = stock - 1, version = version + 1
WHERE sku = 'A-1001' AND stock >= 1;        -- affected_rows = 0 则回滚，库存不足
COMMIT;
```

affected_rows 为 1 才继续，为 0 说明库存不足或并发请求已经扣完，事务回滚。幂等键的唯一约束让重试不重复扣减，账本表留痕便于对账。跨地域场景不要假设单条 SQL 能跨区域原子执行：两阶段预占写进归属区域，超时释放由补偿任务处理，最终靠定时对账修正差异。

强一致的唯一约束和跨行不变量依赖共识。Cassandra 的轻量事务用 Paxos 实现 compare-and-set，`IF NOT EXISTS` 这类条件写入能保证线性一致，但要多轮往返，冲突或跨地域延迟高时性能下降明显，只适合低竞争的关键路径。ID 分段、按租户分区也能在应用层避免大多数跨区域唯一性冲突。

## 冲突审计与分区演练

每条被合并或丢弃的写入应记录实体键、基础版本、双方版本、来源区域、时间戳、获胜规则和合并器版本，冲突率突增时能报警；删除类的 tombstone 也要有存活计数，否则运维看不到元数据膨胀。日志里带规则版本，合并规则升级后可以回溯某一时刻为什么选出这个值。

合并函数适合用属性测试验证。随机生成三个副本的操作序列，按不同顺序、不同分组以及重复合并，断言交换律、结合律和幂等律成立：`merge(merge(a, b), c)` 与 `merge(a, merge(b, c))` 的成员集合一致，`merge(a, b)` 与 `merge(b, a)` 一致，重复合并 `merge(x, x)` 不改变状态。人工枚举用例很难覆盖并发交错的组合，固定随机种子跑几千轮更容易暴露实现差异。

测试通过只说明合并规则满足数学性质，系统行为还要在故障下验证。断开地域间复制链路，防火墙丢包或注入网络延迟，两边各自写入同一批 key 后恢复，检查最终值、不变量和审计记录；调整某台机器的系统时间制造偏差，确认不会出现旧写覆盖新写；延迟重放旧状态或旧 delta，验证幂等；在归属切换瞬间制造双写，确认 fencing 生效。演练脚本和结果留在仓库里，规则或依赖版本变化后重跑。

## 参考文档

- [A Comprehensive Study of Convergent and Commutative Replicated Data Types](https://inria.hal.science/inria-00555588/document)
- [Logical Physical Clocks and Consistent Snapshots in Globally Distributed Databases](https://cse.buffalo.edu/tech-reports/2014-04.pdf)
- [Redis Software — Develop applications with Active-Active databases](https://redis.io/docs/latest/operate/rs/databases/active-active/develop/develop-for-aa/)
- [Apache Cassandra Documentation — Data Manipulation](https://cassandra.apache.org/doc/stable/cassandra/developing/cql/dml.html)
- [Martin Kleppmann — CRDTs: The Hard Parts](https://martin.kleppmann.com/2020/07/06/crdt-hard-parts-hydra.html)
- [Apache CouchDB Documentation — Replication and conflict model](https://docs.couchdb.org/en/stable/replication/conflicts.html)
