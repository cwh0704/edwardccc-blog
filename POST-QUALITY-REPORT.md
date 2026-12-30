# 存量文章质量修订报告

检查日期：2026-12-29。范围：204 篇存量文章，重点深化原有 55 篇薄文、治理原有 140 篇长段文章，并启用完整 Mermaid 图表。本报告描述本地工作树，不代表已提交或已部署。

## 结果概览

| 项目 | 修订前 | 修订后 |
| --- | ---: | ---: |
| 纯中文不足 1,600 字 | 55 篇 | 0 篇 |
| 含超过 300 字段落 | 140 篇 | 0 篇 |
| 薄文纯中文字数 | 988–1,596 | 1,826–2,131 |
| 全站纯中文中位数 | 1,747 | 1,920 |
| 全站纯中文均值 | 1,782 | 1,912 |
| 有三级标题 | 22 篇 | 77 篇 |
| 标题、日期、分类、标签、摘要、封面改动 | — | 0 |

统计不含 Front Matter、代码围栏、表格、标题与参考文档。当前最长自然段 298 字；按句意分段，优先 100–220 字，保留少数 220–300 字完整句，避免把逗号前后机械切开。

共修改 200 篇文章文件，其中 55 篇为实质深化，其他修改主要是段落留白与图表迁移。没有新增、删除或重命名文章，没有增加 updated 字段，future: false 保持不变。

## 图表与图片

正文 mermaid 围栏现由本地锁定的 Mermaid 11.17.2 渲染，库文件从本站加载，不发送图表内容给在线渲染服务。完整 SVG 可横向滚动，源码可展开；首次打开、窄屏与 PJAX 切换均已验证。

迁移清单中的 17 处手绘 ASCII 架构、流程、时序或引用链已替换；薄文中的 Kubernetes 网络字符流程也已替换。终端表格、目录树、执行计划和编译器定位输出保留，它们属于实证，不作为架构图处理。

PlantUML 原始围栏没有接入直接渲染，需要按完整 SVG 图片方式使用。允许官方、开源项目和工程博客的完整原图，优先本地保存，核对许可、年代和来源，保留全部画布、图例、标注及署名；来源信息记录在 source/img/article-sources.json，来源页面列在文末。此次没有引入第三方截图或裁切图片。

浏览器验证发现 Icarus 的卡片入场 scale(0.8) 会让 Mermaid 测量出过小的标签框。已对含图表的卡片去除缩放，并隔离表单 label 与正文段落样式，防止标签文字截断。

- [完整 SVG 示例](tools/quality-evidence/screenshots/diagram-complete.svg)
- [完整图片预览](tools/quality-evidence/screenshots/diagram-complete.png)
- [浏览器验证记录](tools/quality-evidence/browser.json)
- [旧图迁移清单](tools/quality-evidence/diagram-migrations.json)

## 验证与证据

全站严格 linter：0 error、0 warning、0 跨篇重复。18 项工具测试通过，Python AST 80 段、shell 语法 110 段通过，1 段交互终端记录不当作可执行 shell 检查。站点全量构建通过。

28 篇文章中的 29 张 Mermaid 图，全部通过桌面与 390px 窄屏的 SVG、完整标签、源码回退检查；PJAX 从无图页面切换到有图页面与重复完成事件也通过。浏览器无 JavaScript 错误，无外部图表请求。

真实服务或语言测试、离线模型与未运行的预期步骤分开记录，不用模型证明真实集群或硬件性能。

| 证据组 | 已实际验证的代表内容 | 未验证的主要边界 |
| --- | --- | --- |
| [Java / 后端](tools/quality-evidence/java.json) | 集合视图、线程池、GC 对象分类、线程映射、Spring 事务、部分自动配置、ZooKeeper 单服务交接 | Maven 完整打包；部分配置、微服务、RabbitMQ 与锁实验 |
| [数据库 / 消息](tools/quality-evidence/data.json) | DuckDB、Redis、MySQL 8、PostgreSQL + pgvector 及本地模型 | MySQL 5.7 服务实验、ClickHouse、Elasticsearch、Kafka/Pulsar 集群 |
| [云原生](tools/quality-evidence/cloud.json) | Docker 权限/资源/TERM，早期 OpenResty 路由，两组离线模型，Go 语法 | Kubernetes/网格/Operator/Rancher，在线签名和真实 CI；最终路由脚本未完整运行 |
| [AI / 可观测性](tools/quality-evidence/ai.json) | 13 组 Python 夹具，Decimal 回本临界值，日期/路径/租户/预算边界 | Java/Go 编译、Collector/Backstage/PromQL 联调，GPU 和付费模型性能 |
| [流计算 / Rust / Wasm](tools/quality-evidence/stream.json) | Checkpoint 与配额模型、Rust 编译/错误分支、通道/尾批、Wasm guest 构建与组件校验 | 三次 Spark 容器尝试超时；Flink/Paimon/Kubernetes/StarRocks，Wasmtime host 调用 |

