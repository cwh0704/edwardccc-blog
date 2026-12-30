# 全量文章表达审阅记录

审阅日期：2026-12-29。对象为本轮开始时的 **204 篇工作树文章**，包含上一轮尚未提交的深化、图表与段落改进；没有用旧提交覆盖文章。

## 结果与范围

- 逐篇审读 **204 篇**，修订 **178 篇**，另外 **26 篇**保留原文。
- 应用 **635 次精确替换**：584 次文风建议，51 次语义、边界与实验口径复核。次数不等于独立句数、技术错误数或“AI 生成比例”；同一段可能包含多次局部替换。
- 修订后的纯中文字数最低 **1602**，最高 **2624**；最长自然段 **298 字符**，超过 300 字符的自然段为 **0**。
- 全量严格检查：**0 错误、0 警告、0 跨篇重复段落**。仍有图表或小节方面的 INFO 建议，不表示本轮已经补齐全部文章的视觉表达或主干长文深度。
- 元数据、日期、文件名、全部代码与图表围栏、参考文档、阿拉伯数字和数值单位均保持不变。唯一登记的行内术语例外是删除 CDC 文章中误用的事件类型名，修订依据固定在 CDC 2.4 源码。

本轮检查的是表达质量，不判断作者身份，不使用所谓 AI 检测器，也不承诺检测分数。技术准确性检查针对审读中发现的明确矛盾与范围问题，不等于重新执行所有框架、集群和性能实验。

## 处理的主要表达问题

### 模板开场与通用收尾

减少“演示很简单，上线立即出问题”“先想清楚就能稳定”“比背参数更重要”等可用于任意主题的论述。保留具体场景，但把失效条件、资源范围和验证对象直接写出，不给每篇文章套同一种开场或结尾。

### 情绪化或拟人化措辞

将“撑爆”“拖垮邻居”“全死在网关”“玄学”“保险箱”等改为资源耗尽、并发干扰、截止时间终止、样本波动或投递保证等具体含义。没有机械删除必要的故障严重性、权限要求与算法约束。

### 缺少条件的比较与保证

收窄“最省心”“收益最大”“上限明显更高”“必然符合 Schema”等判断。涉及性能、成本或可用性的结论，优先写明负载、测量对象、支持范围和失败条件；没有把缺少证据的结论改写成另一种肯定结论。

### 个人习惯背书与审阅式自证

减少“我一般”“不要以为”“没有伪装成”“不能宣称上线成功”等表达。必要的“未编译、预期输出、离线模型、未验证集成”状态仍保留在对应实验附近，并改为明确的覆盖范围，未将预期结果提升为实测结果。

## 代表性前后对照

| 类型 | 修订前的表达 | 修订后的处理 |
| --- | --- | --- |
| 情绪化判断 | “没有评估集的 RAG 优化很容易变成玄学。” | “缺少固定评估集时，RAG 改动难以区分真实改善与样本波动。” |
| 拟人化故障 | “高难度请求全死在网关。” | 明确为首包超时在模型仍计算时终止请求，并单独统计长尾延迟。 |
| 泛化比较 | “直接查 Paimon……往往更省心。” | 明确减少的是需要对账和故障恢复的同步链路，并保留低延迟需求前提。 |
| 授权边界 | 卡片名称写了“退款”，不能据此判断权限和结果。 | 直接写成执行退款仍需调用方权限校验，返回结论仍需业务验证。 |
| 格式保证 | “生成的文本在语法层面必然符合 Schema。” | 限定为约束后端支持且完整生成，并保留截断、中断与应用校验。 |
| 实验身份 | 同一表格既称“实测”又称“测试环境示例数据”。 | 明确为说明评审方法的示例，不作为三引擎实测基准；指出探针未覆盖写入、磁盘与恢复。 |

示例文章：[A2A 的权限与路由边界](source/_posts/a2a-multi-agent-protocol.md:21)、[RAG 评估](source/_posts/rag-basics-retrieval-augmented-generation.md:114)、[技术选型的示例口径](source/_posts/technology-selection-framework.md:39)。

## 技术语义复核

四组审读共提出 **70 条技术候选标记**，不是 70 个已确认错误。逐条处置记录在 [technical-triage.json](tools/style-audit/technical-triage.json)：

- **18 条**概念混淆或内文矛盾已修正。
- **19 条**收窄了未经证实的范围、保证或实验身份；不意味着原结论已获得新的实测支持。
- **33 条**仍需特定版本文档、执行计划或环境实验核验。本轮未将它们判定为错误，也没有推测性改写 API、版本或实验输出。

### 已修正的典型问题

- **一次性 Token 与处理租约**：原子删除的 Token 不会因业务耗时超过 TTL 而再次有效；处理中状态进入独立幂等记录，不再把状态键交给存在性删除脚本。
- **余弦与评分映射**：原始余弦可能为负，索引 kNN 余弦评分经过映射；不再把两者都描述为同一非负区间。
- **CDC 2.4 的 schema 输出**：保留 `includeSchemaChanges(true)`，说明输出形式由反序列化器决定，删除不属于该版本接线示例的类型名。
- **HBase 合并单位**：major compaction 以列族 Store 为单位，不将一个 Region 的全部列族合成一个文件。
- **弱引用**：增加 GC 判定为弱可达的前提，不再说任意 GC 都会回收仍强可达的对象。
- **任务取消**：普通 Future 也仅尝试中断，实际退出仍依赖任务响应中断与客户端超时。
- **历史回填**：先回填再建物化视图需要暂停写入、排空在途请求，或另设无遗漏、无重叠的增量分界。
- **缓存与检查点**：缓存减少重复计算，但不等同于截断 RDD 血缘。
- **资源与观测边界**：CPU requests 不直接等同于 CFS 限额；时间窗聚合不证明请求级因果；进入 Collector 的全部 span 不等于上游未采样的全部流量。

