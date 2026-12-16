---
title: "数据质量与任务调度：Airflow / DolphinScheduler"
date: 2023-10-11 12:21:00
description: "对比 Airflow 与 DolphinScheduler 的 DAG、调度模型和运维特点，并把行数、重复、时效等质量校验做成显式任务接入告警，避免任务成功但数据出错。"
categories:
  - 大数据
tags:
  - 调度
  - 数据质量
cover: /img/covers/data-quality-airflow-dolphinscheduler.svg
---

一次早报事故让我重新审视了调度系统：上游订单表当天的分区因为同步任务失败而为空，但依赖它的汇总任务照常运行，SQL 执行成功、退出码为 0，于是整条链路显示“成功”，报表上却是一片零。调度器负责的是“什么时候跑、按什么顺序跑”，它并不知道数据对不对。数据质量闸门必须自己设计，而且最好成为 DAG 里一个会失败、能阻断下游的显式节点。

另一个问题是调度选型。2023 年国内团队讨论最多的是 Airflow 2.x 和 DolphinScheduler 3.x，一个偏代码定义，一个偏可视化编排。下面分开聊。

<!-- more -->

## 调度器解决的是依赖编排，不是数据正确

Airflow 2.x 的核心概念是 DAG 和 Task，DAG 用 Python 文件定义，调度器周期性解析 DAG 目录，根据 `schedule` 和 `start_date` 计算数据区间并生成 DagRun。真正的任务执行交给 Executor：本地、Celery 或 Kubernetes，生产上常用 Celery 或 K8s 来隔离资源。每个 Task 有独立的重试、超时、SLAs 和回调，TaskFlow API 用 `@dag`、`@task` 装饰器把参数传递写得更像普通 Python 函数。Airflow 2.4 以后还支持 dataset 驱动调度，上游更新完数据集自动触发下游，比固定 cron 更贴近数据依赖。

DolphinScheduler 3.x 采用 Master、Worker、ApiServer、AlertServer 的分离架构，元数据落在关系库，注册中心早期依赖 ZooKeeper。它的工作流在 Web 界面里拖拽生成，任务节点以插件形式支持 Shell、SQL、Spark、Flink、Python、子工作流等，并提供补数、串行等待、条件分支、依赖校验等功能。对不熟悉 Python 的 ETL 或运维同学来说，上手门槛明显更低。

两者都能完成“定时 + 依赖 + 重试 + 告警”，区别主要在协作方式：

| 维度 | Airflow 2.x | DolphinScheduler 3.x |
| --- | --- | --- |
| DAG 定义 | Python 代码，可复用、可参数化、适合 Code Review | 界面拖拽，支持 JSON 导入导出，版本管理需额外手段 |
| 技术栈 | Python，Provider 生态庞大 | Java/Spring Boot，安装包较重，需关系库和注册中心 |
| 任务扩展 | 自定义 Operator、Hook、Python 依赖丰富 | 内置任务插件，自定义插件需按 Java SPI 开发 |
| 回补与重跑 | 清任务、`dags backfill`，按数据区间驱动 | 补数功能直观，按时间范围一键生成实例 |
| 适合团队 | 数据开发以 Python 为主、需要复杂逻辑和 ML 任务 | 以 SQL、Shell、数仓分层为主的团队，偏可视化运维 |

我的选型判断很直接：团队里写 Python 的人多、DAG 需要复用和单元测试、未来会接机器学习或复杂 API 调用，选 Airflow；团队以数仓 SQL 和 Shell 为主、希望运维和业务同学也能看懂依赖关系，选 DolphinScheduler。两者在中等规模下都够用，最怕的是两种并存又没有边界，排障时要在两套系统里来回跳。

## 给 DAG 加上数据质量闸门

质量校验至少覆盖五个维度：完整性（分区是否有数据、行数是否在合理区间）、唯一性（主键是否重复）、有效性（关键字段空值率、取值范围）、时效性（最新事件时间是否滞后）、一致性（上下游汇总值或维度关联是否对得上）。每一项写成独立任务放在生产任务之前，校验不通过就抛异常，让调度器标记失败并阻断下游。

以 Airflow 为例，把校验写成 @task，比藏在 SQL Operator 的返回值里更容易控制阈值和提示信息：

