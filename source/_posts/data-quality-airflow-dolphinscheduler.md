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

调度系统最容易给人错觉的地方在于：任务失败会报警，任务成功却没人保证数据是对的。上游同步失败导致当天分区为空，依赖它的汇总 SQL 照常执行，退出码为 0，整条链路显示成功，报表上却是一片零。调度器只负责什么时候跑、按什么顺序跑，不知道数据对不对；数据质量闸门要自己设计，最好成为 DAG 里一个会失败、能阻断下游的显式节点。

选型方面，2023 年讨论最多的是 Airflow 2.x 和 DolphinScheduler 3.x：一个用 Python 代码定义 DAG，一个主打可视化编排。两者的调度模型、扩展方式和适用团队差别不小。

<!-- more -->

## 调度器解决的是依赖编排，不是数据正确

Airflow 2.x 的核心是 DAG 和 Task。DAG 用 Python 文件定义，调度器周期性解析 DAG 目录，按 `schedule` 和 `start_date` 计算数据区间并生成 DagRun；Executor 决定任务在哪里跑，本地、Celery 或 Kubernetes 各有取舍，生产上常用 Celery 隔离依赖、用 Kubernetes 隔离资源。每个 Task 可以单独设置重试、超时和回调；TaskFlow API 用 `@dag`、`@task` 装饰器把 XCom 传参写成普通函数调用。Airflow 2.4 引入的 Dataset 驱动调度允许下游 DAG 在上游写出数据集后触发，比固定 cron 更贴近数据依赖。

在 TaskFlow 函数里取调度上下文时有细节要注意：显式声明的上下文参数必须给默认值，否则 DAG 解析阶段会因为拿不到参数而报 `TypeError`。示例里的 `ds` 就是调度器注入的模板上下文变量，表示数据区间起点，格式为 `YYYY-MM-DD`。

DolphinScheduler 3.x 采用 Master、Worker、ApiServer、AlertServer 分离的架构，元数据放在关系库，注册中心早期依赖 ZooKeeper。工作流在界面里拖拽生成，任务节点以插件形式支持 Shell、SQL、Spark、Flink、Python、子工作流等，自带补数、串行等待、条件分支、依赖校验和失败策略。对不熟悉 Python 的 ETL 或运维人员来说，上手门槛明显更低。

两者都能完成定时、依赖、重试和告警，差别主要在协作方式和扩展成本：

| 维度 | Airflow 2.x | DolphinScheduler 3.x |
| --- | --- | --- |
| DAG 定义 | Python 代码，可复用、可参数化，适合 Code Review | 界面拖拽，支持 JSON 导入导出，版本管理需额外手段 |
| 技术栈 | Python，Provider 生态庞大 | Java/Spring Boot，组件多，需关系库和注册中心 |
| 任务扩展 | 自定义 Operator、Hook，Python 库丰富 | 内置任务插件，自定义插件按 Java SPI 开发 |
| 回补与重跑 | 清任务或 `dags backfill`，按数据区间驱动 | 补数功能直观，按时间范围生成实例 |
| 适合团队 | 数据开发以 Python 为主，需要复杂逻辑和 ML 任务 | 以 SQL、Shell、数仓分层为主，偏可视化运维 |

选型判断可以更直接一点：写 Python 的人多、DAG 需要复用和单元测试、要接机器学习或复杂 API 调用，选 Airflow；团队以数仓 SQL 和 Shell 为主、希望运维和业务同学也能看懂依赖关系，选 DolphinScheduler。中等规模下两者都够用，最怕两套并存又没有边界，排障时要在两个系统之间来回切换。

## 给 DAG 加上数据质量闸门

质量校验至少覆盖五个维度：完整性（分区是否有数据、行数是否在合理区间）、唯一性（主键或业务键是否重复）、有效性（关键字段空值率、取值范围）、时效性（最新事件时间是否滞后）、一致性（上下游汇总值或维度关联是否对得上）。每条规则写成独立任务放在生产任务之前，校验失败抛异常，让调度器标记失败并阻断下游。下面的 Airflow 示例把校验写成 `@task`，比塞进 SQL Operator 的返回值里更容易控制阈值和错误信息：

```python
from datetime import timedelta
import pendulum
from airflow.decorators import dag, task
from airflow.providers.mysql.hooks.mysql import MySqlHook

@dag(
    schedule="0 2 * * *",
    start_date=pendulum.datetime(2023, 9, 1, tz="Asia/Shanghai"),
    catchup=False,
    default_args={"retries": 1, "retry_delay": timedelta(minutes=5)},
)
def dwd_orders_dag():

    @task
    def check_ods_partition(ds=None) -> None:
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
    def build_dwd_orders(ds=None) -> None:
        hook = MySqlHook(mysql_conn_id="dw_mysql")
        hook.run("CALL dwd.sp_build_orders(%s)", parameters=(ds,))

    check_ods_partition() >> build_dwd_orders()

dwd_orders_dag()
```

