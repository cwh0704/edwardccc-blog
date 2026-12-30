---
title: "DuckDB 与嵌入式分析：轻量 OLAP 的新选择"
date: 2025-10-15 21:44:00
description: "DuckDB 以进程内向量化执行直接查询 Parquet 和 CSV，结合本地分析、数据管道与测试场景，讲清扩展机制、资源限制和并发边界。"
categories:
  - 大数据
tags:
  - DuckDB
  - OLAP
cover: /img/covers/duckdb-embedded-olap.svg
---

一份按天归档的日志，只需要查某个接口的请求数和延迟分位数，启动分布式任务会增加准备成本。DuckDB 可以在进程内直接查询 Parquet，但“直接查”仍涉及解码、内存分配和文件读取。判断是否适合嵌入应用，需要同时看扫描路径、文件布局、并发写入和资源隔离。

<!-- more -->

## 进程内执行与读取剪枝

DuckDB 没有独立服务进程，应用通过库调用执行 SQL。列式算子以向量传递数据，标准向量包含二千零四十八行，减少逐行调用和分支判断。聚合、排序、连接仍然需要中间状态；省掉网络传输，不会省掉这些算子的计算量，更不会自动获得跨机器执行能力。

Parquet 直查的收益来自少读数据。投影下推只读取查询涉及的列，行组统计允许排除不可能匹配的范围，目录中的 Hive 分区值允许跳过整批文件。这三层剪枝依赖不同信息：目录过滤成功，不代表文件内部的行组也被跳过；查询结果只有三行，也不能据此推断只读了三行。

### 文件布局决定过滤的粒度

按日期分区适合时间范围查询，按高基数字段逐值分目录容易产生大量小文件。文件内部按常用范围列排序，可以收紧行组最小值和最大值，但每次重写都要支付排序成本。全量扫描且只做一次的探索，先排序再查询可能比直接扫描更昂贵，布局优化应围绕反复出现的查询。

直查外部文件也不等于无条件零拷贝。压缩页需要解码，字符串和聚合状态会分配内存。文件来自对象存储时，还会遇到请求次数、凭据和重试问题。原生数据库表与外部文件应分别记录读取成本，不能把本地缓存命中的结果推广成远端访问能力。

## 用六行数据验证分区读取

实验固定使用 DuckDB 一点四版本，只写临时目录，不读取业务文件。两个日期各生成一个分区，目标日期包含三个订单接口请求和一个其他接口请求。查询同时过滤日期与接口，断言计数、总延迟和连续分位数，再查看实际读取文件数。安装命令可放入独立虚拟环境。

```bash
python3 -m venv /tmp/duckdb-lab-env
/tmp/duckdb-lab-env/bin/python -m pip install duckdb==1.4.0
```

```python
import datetime
import tempfile
from pathlib import Path
import duckdb

with tempfile.TemporaryDirectory(prefix="duckdb-lab-") as work:
    with duckdb.connect(":memory:") as con:
        con.execute("SET threads = 2; SET memory_limit = '128MB';")
        con.execute("""
            CREATE TABLE logs (
                dt DATE, service VARCHAR, latency_ms INTEGER
            );
            INSERT INTO logs VALUES
                ('2025-09-15', 'order-api', 10),
                ('2025-09-15', 'order-api', 30),
                ('2025-09-15', 'order-api', 50),
                ('2025-09-15', 'other-api', 999),
                ('2025-09-16', 'order-api', 80),
                ('2025-09-16', 'order-api', 100);
        """)
        out = (Path(work) / "logs").as_posix()
        con.execute(f"COPY logs TO '{out}' (FORMAT PARQUET, PARTITION_BY (dt))")
        sql = f"""
            SELECT dt, count(*), sum(latency_ms),
                   quantile_cont(latency_ms, 0.95)
            FROM read_parquet('{out}/**/*.parquet', hive_partitioning = true)
            WHERE dt = DATE '2025-09-15' AND service = 'order-api'
            GROUP BY dt ORDER BY dt
        """
        rows = con.execute(sql).fetchall()
        assert len(rows) == 1
        assert rows[0][:3] == (datetime.date(2025, 9, 15), 3, 90)
        assert abs(rows[0][3] - 48.0) < 1e-9
        print("files", len(list(Path(out).rglob("*.parquet"))))
        for day, count, total, p95 in rows:
            print(day.isoformat(), count, total, f"{p95:.1f}")
        plan = con.execute("EXPLAIN ANALYZE " + sql).fetchone()[1]
        for line in plan.splitlines():
            if "Scanning Files:" in line or "Total Files Read:" in line:
                print(line.strip("│ "))
```

本地测试环境实际输出，列顺序是日期、请求数、总延迟、九十五分位延迟，单位为毫秒。

```text
files 2
2025-09-15 3 90 48.0
Scanning Files: 1/2
Total Files Read: 1
```

