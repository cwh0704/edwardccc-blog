---
title: "Feature Store 与实时特征：AI 应用的数据基础设施"
date: 2026-10-23 23:26:00
description: "解释离线与实时特征不一致的常见来源，介绍特征注册、点时间关联、流批回填和在线服务的设计要点，并比较自建 Feature Store 与现成平台的适用场景。"
categories:
  - 大数据
tags:
  - Feature Store
  - 实时数据
cover: /img/covers/feature-store-realtime-features.svg
---

离线评估 AUC 很好，模型上线后点击率却明显低于预期；把线上日志拉回来分析，常见的问题是训练时用的“用户近七天订单数”和线上实时算出来的值对不上。更糟的是，训练集里混进了标签时间之后才产生的数据，模型在离线看起来“记住”了未来，上线自然原形毕露。这类问题在推荐、风控、搜索里很常见，也是 Feature Store 被反复提起的原因。

但 Feature Store 不是一个装上就能解决问题的数据库。理解它的核心矛盾，也就是离线批量计算与在线实时服务之间如何保持一致，比选型更重要。

<!-- more -->

## 训练与服务偏差从哪里来

特征不一致通常有几个固定来源，排查时可以按顺序检查：

1. **逻辑分叉**：离线用 Spark SQL 写一份，线上用 Java 或 Flink 再写一份，需求变更后只改其中一边。
2. **时间语义不同**：离线按事件时间聚合，线上按处理时间或窗口滑动，延迟数据、时区和乱序事件的处理方式不一致。
3. **点时间关联错误**：生成训练样本时直接拿“当前最新”的特征表去拼历史标签，导致未来信息泄漏。
4. **缺失值与默认值不一致**：离线缺失填 0，线上返回空字符串，模型拿到的输入分布其实不同。
5. **批次与流式的刷新周期**：离线 T+1 更新，线上分钟级更新，特征新鲜度不同，但模型训练时并不知道这个时间差。

完全消除离线与实时的实现差异通常不现实，工程上更实际的目标是：定义只有一份，计算逻辑可重放，时间语义明确，并且能持续度量两边的分布差异。

## 特征注册：把定义变成可评审的资产

Feature Store 更核心的价值在注册表：特征的业务含义、实体键、数据来源、时间字段、TTL、默认值、负责人和版本都在一处管理。没有注册表，特征散落在各个模型脚本和临时表中，换个人就不知道 `user_score_v3` 是什么，也查不到哪些模型依赖它。

下面是一段用 Feast 定义特征视图的示例。实际项目中可以用开源框架，也可以用内部配置加 SQL 模板实现，关键是定义与计算解耦：

```python
from datetime import timedelta
from feast import Entity, FeatureView, Field, FileSource
from feast.types import Float32, Int64

user = Entity(name="user", join_keys=["user_id"])

order_stats_source = FileSource(
    name="user_order_stats_source",
    path="s3://example-bucket/warehouse/user_order_stats/",
    timestamp_field="event_ts",
    created_timestamp_column="created_at",
)

user_order_stats = FeatureView(
    name="user_order_stats",
    entities=[user],
    ttl=timedelta(days=7),
    schema=[
        Field(name="orders_7d", dtype=Int64),
        Field(name="gmv_7d", dtype=Float32),
    ],
    source=order_stats_source,
    online=True,
)
```

`created_timestamp_column` 用来区分同一事件时间的多次写入，点时间关联遇到重复时间戳时能选到较新的版本；如果不填，重复数据会带来不确定的结果。注册表还需要和版本控制、数据血缘打通：每个特征的值由哪张源表、哪个任务计算，有哪些下游模型使用，变更时要通知谁。特征版本升级时，在线存储的 key 或值格式最好带 schema 版本，支持新旧版本双写和灰度切换，避免一边发版一边推理服务读错格式。离线和在线读取也应走同一套 SDK，减少“线下用 Python、线上用另一套代码”的偏差：

```python
from feast import FeatureStore

store = FeatureStore(repo_path="./feature_repo")
# 离线训练：标签时间列需命名为 event_timestamp，Feast 按点时间关联
entity_df = labels_df.rename(columns={"label_ts": "event_timestamp"})
training_df = store.get_historical_features(
    entity_df=entity_df,
    features=["user_order_stats:orders_7d", "user_order_stats:gmv_7d"],
).to_df()

# 线上推理：按实体键批量取最新特征
online = store.get_online_features(
    features=["user_order_stats:orders_7d", "user_order_stats:gmv_7d"],
    entity_rows=[{"user_id": 1001}, {"user_id": 1002}],
).to_dict()
```

## 点时间关联与回填

训练样本的生成是离线侧最容易出错的地方。假设标签发生在 `label_ts`，特征必须取 `label_ts` 之前最新的一版快照，不能取快照表里的最大时间。很多 SQL 引擎支持 ASOF JOIN，可以按时间就近关联；以 ClickHouse 为例，示例写法如下：

```sql
SELECT
    l.user_id,
    l.item_id,
    l.label_ts,
    l.clicked,
    f.orders_7d,
    f.gmv_7d
FROM ml.training_labels AS l
ASOF JOIN ml.user_order_stats_snapshots AS f
    ON l.user_id = f.user_id AND l.label_ts >= f.snapshot_ts
WHERE l.label_ts >= '2026-08-01 00:00:00'
  AND l.label_ts <  '2026-08-08 00:00:00';
```