```python
from datetime import datetime
from airflow.decorators import dag, task
from airflow.providers.mysql.hooks.mysql import MySqlHook

@dag(schedule="0 2 * * *", start_date=datetime(2023, 9, 1),
     catchup=False, default_args={"retries": 1})
def dwd_orders_dag():

    @task
    def check_ods_partition(ds: str) -> None:
        hook = MySqlHook(mysql_conn_id="ods_mysql")
        rows = hook.get_records(
            "SELECT COUNT(*), COUNT(DISTINCT order_id) "
            "FROM ods.orders WHERE dt = %s",
            parameters=(ds,),
        )
        total, distinct = rows[0]
        if total == 0:
            raise ValueError(f"ods.orders {ds} is empty")
        if distinct != total:
            raise ValueError(f"duplicate order_id in ods.orders {ds}")
        # 示例阈值：实际按历史分位数动态计算
        if total < 1000:
            raise ValueError(f"ods.orders {ds} only has {total} rows")

    @task
    def build_dwd_orders(ds: str) -> None:
        hook = MySqlHook(mysql_conn_id="dw_mysql")
        hook.run("CALL dwd.sp_build_orders(%s)", parameters=(ds,))

    check_ods_partition() >> build_dwd_orders()

dwd_orders_dag()
```

校验逻辑多了以后，可以整理成规则表，每条规则对应一段返回违规数的 SQL，统一在一个 Python Task 里执行并汇总：

```sql
-- 每条规则返回违规行数，全部为 0 才通过
SELECT 'dup_pk' AS rule, COUNT(*) AS violations
FROM (
    SELECT order_id FROM dwd.orders WHERE dt = '${bizdate}'
    GROUP BY order_id HAVING COUNT(*) > 1
) t
UNION ALL
SELECT 'null_amount', COUNT(*)
FROM dwd.orders WHERE dt = '${bizdate}' AND amount IS NULL
UNION ALL
SELECT 'stale_data', COUNT(*)
FROM dwd.orders
WHERE dt = '${bizdate}'
  AND updated_at < TIMESTAMP '${bizdate} 00:00:00' - INTERVAL 2 DAY;
```

阈值不要一律写死成绝对值。行数校验用“为 0 必失败，偏离近七天均值超过某个比例则告警”更实用，月初月末的波动可以用规则排除。校验结果建议写入一张审计表，记录数据日期、规则名、违规数、是否阻断，排障和复盘时能直接查。

## 告警与失败的区分

不是所有质量问题都值得让作业失败。可以把规则分为两级：阻断级（主键重复、分区为空、核心金额为空）直接抛异常，触发重试后仍失败就阻断下游；告警级（行数偏差、非核心字段空值率升高）只发通知，不打断任务。否则告警一多，大家很快就会把消息群静音，真正的故障反而被淹没。

重试次数也要克制。数据为空可能是上游同步延迟，重试一两次是合理的；语法错误或表不存在，重试十次只是浪费时间。Airflow 可以在 `on_failure_callback` 里把最后一次异常和日志链接直接发到告警渠道，避免只看到“Task failed”而不知道原因。在 DolphinScheduler 里对应的是告警组和失败策略，同时要配置任务超时，防止一个卡死的 SQL 长期占用 Worker 槽位。

## 调度实践里容易踩的坑

- **把 `datetime.now()` 写进任务逻辑**：Airflow 的 `ds`、`data_interval_start` 是由调度逻辑推导出的数据日期，不是实际运行时间。历史回补时，用当前时间会导致每天跑出来的结果都算到错误分区。所有分区裁剪都应使用调度上下文里的数据日期。
- **时区**：Airflow 默认按 UTC 解释时间，cron 表达式和 `start_date` 必须统一时区，否则“凌晨 2 点跑”可能落在北京时间上午 10 点。业务日期和自然运行日期也要明确区分。
- **回补不幂等**：重跑任务时如果用 append 写入，分区数据会翻倍。生产表必须按数据日期覆盖写或使用 MERGE，配合质量校验里唯一性规则兜底。
- **DAG 解析开销**：Airflow 调度器会重复解析 DAG 文件，顶层代码里不要连数据库或发网络请求，重的依赖放到任务函数里懒加载。大任务池要设置 pool 或并发上限，避免一个重跑风暴把数据库打满。
- **调度成功不等于 SLA 达成**：任务 3 点才跑完，报表 2 点半要出，调度器不会报错。需要配置 SLA 或单独监控链路完成时间。

调度器、质量规则和告警策略要一起设计：调度器保证顺序和重试，质量任务负责把“错误的数据”变成“失败的节点”，告警负责让人在正确的时间知道。只做前一段，链路看起来很稳，实际上只是把问题交给了下游。