分位数四十八来自十、三十、五十之间的连续插值，与取排序后某个离散元素不同。实验确认日期目录被裁剪、其他接口被过滤，没有测量吞吐，也没有证明行组统计生效。六行数据不足以检验落盘、大文件并行读取和小文件调度开销，相关结论不能从这段输出推导。

## 一次探索与重复分析的分界

重复查询 CSV 会重复解析文本，并再次承担类型推断成本。字段格式稳定时，显式指定列类型比抽样推断可靠；金额列后半段出现空串、日期列混入异常值，都应在导入阶段明确报错或记录拒绝行，不能静默改成字符串让下游统计失去含义。

| 数据形态 | 优先路径 | 需要验证的代价 |
| --- | --- | --- |
| 单次读取少数列 | 直接查询 Parquet | 文件打开与解码 |
| 重复扫描同一份 CSV | 导入原生表或转 Parquet | 首次转换与临时空间 |
| 高频范围过滤 | 分区并调整行组布局 | 重写成本与文件数量 |
| 多进程在线点写 | 使用服务型数据库 | 连接与事务管理 |

原生表适合反复连接、聚合和校验，代价是多保存一份数据。转换任务需要固定源文件清单与完成标记，失败后输出目录不能被后续任务误当成完整分区。先写新目录、校验行数和关键列，再切换读取位置，保留旧文件直到验收通过，回滚才有明确落点。

数据管道测试可以复用这套临时目录模式。除行数外，还要断言主键是否重复、连接是否放大、空值是否改变分组。小样本适合验证转换语义；资源上限和执行时间应在另一套接近实际分布的样本中评估，避免把正确性测试包装成性能证据。

## 资源上限与扩展加载

默认内存限制大约按可用物理内存的八成设置，但它主要约束缓冲管理器，无法覆盖所有进程分配。容器内仍需设置进程级内存限制，线程数也应显式收紧。排序、哈希连接和窗口计算同时存在时，中间状态可能叠加，调大内存不应成为唯一处理手段。

临时目录承担外存计算的溢写，应放在容量可监控的独立位置。磁盘满、目录不可写和进程被终止都可能使查询失败。降低并发、先过滤再连接、分批物化中间结果，可以缩小峰值状态；这些改写需对照行数和空值语义，确认减少输入后仍保留原查询结果。

### 扩展应在部署阶段确定

网络文件访问等能力依赖扩展。自动安装和自动加载方便探索，却会把网络可用性带入任务启动路径。部署时固定数据库与扩展版本，提前安装并验证加载，运行阶段限制不必要的下载。扩展安装失败不能回退到无过滤的全量读取，也不应绕过凭据检查。

数据库加密、合并写入等能力不影响本篇实验选择，基础验证无需额外扩展。资源配置应由任务复杂度决定，保留线程、内存和临时空间的原配置，出现回归时先恢复配置与文件布局。运行成功只代表这次查询完成，进程峰值内存仍需单独观察。

## 文件并发与应用边界

同一数据库文件的读写由单个进程管理，进程内部可使用多个连接和线程。多个进程同时访问时应采用只读方式，不能把同一可写文件挂给多个服务实例。单进程内的乐观并发控制也会产生更新冲突，重试需要有次数和时间预算，不能无限等待。

外部 Parquet 文件不受数据库事务统一保护。扫描期间被覆盖、删除或追加的目录，可能产生缺文件、重复读取或不同查询看到不同输入。用不可变文件和固定清单定义快照，比依赖目录即时枚举更可控；删除旧分区前需确认没有读者仍在使用。

嵌入常驻应用时，分析查询和请求处理共享进程命运。大聚合触发内存不足，可能同时影响在线接口；长查询也会占用工作线程。独立工作进程、队列限流和取消预算能隔离这种风险，不能仅凭没有服务端部署就认为没有运维成本。

适用范围可以落到具体约束：数据与中间状态在单机资源内、写入归属明确、文件发布有原子边界、失败能够重跑。需要跨节点执行、多写进程事务或高并发点更新时，应保留服务型数据库或分布式引擎，让 DuckDB 承担探索、对账和转换测试。

## 参考文档

- [DuckDB 1.4 Docs — Reading and Writing Parquet Files](https://duckdb.org/docs/1.4/data/parquet/overview.html)
- [DuckDB 1.4 Docs — Concurrency](https://duckdb.org/docs/1.4/connect/concurrency.html)
- [DuckDB 1.4 Docs — Configuration](https://duckdb.org/docs/1.4/configuration/overview.html)
- [DuckDB 1.4 Docs — Extensions](https://duckdb.org/docs/1.4/extensions/overview.html)
- [Why Use DuckDB for Analytics?](https://motherduck.com/blog/six-reasons-duckdb-slaps/)