### 复核依据与限制

主要依据包括文章内的执行路径、配置与示例代码，以及明确版本的一手资料。详细的精确替换及依据在 [technical-corrections.json](tools/style-audit/technical-corrections.json)。

- [Elasticsearch 8.7 — dense_vector](https://www.elastic.co/guide/en/elasticsearch/reference/8.7/dense-vector.html)
- [Flink CDC release-2.4.0 — MySqlSourceBuilder](https://github.com/apache/flink-cdc/blob/release-2.4.0/flink-connector-mysql-cdc/src/main/java/com/ververica/cdc/connectors/mysql/source/MySqlSourceBuilder.java)
- [Flink CDC release-2.4.0 — JsonDebeziumDeserializationSchema](https://github.com/apache/flink-cdc/blob/release-2.4.0/flink-connector-debezium/src/main/java/com/ververica/cdc/debezium/JsonDebeziumDeserializationSchema.java)
- [HBase 2.2 — Compaction](https://hbase.apache.org/2.2/book.html#compaction)
- [Java SE 8 — WeakReference](https://docs.oracle.com/javase/8/docs/api/java/lang/ref/WeakReference.html)
- [Java SE 11 — Future](https://docs.oracle.com/en/java/javase/11/docs/api/java.base/java/util/concurrent/Future.html)
- [ClickHouse — Backfilling](https://clickhouse.com/docs/data-modeling/backfilling)

资料版本不匹配时，没有直接把较新版本的能力移入旧日期文章。未决项包括部分查询计划、自动提交时序、扩缩容容量、版本特性与对象存储语义；它们留在审阅清单中，而非改写为猜测。

## 校验与可追溯性

| 检查 | 结果 |
| --- | --- |
| 全量覆盖与前后哈希 | 204 篇全部通过，26 篇保留原文 |
| 精确替换与保护项 | 635 次全部通过，唯一行内术语例外显式登记 |
| 严格文章检查 | 0 错误、0 警告、0 跨篇重复段落 |
| 工具回归测试 | 27 个测试通过：图表围栏 6、段落重排 8、文章检查 5、替换保护 8 |
| 代码语法静态检查 | Python AST 80 段、Shell 110 段通过；1 段交互式终端记录跳过 |
| 干净构建 | `npm run clean` 与 `npm run build` 通过 |
| Mermaid 浏览器回归 | 28 篇中的 29 张图，在 1440px 桌面与 390px 移动端均通过；PJAX、完整标签与横向滚动检查通过 |
| 空白与补丁格式 | `git diff --check` 通过 |

语法检查没有执行文章中的基础设施命令，也不证明服务部署成功或性能结论成立。本轮没有新建性能实测结果，没有提交、推送或部署。

本轮记录：

- [审阅基线](tools/style-audit/baseline.json)：修订前的当前工作树，不是 Git HEAD。
- [完整覆盖与计数](tools/style-audit/coverage.json)：每篇的状态、替换次数与前后字数。
- [一次性应用记录](tools/style-audit/applied.json)：最终文章哈希与复核清单哈希。
- [全量保护校验](tools/style-audit/verified-after.json)：包含未修订文章。
- [本轮验证汇总](tools/style-audit/validation-summary.json)：严格检查、测试、构建与浏览器回归。
- [审阅工具说明](tools/style-audit/README.md)：精确替换、备份与限制。

[POST-QUALITY-REPORT.md](POST-QUALITY-REPORT.md) 是上一轮深化与图表治理的历史快照，本轮没有用新字数覆盖其原始统计。新增的表达审阅与实验说明去重复规则已写入 [WRITING-PLAN.md](WRITING-PLAN.md)。

## 逐篇覆盖记录

下表由本轮覆盖清单生成。“保留”表示已审读且未做修订，不表示遗漏；“复核”包含概念、范围和实验说明调整。

| 文章 | 状态 | 文风 | 复核 | 纯中文字（前 → 后） |
| --- | --- | ---: | ---: | ---: |
| [A2A 与多 Agent 协作协议初探](source/_posts/a2a-multi-agent-protocol.md) | 修订 | 2 | 0 | 1928 → 1915 |
| [Agent 架构：ReAct、Plan-and-Execute 与 Multi-Agent](source/_posts/agent-architecture-react-plan-multi.md) | 修订 | 4 | 0 | 1762 → 1687 |
| [Agent 记忆系统：短期、长期与向量记忆](source/_posts/agent-memory-short-long-vector.md) | 修订 | 4 | 1 | 2035 → 2070 |
| [Agent 可观测性：轨迹、工具调用与失败分析](source/_posts/agent-observability-trajectory-tool-calls.md) | 修订 | 4 | 0 | 1704 → 1734 |
| [Agentic Engineering：从 Demo 到可交付系统](source/_posts/agentic-engineering-demo-to-production.md) | 修订 | 3 | 0 | 1686 → 1661 |
| [AI 后端的稳定性：超时、重试、降级与幂等](source/_posts/ai-backend-stability-timeout-retry-fallback.md) | 修订 | 3 | 1 | 1720 → 1792 |
| [AI 编程助手工作流：从补全到 Agent](source/_posts/ai-coding-assistant-workflow.md) | 修订 | 5 | 0 | 1922 → 1834 |
| [大模型辅助编程：Copilot 与 ChatGPT 的使用边界](source/_posts/ai-coding-assistants-boundaries.md) | 修订 | 5 | 1 | 2045 → 1845 |
| [AI Gateway：统一管理多家 LLM API](source/_posts/ai-gateway-multi-llm-api.md) | 修订 | 2 | 0 | 1920 → 1887 |
| [Kubernetes 上的 AI 平台：KServe 与 Ray](source/_posts/ai-platform-kserve-ray.md) | 修订 | 3 | 1 | 1842 → 1838 |
| [API 网关设计：鉴权、限流与协议转换](source/_posts/api-gateway-auth-rate-limit.md) | 修订 | 2 | 0 | 1905 → 1876 |
| [接口幂等设计：Token、唯一索引与状态机](source/_posts/api-idempotency-design.md) | 修订 | 2 | 3 | 1900 → 1958 |
| [缓存一致性：Cache-Aside、延迟双删与订阅 Binlog](source/_posts/cache-consistency-patterns.md) | 修订 | 3 | 0 | 1937 → 1893 |
| [Canal 监听 MySQL Binlog 的实践](source/_posts/canal-mysql-binlog.md) | 修订 | 2 | 0 | 1846 → 1853 |
| [大数据集群管理：CDH 架构与组件概览](source/_posts/cdh-architecture-components.md) | 修订 | 2 | 1 | 1842 → 1801 |
| [混沌工程与故障演练：从脚本到平台](source/_posts/chaos-engineering-fault-drills.md) | 修订 | 4 | 0 | 1670 → 1653 |
| [服务网格的新选择：Cilium Service Mesh](source/_posts/cilium-service-mesh.md) | 修订 | 1 | 0 | 1951 → 1944 |
| [ClickHouse 2025 新特性与性能实践](source/_posts/clickhouse-2025-features-performance.md) | 修订 | 2 | 0 | 1631 → 1602 |
| [ClickHouse 集群：分片、副本与分布式表](source/_posts/clickhouse-cluster-shard-replica.md) | 修订 | 3 | 1 | 1732 → 1735 |
| [ClickHouse 物化视图与实时聚合](source/_posts/clickhouse-materialized-view-realtime-agg.md) | 修订 | 2 | 2 | 1806 → 1835 |
| [ClickHouse 入门：列式存储与 MergeTree](source/_posts/clickhouse-mergetree-basics.md) | 修订 | 2 | 0 | 1704 → 1689 |
| [ClickHouse 查询优化：索引、分区与物化视图](source/_posts/clickhouse-query-optimization.md) | 修订 | 1 | 0 | 1962 → 1967 |
| [ClickHouse 存算分离与云原生部署](source/_posts/clickhouse-storage-compute-separation.md) | 修订 | 2 | 1 | 1969 → 1935 |
| [云原生数据栈：Kubernetes Operator 管理 ClickHouse](source/_posts/cloud-native-data-stack-clickhouse-operator.md) | 修订 | 1 | 0 | 1944 → 1946 |
| [代码评审与工程规范：风险分级与自动化落地](source/_posts/code-review-engineering-standards.md) | 修订 | 3 | 0 | 1939 → 1936 |
| [上下文工程：Memory、压缩与检索策略](source/_posts/context-engineering-memory-compression.md) | 修订 | 3 | 1 | 2253 → 2276 |
| [数据架构 2026：Lakehouse、Data Mesh 与 AI 就绪数据](source/_posts/data-architecture-2026-lakehouse-mesh.md) | 修订 | 3 | 0 | 1631 → 1649 |
| [数据治理入门：元数据、血缘与质量](source/_posts/data-governance-metadata-lineage.md) | 修订 | 3 | 0 | 1772 → 1731 |
| [数据湖初探：Iceberg、Hudi 与 Delta Lake](source/_posts/data-lake-iceberg-hudi-delta.md) | 修订 | 4 | 0 | 2007 → 2003 |
| [数据质量与任务调度：Airflow / DolphinScheduler](source/_posts/data-quality-airflow-dolphinscheduler.md) | 修订 | 2 | 0 | 1601 → 1625 |
| [数据仓库分层：ODS、DWD、DWS 与 ADS](source/_posts/data-warehouse-layering-ods-dwd.md) | 修订 | 2 | 0 | 1723 → 1726 |
| [DDD 入门：限界上下文与聚合](source/_posts/ddd-bounded-context-aggregate.md) | 修订 | 4 | 0 | 1928 → 1921 |
| [Delta Lake / Hudi / Iceberg：数据湖选型](source/_posts/delta-hudi-iceberg-selection.md) | 修订 | 5 | 0 | 1837 → 1785 |
| [分布式锁的几种实现：Redis、ZooKeeper 与数据库](source/_posts/distributed-lock-implementations.md) | 保留 | 0 | 0 | 1871 → 1871 |
| [分布式事务：2PC、TCC 与最终一致性](source/_posts/distributed-transactions-2pc-tcc.md) | 修订 | 3 | 0 | 1994 → 2007 |
| [Docker 入门：镜像、容器与 Dockerfile 实践](source/_posts/docker-images-containers-dockerfile.md) | 修订 | 1 | 0 | 2010 → 2012 |
| [DuckDB 与嵌入式分析：轻量 OLAP 的新选择](source/_posts/duckdb-embedded-olap.md) | 修订 | 1 | 0 | 1854 → 1854 |
| [eBPF 实践：用 bpftrace 排查网络问题](source/_posts/ebpf-bpftrace-network-troubleshooting.md) | 修订 | 2 | 0 | 1794 → 1759 |
| [eBPF + Cilium：云原生网络与安全](source/_posts/ebpf-cilium-cloud-native-network-security.md) | 修订 | 3 | 1 | 1720 → 1730 |
| [eBPF 入门：不用改代码观察内核](source/_posts/ebpf-intro-kernel-observability.md) | 修订 | 2 | 0 | 1656 → 1681 |
| [eBPF 可观测性：用 Pixie 做无侵入追踪](source/_posts/ebpf-observability-pixie.md) | 修订 | 4 | 2 | 2193 → 2190 |
| [Elasticsearch 入门：倒排索引与查询 DSL](source/_posts/elasticsearch-inverted-index-dsl.md) | 保留 | 0 | 0 | 1932 → 1932 |
| [Elasticsearch 向量检索初探](source/_posts/elasticsearch-vector-search-intro.md) | 修订 | 1 | 1 | 2024 → 2025 |
| [Embedding 模型选型：维度、成本与效果](source/_posts/embedding-model-selection.md) | 修订 | 4 | 0 | 1922 → 1836 |
| [Feature Store 与实时特征：AI 应用的数据基础设施](source/_posts/feature-store-realtime-features.md) | 修订 | 4 | 0 | 1980 → 1946 |
| [成本优化：FinOps 在 AI 时代的落地](source/_posts/finops-ai-era-cost-optimization.md) | 修订 | 4 | 0 | 1844 → 1786 |
| [Flink CDC 入门：MySQL 到数仓的实时同步](source/_posts/flink-cdc-mysql-warehouse.md) | 修订 | 2 | 1 | 1749 → 1775 |
| [Flink 状态与 Checkpoint：Exactly-Once 的实现](source/_posts/flink-state-checkpoint-exactly-once.md) | 保留 | 0 | 0 | 1946 → 1946 |
| [Flink 还是 Spark Streaming：实时计算选型](source/_posts/flink-vs-spark-streaming.md) | 修订 | 1 | 0 | 1959 → 1969 |
| [灰度发布体系：流量染色与全链路灰度](source/_posts/full-link-gray-release.md) | 修订 | 3 | 0 | 2030 → 1998 |
| [Function Calling 与 Agent 入门](source/_posts/function-calling-agent-basics.md) | 修订 | 4 | 0 | 1628 → 1670 |
| [Git 分支与合并：团队协作里的常用命令](source/_posts/git-branch-merge-notes.md) | 修订 | 4 | 0 | 2576 → 2527 |
| [Go 1.22 与 1.23：路由增强、迭代器与性能](source/_posts/go-1-22-1-23-features.md) | 修订 | 4 | 0 | 2168 → 2114 |
| [Go 并发：Channel、Select 与 Context](source/_posts/go-concurrency-channel-select-context.md) | 修订 | 4 | 0 | 1755 → 1740 |
| [Go 语言入门：从 Java 视角看 Goroutine](source/_posts/go-goroutine-from-java.md) | 修订 | 4 | 0 | 2211 → 2110 |
| [GPU 调度入门：Kubernetes 中的 GPU Operator](source/_posts/gpu-scheduling-kubernetes-operator.md) | 修订 | 1 | 0 | 2011 → 2001 |
| [GPU 利用率优化：MIG、共享与批处理](source/_posts/gpu-utilization-mig-sharing-batching.md) | 修订 | 1 | 0 | 1881 → 1881 |
| [GraalVM Native Image 初探](source/_posts/graalvm-native-image-intro.md) | 修订 | 4 | 5 | 1908 → 1818 |
| [RAG 的下一站：GraphRAG 与知识图谱](source/_posts/graphrag-knowledge-graph.md) | 修订 | 4 | 3 | 2627 → 2602 |
| [大数据入门：HDFS 与 MapReduce](source/_posts/hadoop-hdfs-mapreduce-basics.md) | 修订 | 4 | 0 | 1846 → 1812 |
| [HBase 入门：RowKey 设计与 Region 分裂](source/_posts/hbase-rowkey-region-split.md) | 修订 | 2 | 1 | 1621 → 1659 |
| [高并发系统设计：限流、削峰与异步化](source/_posts/high-concurrency-rate-limit-async.md) | 修订 | 4 | 1 | 2301 → 2255 |
| [数据库连接池：HikariCP 与 Druid 对比](source/_posts/hikaricp-vs-druid.md) | 修订 | 3 | 0 | 1637 → 1615 |
| [Hive 数据仓库入门：分区、分桶与 ORC](source/_posts/hive-partition-bucket-orc.md) | 修订 | 3 | 0 | 1943 → 1945 |
| [HTTP 与 RESTful API 设计笔记](source/_posts/http-restful-api-design.md) | 修订 | 3 | 0 | 1722 → 1647 |
| [数据湖仓一体：Iceberg 生产实践](source/_posts/iceberg-production-lakehouse.md) | 修订 | 4 | 0 | 1890 → 1838 |
| [推理成本治理：批处理、缓存与模型分级](source/_posts/inference-cost-governance.md) | 修订 | 4 | 0 | 2172 → 2064 |
| [服务网格 Istio 初探：Sidecar 与流量治理](source/_posts/istio-sidecar-traffic-management.md) | 修订 | 3 | 0 | 1797 → 1733 |
| [Service Mesh 落地：Istio 流量切分与熔断](source/_posts/istio-traffic-split-circuit-breaker.md) | 修订 | 4 | 0 | 1879 → 1817 |
| [Java 17/21 新特性：Record、Sealed Class 与虚拟线程](source/_posts/java-17-21-record-sealed-virtual-threads.md) | 修订 | 2 | 0 | 1722 → 1727 |
| [Java 集合框架入门：ArrayList 与 LinkedList 该怎么选](source/_posts/java-collections-arraylist-linkedlist.md) | 保留 | 0 | 0 | 1946 → 1946 |
| [线程池核心参数与拒绝策略](source/_posts/java-threadpool-parameters.md) | 保留 | 0 | 0 | 1951 → 1951 |
| [Java 虚拟线程实战：Tomcat 与 Spring Boot 适配](source/_posts/java-virtual-threads-spring-boot.md) | 修订 | 3 | 0 | 1679 → 1629 |
| [JVM 字节码入门：javap 与类加载过程](source/_posts/jvm-bytecode-classloading.md) | 修订 | 3 | 0 | 2057 → 2061 |
| [JVM 调优实战：一次 Full GC 排查记录](source/_posts/jvm-full-gc-troubleshooting.md) | 修订 | 4 | 0 | 2166 → 2104 |
| [JVM GC 调优实战：G1 参数与日志分析](source/_posts/jvm-g1-tuning-gc-logs.md) | 修订 | 1 | 0 | 1925 → 1922 |
| [JVM 垃圾回收器：G1 与 ZGC 的差异](source/_posts/jvm-gc-g1-vs-zgc.md) | 修订 | 4 | 0 | 1734 → 1699 |
| [JVM 内存区域与垃圾回收入门](source/_posts/jvm-memory-gc-basics.md) | 修订 | 2 | 1 | 1772 → 1818 |
| [Kafka 集群运维：分区重分配与副本同步](source/_posts/kafka-cluster-partition-reassignment.md) | 修订 | 1 | 0 | 1950 → 1921 |
| [Kafka KRaft 模式迁移实践](source/_posts/kafka-kraft-mode-migration.md) | 修订 | 4 | 0 | 1840 → 1781 |
| [Kafka 入门：分区、副本与消费组](source/_posts/kafka-partition-replica-consumer-group.md) | 修订 | 3 | 0 | 1675 → 1675 |
| [Kafka 消息可靠性：不丢、不重、有序](source/_posts/kafka-reliability-delivery-semantics.md) | 修订 | 4 | 0 | 2107 → 2058 |
| [Kafka vs Pulsar：架构与适用场景](source/_posts/kafka-vs-pulsar-architecture.md) | 修订 | 1 | 0 | 1986 → 1959 |
| [KubeRay 与分布式推理：弹性扩缩容](source/_posts/kuberay-distributed-inference-autoscaling.md) | 修订 | 4 | 0 | 2206 → 2097 |
| [Kubernetes 成本优化：Requests、VPA 与 FinOps](source/_posts/kubernetes-cost-optimization-finops.md) | 修订 | 4 | 0 | 1650 → 1627 |
| [Kubernetes Gateway API 入门](source/_posts/kubernetes-gateway-api-intro.md) | 保留 | 0 | 0 | 1923 → 1923 |
| [Kubernetes 原地扩缩容：In-Place Pod Resize 落地](source/_posts/kubernetes-inplace-pod-resize.md) | 修订 | 4 | 2 | 2017 → 2006 |
| [Kubernetes 网络：CNI、Service 与 Ingress](source/_posts/kubernetes-network-cni-service-ingress.md) | 保留 | 0 | 0 | 1952 → 1952 |
| [Kubernetes Operator 入门：用 Go 写一个控制器](source/_posts/kubernetes-operator-go-controller.md) | 保留 | 0 | 0 | 2003 → 2003 |
| [Kubernetes 入门：Pod、Deployment 与 Service](source/_posts/kubernetes-pod-deployment-service.md) | 保留 | 0 | 0 | 1954 → 1954 |
| [Kubernetes 生产实践：探针、资源限制与 HPA](source/_posts/kubernetes-probes-limits-hpa.md) | 修订 | 4 | 0 | 2221 → 2193 |
| [Kubernetes 存储：PV、PVC 与 StatefulSet](source/_posts/kubernetes-storage-pv-pvc-statefulset.md) | 修订 | 4 | 0 | 2016 → 1958 |
| [Kudu + Impala 实时分析入门](source/_posts/kudu-impala-realtime-analytics.md) | 修订 | 3 | 0 | 1665 → 1643 |
| [Kylin 与预计算：OLAP 引擎的另一种思路](source/_posts/kylin-precomputation-olap.md) | 修订 | 3 | 0 | 2237 → 2217 |
| [LangChain 初探：Chain、Tool 与 Memory](source/_posts/langchain-chain-tool-memory.md) | 修订 | 4 | 1 | 1680 → 1654 |
| [Linux 排查 Java 进程：top、jstack 与 jmap](source/_posts/linux-java-troubleshooting.md) | 保留 | 0 | 0 | 1872 → 1872 |
| [LLM 应用架构：网关、编排、缓存与评测](source/_posts/llm-app-architecture-gateway-orchestration.md) | 修订 | 4 | 0 | 2153 → 2054 |
| [大模型应用入门：从 Prompt 到 API](source/_posts/llm-app-prompt-api-basics.md) | 修订 | 4 | 0 | 1747 → 1742 |
| [LLM 评测体系：黄金集、LLM-as-a-Judge 与回归](source/_posts/llm-evaluation-golden-set-judge.md) | 保留 | 0 | 0 | 1961 → 1961 |
| [LLM 可观测性：Token、延迟与成本追踪](source/_posts/llm-observability-token-latency-cost.md) | 修订 | 4 | 0 | 1811 → 1757 |
| [本地推理与私有化部署：模型量化与显存估算](source/_posts/local-inference-quantization-vram.md) | 修订 | 1 | 0 | 1861 → 1849 |
| [本地大模型部署：Ollama 与 llama.cpp](source/_posts/local-llm-ollama-llamacpp.md) | 修订 | 4 | 2 | 1962 → 1899 |
| [MCP 协议入门：让模型调用外部工具](source/_posts/mcp-protocol-intro.md) | 修订 | 4 | 0 | 1718 → 1691 |
| [MCP 生态安全：工具权限、沙箱与审计](source/_posts/mcp-security-permissions-sandbox.md) | 修订 | 4 | 0 | 2046 → 1971 |
| [MCP Server 开发：用 Spring AI 与 Go 实现](source/_posts/mcp-server-spring-ai-go.md) | 修订 | 2 | 0 | 1985 → 1973 |
| [对象存储与文件服务设计：MinIO 实践](source/_posts/minio-object-storage.md) | 修订 | 4 | 0 | 1729 → 1665 |
| [消息队列选型：Kafka、Pulsar 与 RocketMQ 5.x](source/_posts/mq-selection-kafka-pulsar-rocketmq.md) | 修订 | 5 | 0 | 1739 → 1695 |
| [多活架构的数据冲突：CRDT、LWW 与业务合并](source/_posts/multi-active-data-conflict-crdt.md) | 修订 | 3 | 1 | 2325 → 2346 |
| [多级缓存架构：本地缓存、Redis 与 CDN](source/_posts/multi-level-cache-architecture.md) | 修订 | 4 | 0 | 2241 → 2221 |
| [多模型路由与 Fallback：LLM Gateway 设计](source/_posts/multi-model-routing-fallback-llm-gateway.md) | 修订 | 5 | 0 | 1779 → 1779 |
| [多租户 AI 平台：配额、隔离与审计](source/_posts/multi-tenant-ai-platform-quota-isolation.md) | 修订 | 4 | 0 | 1709 → 1687 |
| [MySQL 8.0 执行计划深入：EXPLAIN ANALYZE](source/_posts/mysql-explain-analyze.md) | 保留 | 0 | 0 | 2057 → 2057 |
| [MySQL 慢查询优化：读懂 EXPLAIN 执行计划](source/_posts/mysql-explain-slow-query.md) | 修订 | 4 | 0 | 1698 → 1658 |
| [MySQL 高可用：MHA、MGR 与 Orchestrator](source/_posts/mysql-high-availability-mha-mgr.md) | 修订 | 4 | 0 | 1772 → 1715 |
| [MySQL 索引入门：为什么查询突然变慢了](source/_posts/mysql-index-basics.md) | 修订 | 1 | 0 | 1949 → 1945 |
| [MySQL 锁机制：行锁、间隙锁与死锁排查](source/_posts/mysql-locks-gap-lock-deadlock.md) | 修订 | 3 | 0 | 1617 → 1644 |
| [MySQL 主从复制原理与实践](source/_posts/mysql-replication-principles.md) | 修订 | 5 | 0 | 2109 → 2091 |
| [MySQL 分库分表实践：全局 ID、跨分片查询与扩容](source/_posts/mysql-sharding-global-id-scale.md) | 修订 | 5 | 0 | 2431 → 2407 |
| [MySQL 事务与隔离级别：脏读、幻读到底怎么发生](source/_posts/mysql-transaction-isolation.md) | 修订 | 4 | 1 | 1645 → 1649 |
| [MySQL 8.0 新特性：CTE、窗口函数与降序索引](source/_posts/mysql8-cte-window-function.md) | 保留 | 0 | 0 | 1900 → 1900 |
| [Netty 入门：从 BIO 到 Reactor 线程模型](source/_posts/netty-bio-reactor-thread-model.md) | 修订 | 4 | 1 | 1857 → 1863 |
| [可观测性 2026：OpenTelemetry 与 AI 异常检测](source/_posts/observability-2026-otel-ai-anomaly.md) | 修订 | 1 | 0 | 2015 → 2009 |
| [可观测性三件套：Logs、Metrics 与 Traces](source/_posts/observability-logs-metrics-traces.md) | 保留 | 0 | 0 | 1936 → 1936 |
| [OceanBase 初体验：分布式数据库的兼容性](source/_posts/oceanbase-distributed-database-intro.md) | 修订 | 4 | 0 | 1804 → 1746 |
| [OceanBase 迁移实践：兼容性与 SQL 改造](source/_posts/oceanbase-migration-compatibility.md) | 修订 | 4 | 0 | 1981 → 1895 |
| [OpenAI API 工程化：重试、限流与成本控制](source/_posts/openai-api-retry-rate-limit-cost.md) | 修订 | 5 | 0 | 1805 → 1718 |
| [灰度发布与蓝绿发布：OpenResty + etcd 实践](source/_posts/openresty-etcd-blue-green-gray.md) | 保留 | 0 | 0 | 2093 → 2093 |
| [Nginx/OpenResty：用 Lua 做灰度路由](source/_posts/openresty-lua-gray-release.md) | 修订 | 1 | 0 | 2024 → 2025 |
| [可观测性进阶：OpenTelemetry 统一采集](source/_posts/opentelemetry-unified-telemetry.md) | 保留 | 0 | 0 | 1915 → 1915 |
| [Paimon 入门：流式湖仓存储](source/_posts/paimon-streaming-lakehouse.md) | 修订 | 7 | 0 | 2238 → 2176 |
| [平台工程与 AI 开发门户：IDP 的新形态](source/_posts/platform-engineering-ai-developer-portal.md) | 修订 | 6 | 0 | 1652 → 1637 |
| [平台工程 2.0：Backstage 与黄金路径](source/_posts/platform-engineering-backstage-golden-path.md) | 修订 | 1 | 0 | 2030 → 2012 |
| [平台工程与内部开发者平台（IDP）](source/_posts/platform-engineering-idp.md) | 修订 | 2 | 0 | 1874 → 1890 |
| [PostgreSQL 初探：MVCC 与 MySQL 的差异](source/_posts/postgresql-mvcc-vs-mysql.md) | 修订 | 6 | 0 | 1966 → 1974 |
| [PostgreSQL 与 pgvector 生产实践](source/_posts/postgresql-pgvector-production.md) | 保留 | 0 | 0 | 1826 → 1826 |
| [Prometheus + Grafana 监控体系入门](source/_posts/prometheus-grafana-monitoring.md) | 修订 | 5 | 0 | 1601 → 1674 |
| [Prompt Caching 工程实践：命中率、失效与成本](source/_posts/prompt-caching-engineering-practice.md) | 保留 | 0 | 0 | 2030 → 2030 |
| [Prompt 工程：少样本、结构化输出与工具调用](source/_posts/prompt-engineering-few-shot-structured-output.md) | 修订 | 6 | 0 | 2067 → 1960 |
| [Pulsar 初体验：计算存储分离与订阅模式](source/_posts/pulsar-compute-storage-separation.md) | 修订 | 5 | 0 | 1779 → 1725 |
| [Pulsar 多活架构：跨机房复制与故障切换](source/_posts/pulsar-multi-active-replication.md) | 修订 | 1 | 0 | 1866 → 1812 |
| [RabbitMQ 入门：交换机、队列与消息可靠性](source/_posts/rabbitmq-exchange-reliability.md) | 修订 | 1 | 0 | 1960 → 1961 |
| [RAG 入门：检索增强生成的基本架构](source/_posts/rag-basics-retrieval-augmented-generation.md) | 修订 | 7 | 0 | 2125 → 2062 |
| [RAG 进阶：分块策略、混合检索与重排](source/_posts/rag-chunking-hybrid-retrieval-rerank.md) | 修订 | 6 | 0 | 1748 → 1707 |
| [RAG 评测：命中率、忠实度与端到端评估](source/_posts/rag-evaluation-metrics.md) | 修订 | 7 | 0 | 2046 → 1832 |
| [Rancher 多集群管理实践](source/_posts/rancher-multi-cluster-management.md) | 保留 | 0 | 0 | 2016 → 2016 |
| [大数据权限与多租户：Ranger + Kerberos 入门](source/_posts/ranger-kerberos-multi-tenant.md) | 修订 | 4 | 0 | 1838 → 1780 |
| [实时数仓 2025：Flink CDC + Paimon + StarRocks](source/_posts/realtime-warehouse-2025-flink-paimon-starrocks.md) | 修订 | 5 | 0 | 2005 → 2010 |
| [实时数仓进阶：Flink + Paimon 流式湖仓](source/_posts/realtime-warehouse-flink-paimon.md) | 修订 | 5 | 0 | 1941 → 1938 |
| [实时数仓入门：Kafka + Flink + ClickHouse](source/_posts/realtime-warehouse-kafka-flink-clickhouse.md) | 修订 | 4 | 0 | 1601 → 1636 |
| [推理模型初探：Reasoning Model 的调用与成本](source/_posts/reasoning-model-calling-cost.md) | 修订 | 6 | 0 | 1633 → 1643 |
| [Redis 大 Key 与热 Key 治理](source/_posts/redis-big-key-hot-key.md) | 修订 | 2 | 0 | 1934 → 1943 |
| [Redis Cluster 架构与槽位迁移](source/_posts/redis-cluster-slots-migration.md) | 修订 | 3 | 0 | 1605 → 1637 |
| [Redis 五大数据结构与典型缓存场景](source/_posts/redis-data-structures-cache.md) | 保留 | 0 | 0 | 1859 → 1859 |
| [Redis 持久化：RDB 与 AOF 的取舍](source/_posts/redis-persistence-rdb-aof.md) | 修订 | 1 | 0 | 1911 → 1903 |
| [Redis 7 新特性：Functions 与 Multi-Part AOF](source/_posts/redis7-functions-multi-part-aof.md) | 修订 | 4 | 0 | 1802 → 1772 |
| [缓存架构升级：Redis 7 与多级缓存](source/_posts/redis7-multi-level-cache.md) | 修订 | 4 | 0 | 1883 → 1851 |
| [高可用架构：熔断、降级、隔离与重试](source/_posts/resilience-circuit-breaker-bulkhead.md) | 修订 | 4 | 0 | 2092 → 2020 |
| [Rust 后端入门：Axum + Tokio](source/_posts/rust-backend-axum-tokio.md) | 修订 | 4 | 0 | 2251 → 2190 |
| [Rust 后端服务：高并发网关的设计取舍](source/_posts/rust-backend-high-concurrency-gateway.md) | 修订 | 6 | 0 | 2114 → 2037 |
| [Rust 入门：后端工程师值得了解的几件事](source/_posts/rust-for-backend-engineers.md) | 保留 | 0 | 0 | 2110 → 2110 |
| [Rust 在基础设施中的应用：从 CLI 到代理](source/_posts/rust-infrastructure-cli-proxy.md) | 修订 | 2 | 0 | 1938 → 1951 |
| [Rust 异步运行时：Tokio 任务与取消](source/_posts/rust-tokio-task-cancellation.md) | 修订 | 4 | 0 | 2025 → 1938 |
| [分布式事务实战：Saga 与 Outbox 模式](source/_posts/saga-outbox-distributed-transaction.md) | 修订 | 4 | 0 | 1936 → 1920 |
| [Sentinel 限流降级：规则与滑动窗口](source/_posts/sentinel-rate-limiting-degrade.md) | 修订 | 3 | 0 | 1756 → 1704 |
| [SGLang 与推理加速：前缀缓存与结构化输出](source/_posts/sglang-prefix-cache-structured-output.md) | 修订 | 4 | 1 | 1665 → 1649 |
| [分库分表入门：什么时候需要 ShardingSphere](source/_posts/sharding-intro-shardingsphere.md) | 修订 | 3 | 0 | 1735 → 1705 |
| [链路追踪：SkyWalking 与 OpenTracing](source/_posts/skywalking-opentracing-distributed-tracing.md) | 修订 | 4 | 0 | 2115 → 2015 |
| [小模型与端侧推理：SLM 在业务中的位置](source/_posts/small-language-model-edge-inference.md) | 修订 | 3 | 0 | 1852 → 1849 |
| [分布式 ID：雪花算法与时钟回拨](source/_posts/snowflake-distributed-id-clock-drift.md) | 修订 | 2 | 0 | 1938 → 1954 |
| [软件供应链安全：SBOM、签名与镜像扫描](source/_posts/software-supply-chain-sbom-signing.md) | 修订 | 3 | 0 | 1900 → 1901 |
| [Spark 4.0 初探：ANSI 模式与 VARIANT 类型](source/_posts/spark-4-ansi-variant.md) | 修订 | 4 | 0 | 2664 → 2624 |
| [Spark 3.x AQE：自适应查询执行](source/_posts/spark-aqe-adaptive-query-execution.md) | 修订 | 1 | 0 | 1968 → 1966 |
| [Spark SQL 优化器：Catalyst 与列式存储](source/_posts/spark-catalyst-columnar-storage.md) | 修订 | 4 | 0 | 1901 → 1885 |
| [Spark 性能调优：GPU 与向量化执行初探](source/_posts/spark-gpu-vectorized-execution.md) | 修订 | 3 | 1 | 1730 → 1693 |
| [Spark on Kubernetes：提交作业与资源隔离](source/_posts/spark-on-kubernetes-submit.md) | 修订 | 1 | 0 | 1852 → 1857 |
| [Spark on YARN 作业提交与资源调度](source/_posts/spark-on-yarn-resource-scheduling.md) | 修订 | 3 | 1 | 1674 → 1674 |
| [Spark 性能调优：数据倾斜、Shuffle 与内存](source/_posts/spark-performance-skew-shuffle-memory.md) | 修订 | 3 | 0 | 1848 → 1830 |
| [Spark 核心概念：RDD、DAG 与 Stage](source/_posts/spark-rdd-dag-stage.md) | 修订 | 2 | 1 | 1684 → 1680 |
| [Spark SQL 与 DataFrame：从 SQL 到执行计划](source/_posts/spark-sql-dataframe-plan.md) | 保留 | 0 | 0 | 1966 → 1966 |
| [Spring AI 初探：Java 生态接入大模型](source/_posts/spring-ai-java-llm.md) | 修订 | 3 | 1 | 2216 → 2235 |
| [Spring AOP 与事务失效的常见原因](source/_posts/spring-aop-transaction-pitfalls.md) | 保留 | 0 | 0 | 2102 → 2102 |
| [Spring Boot 3 与 Jakarta EE 迁移笔记](source/_posts/spring-boot-3-jakarta-migration.md) | 修订 | 3 | 0 | 1998 → 1991 |
| [Spring Boot 自动配置：从 @EnableAutoConfiguration 说起](source/_posts/spring-boot-autoconfiguration.md) | 修订 | 2 | 0 | 2014 → 2010 |
| [Spring Boot 2.x 配置外置与 Profile 实践](source/_posts/spring-boot-external-config-profiles.md) | 保留 | 0 | 0 | 1841 → 1841 |
| [Spring 循环依赖：三级缓存与代理](source/_posts/spring-circular-dependency-three-level-cache.md) | 修订 | 3 | 0 | 1643 → 1603 |
| [Spring Cloud Alibaba 初探：Nacos 注册与配置中心](source/_posts/spring-cloud-alibaba-nacos.md) | 修订 | 3 | 0 | 1750 → 1688 |
| [Spring Cloud 微服务入门：Eureka、Ribbon 与 Feign](source/_posts/spring-cloud-eureka-ribbon-feign.md) | 修订 | 1 | 0 | 1877 → 1857 |
| [Spring + MyBatis 第一个 CRUD：XML 配置与事务基础](source/_posts/spring-mybatis-first-crud.md) | 修订 | 3 | 1 | 2056 → 2086 |
| [深入 Spring 事务：传播行为与回滚规则](source/_posts/spring-transaction-propagation-rollback.md) | 修订 | 3 | 0 | 1686 → 1663 |
| [StarRocks 入门：MPP 架构与物化视图](source/_posts/starrocks-mpp-materialized-view.md) | 修订 | 4 | 1 | 1913 → 1806 |
| [流批一体实践：Flink + Paimon + StarRocks](source/_posts/stream-batch-unified-flink-paimon-starrocks.md) | 修订 | 3 | 0 | 1963 → 1969 |
| [技术选型方法：如何评估一项新技术](source/_posts/technology-selection-framework.md) | 修订 | 9 | 6 | 2401 → 2401 |
| [Text-to-SQL 工程化：Schema Linking、执行校验与权限](source/_posts/text-to-sql-engineering.md) | 修订 | 4 | 0 | 1626 → 1636 |
| [大模型 Token 与 Embedding：文本如何变成向量](source/_posts/token-embedding-text-vector.md) | 修订 | 3 | 0 | 1627 → 1626 |
| [分布式链路追踪进阶：Trace 与 Metric 关联](source/_posts/trace-metric-correlation.md) | 修订 | 3 | 1 | 2020 → 1899 |
| [向量数据库入门：Milvus 与 pgvector](source/_posts/vector-database-milvus-pgvector.md) | 修订 | 3 | 0 | 1787 → 1739 |
| [向量数据库性能对比：Milvus、Qdrant 与 pgvector](source/_posts/vector-db-milvus-qdrant-pgvector.md) | 修订 | 3 | 0 | 2163 → 2176 |
| [向量索引的增量更新与删除一致性](source/_posts/vector-index-incremental-updates.md) | 保留 | 0 | 0 | 1630 → 1630 |
| [vLLM 推理服务入门：PagedAttention 与吞吐](source/_posts/vllm-pagedattention-throughput.md) | 修订 | 3 | 0 | 2584 → 2605 |
| [vLLM 生产化：多副本、KV Cache 与路由](source/_posts/vllm-production-kv-cache-routing.md) | 修订 | 4 | 0 | 1658 → 1621 |
| [Wasm 入门：后端与边缘计算的新载体](source/_posts/wasm-backend-edge-intro.md) | 修订 | 4 | 0 | 1622 → 1608 |
| [Wasm Component Model 入门](source/_posts/wasm-component-model-intro.md) | 修订 | 2 | 0 | 2131 → 2109 |
| [定时任务与分布式调度：XXL-JOB 实践](source/_posts/xxl-job-distributed-scheduling.md) | 修订 | 2 | 0 | 2060 → 1989 |
| [ZooKeeper 入门：分布式协调与选主](source/_posts/zookeeper-coordination-leader-election.md) | 保留 | 0 | 0 | 1926 → 1926 |