代码与规范中确认的年代、API、默认值和语义问题同步纠正，包括 MCP 的早期接口、controller-runtime/SPDX 过晚版本、MySQL TREE 行数口径、缓存费用假设和 Collector attributes 对 metrics 的支持。后者依固定 v0.87.0 文档修正规范：属性改变不自动重聚合，需处理时序身份冲突。

各组检查了改写文章的参考页面，受阻或失效路径已记录或替换；另补三条年代匹配的工程参考，均实际获取内容并验证 HTTP 200。没有把下载成功计为框架运行成功，也没有声称完整历史传递依赖锁已复现。

## 55 篇深化清单

代码、表格和图注不用于凑纯中文字数。逐篇实验细节在对应证据组，完整步骤在文章中。

| 文章 | 纯中文：前 → 后 | 最长段 | 证据 |
| --- | ---: | ---: | --- |
| [A2A 与多 Agent 协作协议初探](source/_posts/a2a-multi-agent-protocol.md) | 1,375 → 1,928 | 122 | [ai](tools/quality-evidence/ai.json) |
| [服务网格的新选择：Cilium Service Mesh](source/_posts/cilium-service-mesh.md) | 1,466 → 1,951 | 148 | [cloud](tools/quality-evidence/cloud.json) |
| [ClickHouse 查询优化：索引、分区与物化视图](source/_posts/clickhouse-query-optimization.md) | 1,585 → 1,962 | 129 | [data](tools/quality-evidence/data.json) |
| [云原生数据栈：Kubernetes Operator 管理 ClickHouse](source/_posts/cloud-native-data-stack-clickhouse-operator.md) | 1,407 → 1,944 | 167 | [cloud](tools/quality-evidence/cloud.json) |
| [分布式锁的几种实现：Redis、ZooKeeper 与数据库](source/_posts/distributed-lock-implementations.md) | 1,435 → 1,871 | 118 | [java](tools/quality-evidence/java.json) |
| [Docker 入门：镜像、容器与 Dockerfile 实践](source/_posts/docker-images-containers-dockerfile.md) | 1,318 → 2,010 | 145 | [cloud](tools/quality-evidence/cloud.json) |
| [DuckDB 与嵌入式分析：轻量 OLAP 的新选择](source/_posts/duckdb-embedded-olap.md) | 1,459 → 1,854 | 126 | [data](tools/quality-evidence/data.json) |
| [Elasticsearch 入门：倒排索引与查询 DSL](source/_posts/elasticsearch-inverted-index-dsl.md) | 1,518 → 1,932 | 115 | [data](tools/quality-evidence/data.json) |
| [Flink 状态与 Checkpoint：Exactly-Once 的实现](source/_posts/flink-state-checkpoint-exactly-once.md) | 1,540 → 1,946 | 157 | [stream](tools/quality-evidence/stream.json) |
| [Flink 还是 Spark Streaming：实时计算选型](source/_posts/flink-vs-spark-streaming.md) | 1,461 → 1,959 | 135 | [stream](tools/quality-evidence/stream.json) |
| [GPU 调度入门：Kubernetes 中的 GPU Operator](source/_posts/gpu-scheduling-kubernetes-operator.md) | 1,457 → 2,011 | 173 | [ai](tools/quality-evidence/ai.json) |
| [GPU 利用率优化：MIG、共享与批处理](source/_posts/gpu-utilization-mig-sharing-batching.md) | 1,543 → 1,881 | 157 | [ai](tools/quality-evidence/ai.json) |
| [Java 集合框架入门：ArrayList 与 LinkedList 该怎么选](source/_posts/java-collections-arraylist-linkedlist.md) | 988 → 1,946 | 144 | [java](tools/quality-evidence/java.json) |
| [线程池核心参数与拒绝策略](source/_posts/java-threadpool-parameters.md) | 1,537 → 1,951 | 146 | [java](tools/quality-evidence/java.json) |
| [JVM GC 调优实战：G1 参数与日志分析](source/_posts/jvm-g1-tuning-gc-logs.md) | 1,576 → 1,925 | 132 | [java](tools/quality-evidence/java.json) |
| [Kafka 集群运维：分区重分配与副本同步](source/_posts/kafka-cluster-partition-reassignment.md) | 1,471 → 1,950 | 121 | [data](tools/quality-evidence/data.json) |
| [Kafka vs Pulsar：架构与适用场景](source/_posts/kafka-vs-pulsar-architecture.md) | 1,552 → 1,986 | 132 | [data](tools/quality-evidence/data.json) |
| [Kubernetes Gateway API 入门](source/_posts/kubernetes-gateway-api-intro.md) | 1,535 → 1,923 | 167 | [cloud](tools/quality-evidence/cloud.json) |
| [Kubernetes 网络：CNI、Service 与 Ingress](source/_posts/kubernetes-network-cni-service-ingress.md) | 1,568 → 1,952 | 150 | [cloud](tools/quality-evidence/cloud.json) |
| [Kubernetes Operator 入门：用 Go 写一个控制器](source/_posts/kubernetes-operator-go-controller.md) | 1,465 → 2,003 | 169 | [cloud](tools/quality-evidence/cloud.json) |
| [Kubernetes 入门：Pod、Deployment 与 Service](source/_posts/kubernetes-pod-deployment-service.md) | 1,502 → 1,954 | 133 | [cloud](tools/quality-evidence/cloud.json) |
| [Linux 排查 Java 进程：top、jstack 与 jmap](source/_posts/linux-java-troubleshooting.md) | 1,279 → 1,872 | 127 | [java](tools/quality-evidence/java.json) |
| [LLM 评测体系：黄金集、LLM-as-a-Judge 与回归](source/_posts/llm-evaluation-golden-set-judge.md) | 1,481 → 1,961 | 117 | [ai](tools/quality-evidence/ai.json) |
| [本地推理与私有化部署：模型量化与显存估算](source/_posts/local-inference-quantization-vram.md) | 1,489 → 1,861 | 121 | [ai](tools/quality-evidence/ai.json) |
| [MCP Server 开发：用 Spring AI 与 Go 实现](source/_posts/mcp-server-spring-ai-go.md) | 1,355 → 1,985 | 172 | [ai](tools/quality-evidence/ai.json) |
| [MySQL 8.0 执行计划深入：EXPLAIN ANALYZE](source/_posts/mysql-explain-analyze.md) | 1,515 → 2,057 | 117 | [data](tools/quality-evidence/data.json) |
| [MySQL 索引入门：为什么查询突然变慢了](source/_posts/mysql-index-basics.md) | 1,579 → 1,949 | 123 | [data](tools/quality-evidence/data.json) |
| [MySQL 8.0 新特性：CTE、窗口函数与降序索引](source/_posts/mysql8-cte-window-function.md) | 1,546 → 1,900 | 118 | [data](tools/quality-evidence/data.json) |
| [可观测性 2026：OpenTelemetry 与 AI 异常检测](source/_posts/observability-2026-otel-ai-anomaly.md) | 1,477 → 2,015 | 131 | [ai](tools/quality-evidence/ai.json) |
| [可观测性三件套：Logs、Metrics 与 Traces](source/_posts/observability-logs-metrics-traces.md) | 1,554 → 1,936 | 130 | [ai](tools/quality-evidence/ai.json) |
| [灰度发布与蓝绿发布：OpenResty + etcd 实践](source/_posts/openresty-etcd-blue-green-gray.md) | 1,553 → 2,093 | 127 | [cloud](tools/quality-evidence/cloud.json) |
| [Nginx/OpenResty：用 Lua 做灰度路由](source/_posts/openresty-lua-gray-release.md) | 1,529 → 2,024 | 134 | [cloud](tools/quality-evidence/cloud.json) |
| [可观测性进阶：OpenTelemetry 统一采集](source/_posts/opentelemetry-unified-telemetry.md) | 1,428 → 1,915 | 123 | [ai](tools/quality-evidence/ai.json) |
| [平台工程 2.0：Backstage 与黄金路径](source/_posts/platform-engineering-backstage-golden-path.md) | 1,484 → 2,030 | 150 | [ai](tools/quality-evidence/ai.json) |
| [平台工程与内部开发者平台（IDP）](source/_posts/platform-engineering-idp.md) | 1,584 → 1,874 | 129 | [ai](tools/quality-evidence/ai.json) |
| [PostgreSQL 与 pgvector 生产实践](source/_posts/postgresql-pgvector-production.md) | 1,445 → 1,826 | 122 | [data](tools/quality-evidence/data.json) |
| [Prompt Caching 工程实践：命中率、失效与成本](source/_posts/prompt-caching-engineering-practice.md) | 1,583 → 2,030 | 124 | [ai](tools/quality-evidence/ai.json) |
| [RabbitMQ 入门：交换机、队列与消息可靠性](source/_posts/rabbitmq-exchange-reliability.md) | 1,294 → 1,960 | 122 | [java](tools/quality-evidence/java.json) |
| [Rancher 多集群管理实践](source/_posts/rancher-multi-cluster-management.md) | 1,437 → 2,016 | 147 | [cloud](tools/quality-evidence/cloud.json) |
| [Redis 大 Key 与热 Key 治理](source/_posts/redis-big-key-hot-key.md) | 1,348 → 1,934 | 122 | [data](tools/quality-evidence/data.json) |
| [Redis 五大数据结构与典型缓存场景](source/_posts/redis-data-structures-cache.md) | 1,399 → 1,859 | 117 | [data](tools/quality-evidence/data.json) |
| [Redis 持久化：RDB 与 AOF 的取舍](source/_posts/redis-persistence-rdb-aof.md) | 1,596 → 1,911 | 124 | [data](tools/quality-evidence/data.json) |
| [Rust 入门：后端工程师值得了解的几件事](source/_posts/rust-for-backend-engineers.md) | 1,553 → 2,110 | 141 | [stream](tools/quality-evidence/stream.json) |
| [Rust 在基础设施中的应用：从 CLI 到代理](source/_posts/rust-infrastructure-cli-proxy.md) | 1,512 → 1,938 | 132 | [stream](tools/quality-evidence/stream.json) |
| [软件供应链安全：SBOM、签名与镜像扫描](source/_posts/software-supply-chain-sbom-signing.md) | 1,446 → 1,900 | 162 | [cloud](tools/quality-evidence/cloud.json) |
| [Spark 3.x AQE：自适应查询执行](source/_posts/spark-aqe-adaptive-query-execution.md) | 1,565 → 1,968 | 162 | [stream](tools/quality-evidence/stream.json) |
| [Spark on Kubernetes：提交作业与资源隔离](source/_posts/spark-on-kubernetes-submit.md) | 1,544 → 1,852 | 149 | [stream](tools/quality-evidence/stream.json) |
| [Spark SQL 与 DataFrame：从 SQL 到执行计划](source/_posts/spark-sql-dataframe-plan.md) | 1,557 → 1,966 | 145 | [stream](tools/quality-evidence/stream.json) |
| [Spring AOP 与事务失效的常见原因](source/_posts/spring-aop-transaction-pitfalls.md) | 1,317 → 2,102 | 141 | [java](tools/quality-evidence/java.json) |
| [Spring Boot 自动配置：从 @EnableAutoConfiguration 说起](source/_posts/spring-boot-autoconfiguration.md) | 1,189 → 2,014 | 160 | [java](tools/quality-evidence/java.json) |
| [Spring Boot 2.x 配置外置与 Profile 实践](source/_posts/spring-boot-external-config-profiles.md) | 1,486 → 1,841 | 149 | [java](tools/quality-evidence/java.json) |
| [Spring Cloud 微服务入门：Eureka、Ribbon 与 Feign](source/_posts/spring-cloud-eureka-ribbon-feign.md) | 1,569 → 1,877 | 144 | [java](tools/quality-evidence/java.json) |
| [流批一体实践：Flink + Paimon + StarRocks](source/_posts/stream-batch-unified-flink-paimon-starrocks.md) | 1,454 → 1,963 | 152 | [stream](tools/quality-evidence/stream.json) |
| [Wasm Component Model 入门](source/_posts/wasm-component-model-intro.md) | 1,341 → 2,131 | 158 | [stream](tools/quality-evidence/stream.json) |
| [ZooKeeper 入门：分布式协调与选主](source/_posts/zookeeper-coordination-leader-election.md) | 1,549 → 1,926 | 144 | [java](tools/quality-evidence/java.json) |

## 范围与剩余建议

本轮达到薄文基础下限，不宣称全部文章都已经达到主力篇 2,500–4,000 字或季度专题 4,500+ 字标准。当前 101 篇有对比表、Mermaid 或图片，其余 103 篇仍保留可视化 INFO 建议；没有为了统一数量给无关题材硬加图。

自动检查不证明每个技术判断都已在真实环境实测。GPU、完整集群、付费模型、生产收益和线上部署均未验证；文章与证据明确区分实测、模型、预期和超时。新增 CI 会在部署前执行严格规则、工具测试及浏览器检查，但本轮未推送、未执行远端 CI。

- [写作与发布规范](WRITING-PLAN.md)
- [最终全站统计](tools/quality-evidence/final-metrics.json)
- [代码语法检查](tools/quality-evidence/example-syntax.json)
- [补充参考核查](tools/quality-evidence/reference-followup.json)

本地修改尚未提交、推送或部署。