规则多了以后，可以维护一张规则表，每条规则对应一段返回违规数的 SQL，在一个 Python 任务里统一执行和汇总。占位符形式取决于调度系统和模板渲染方式，下面用 `${bizdate}` 示意：

```sql
-- 每条规则返回违规数，全部为 0 才通过
SELECT 'dup_pk' AS rule, COUNT(*) AS violations
FROM (
    SELECT order_id FROM dwd.orders WHERE dt = '${bizdate}'
    GROUP BY order_id HAVING COUNT(*) > 1
) t
UNION ALL
SELECT 'null_amount', COUNT(*)
FROM dwd.orders WHERE dt = '${bizdate}' AND amount IS NULL
UNION ALL
SELECT 'stale_data',
       CASE WHEN COALESCE(MAX(updated_at), TIMESTAMP '1970-01-01 00:00:00')
                 < TIMESTAMP '${bizdate} 22:00:00'
            THEN 1 ELSE 0 END
FROM dwd.orders
WHERE dt = '${bizdate}';
```

阈值不要一律写死成绝对值。行数校验用“为 0 必失败，偏离近七天均值超过一定比例则告警”更实用，月初月末或大促的波动可以单独加排除规则。校验结果建议落到审计表，记录数据日期、规则名、违规数、是否阻断和执行时间，排障与复盘时能直接查。规则引擎不必从零造，Great Expectations、Soda Core、dbt tests 或 Spark 上的 Deequ 都能表达大部分行级和集合级校验，关键是把结果接回调度器并能阻断下游，而不是另起一套孤立的报告。

## 告警与失败的区分

不是所有质量问题都值得让作业失败。可以把规则分成两级：阻断级（主键重复、分区为空、核心金额为空）直接抛异常，触发重试后仍失败就阻断下游；告警级（行数偏差、非核心字段空值率升高）只发通知，不打断任务。否则告警一多，消息群很快被静音，真正的故障反而被淹没。

重试次数也要克制。数据为空可能是上游同步延迟，重试一两次合理；语法错误或表不存在，重试十次只是浪费时间。Airflow 可以在 `on_failure_callback` 里把异常和 task_instance 信息发到告警渠道，需要日志地址时按部署的日志目录或前端地址拼出链接。DolphinScheduler 对应的是告警组、失败策略和任务超时，超时配置能防止一条卡死的 SQL 长期占用 Worker 槽位。

## 调度实践里容易踩的坑

- 把 `datetime.now()` 写进任务逻辑。Airflow 的 `ds`、`data_interval_start` 是由调度逻辑推导出的数据日期，不是实际运行时间。历史回补时用当前时间会把结果写到错误分区，分区裁剪应统一使用调度上下文里的数据日期。
- 时区。Airflow 的 cron 表达式和 `start_date` 必须统一时区；不带时区的 `start_date` 会按部署的默认时区解释，常见默认值是 UTC，结果“凌晨 2 点跑”可能落在北京时间上午 10 点。业务日期和自然运行日期也要明确区分。
- 回补不幂等。重跑任务时用 append 写入会让分区数据翻倍。生产表按数据日期覆盖写或使用 MERGE，再由唯一性规则兜底。
- DAG 解析开销。调度器会周期性重复解析 DAG 文件，顶层代码不要连数据库或发网络请求，重依赖放到任务函数里懒加载；调度解析本身有超时限制，单文件过重会让任务迟迟不被调度。大任务池要设置 pool 或并发上限，避免重跑风暴打满数据库。
- 调度成功不等于 SLA 达成。任务 3 点才跑完、报表 2 点半就要出，调度器不会报错。需要配置 SLA 或单独监控链路完成时间。

调度器、质量规则和告警策略要一起设计：调度器保证顺序和重试，质量任务把“错误的数据”变成“失败的节点”，告警让人在正确的时间知道。只做前一段，链路看起来很稳，实际上只是把问题交给了下游。

## 参考文档

- [Apache Airflow 2.7.1 Documentation — DAGs](https://airflow.apache.org/docs/apache-airflow/2.7.1/core-concepts/dags.html)
- [Apache Airflow 2.7.1 Documentation — TaskFlow API](https://airflow.apache.org/docs/apache-airflow/2.7.1/tutorial/taskflow.html)
- [Apache Airflow 2.7.1 Documentation — Data-aware Scheduling](https://airflow.apache.org/docs/apache-airflow/2.7.1/authoring-and-scheduling/datasets.html)
- [Apache DolphinScheduler 3.1.9 Documentation — Architecture Design](https://github.com/apache/dolphinscheduler/blob/3.1.9/docs/docs/en/architecture/design.md)
- [Astronomer — How to Implement Data Quality Checks Using Airflow](https://www.astronomer.io/blog/how-to-keep-data-quality-in-check-with-airflow/)