这里有几个细节。第一，ClickHouse 的 `ASOF JOIN` 默认是内连接，没有特征记录的用户会被丢掉，训练前要明确是补默认值还是单独处理；需要保留左表时改成 `ASOF LEFT JOIN`，再对空值做显式填充。第二，`ON` 里必须有一个等值条件加一个最近匹配条件，快照表要按 `(user_id, snapshot_ts)` 去重，否则同一时间戳有多行时选取结果不确定。第三，快照表的时间字段必须来自业务事件时间，而不是数仓入库时间；如果上游是 CDC 同步，要防止同一业务事件被重复或延迟写入。第四，回填历史特征时，计算逻辑要能重放输入日志或分区数据；如果只保留在线存储的当前值，是无法补出历史快照的。因此流批一体的特征管道通常会把在线结果同时写入离线表（如 Iceberg、Paimon）形成可回放快照。

## 实时特征：流计算与在线服务

实时特征一般由流处理任务产出：从消息队列读取订单、曝光、行为事件，按事件时间开窗聚合，结果写入在线存储。典型实现在 Flink 里按 `user_id` 分键，配置水位线和允许迟到时间，把延迟事件侧输出后补写离线或做修正。为了幂等，常见做法是给每个聚合值附带事件时间和版本号，只接受更新的数据；否则任务重启或消费重复消息会让计数膨胀。在 Redis 里可以用 Lua 脚本把比较和写入做成原子操作：

```lua
-- KEYS[1] = 特征 hash 键；ARGV[1] = 新值；ARGV[2] = 事件时间/版本号；ARGV[3] = TTL 毫秒
local cur = redis.call('HMGET', KEYS[1], 'value', 'version')
if (not cur[2]) or tonumber(ARGV[2]) > tonumber(cur[2]) then
  redis.call('HSET', KEYS[1], 'value', ARGV[1], 'version', ARGV[2])
  redis.call('PEXPIRE', KEYS[1], ARGV[3])
  return 1
end
return 0
```

在线存储多选 Redis 或专用 KV，需要考虑：

- **访问延迟与批量读取**：排序模型一次要取成百上千个候选对象的特征，逐条读 Redis 会拖垮延迟，需要 pipeline 或 MGET 批量接口，并配合本地缓存；但本地缓存会放大新鲜度问题，需要设很短的缓存时间或按版本失效。
- **内存与 TTL**：所有用户都存全量特征不现实，按业务保留周期设置 TTL；冷用户回源到离线或使用默认值。
- **新鲜度与降级**：在线值带更新时间戳，超过新鲜度阈值时按规则降级，记录指标，而不是让模型默默吃旧数据。
- **一致性监控**：把线上实际取到的特征值抽样记录（注意隐私，可只记哈希或分桶值），与离线回溯结果对比均值、分位数和空值率，设置差异告警；同时监控特征延迟，即事件时间到可查询时间的时间差。

## 自建还是用平台

小团队只有一两个模型时，不必一上来就上完整 Feature Store。可以用“统一特征表规范 + 点时间 join 模板 + 在线存储约定 + 监控脚本”先解决一致性问题，等模型和团队多了，再抽象出注册表和服务层。若已有成熟的流计算和数仓体系，自建在线/离线存储适配通常更可控；但元数据服务、权限、回填调度和监控这些配套工程往往比核心存储更费时间。

Feast 这类开源框架适合已经有 Redis、数仓和调度体系，希望统一 SDK 与注册表的团队；云厂商的托管 Feature Store 减少运维，但要评估数据出口、锁定成本和扩展性。选择时最该问的是：谁来写特征定义、谁来值班、回填多久能完成、如何验证一致性，这些问题比“支持多少种数据源”更决定成败。

## 常见误区与边界

- 把 Feature Store 当成离线数仓的替代品：它解决的是特征生命周期和一致性，不是通用分析存储。
- 只关注在线延迟，忽略新鲜度和回填能力：故障恢复和模型重训时，回填能力决定交付速度。
- 无脑实时化：并非所有特征都需要秒级更新，能做到准实时且能回放，往往比复杂流任务更划算。
- 忽视隐私与权限：特征里可能含手机号、设备标识等敏感字段，注册表要标敏感级别并做脱敏或哈希。
- 没有质量监控：上游数据缺失、任务延迟都会以“模型效果波动”的形式出现，必须让特征延迟、空值率、分布漂移进入告警。

特征基础设施的价值不在于多一个组件，而在于让数据团队、算法团队和在线服务对同一个特征定义负责。当训练和服务之间的偏差可以被定义、被发现、被度量，模型效果才真正可复现。

## 参考文档

- [Feast 文档 — Point-in-time joins](https://docs.feast.dev/getting-started/concepts/point-in-time-joins)
- [Feast 文档 — Feature retrieval](https://docs.feast.dev/getting-started/concepts/feature-retrieval)
- [ClickHouse 文档 — JOIN (ASOF JOIN)](https://clickhouse.com/docs/reference/statements/select/join)
- [Feast Blog — What is a Feature Store?](https://feast.dev/blog/what-is-a-feature-store/)
- [AWS Machine Learning Blog — Build accurate ML training datasets using point-in-time queries with Amazon SageMaker Feature Store](https://aws.amazon.com/blogs/machine-learning/build-accurate-ml-training-datasets-using-point-in-time-queries-with-amazon-sagemaker-feature-store-and-apache-spark/)
