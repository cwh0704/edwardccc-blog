#!/usr/bin/env python3
"""Replace reviewed hand-drawn schematics, preserving terminal evidence and code."""
import argparse
import json
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parent.parent
REPLACEMENTS = [
    ('ai-coding-assistant-workflow', '  [1. 任务拆分]', '''flowchart TD
accTitle: 编码任务从约束到人工验收的路径
  Task["任务拆分：目标、允许目录与不变量"] --> Worktree["独立 worktree 与最小权限沙箱"]
  Worktree --> Rules["工程规则：禁改区、命令范围与重试上限"]
  Rules --> Agent["编码与自测迭代"]
  Agent --> Gate["自动门禁：密钥扫描、格式、单测与断言保护"]
  Gate -->|未通过且未超预算| Agent
  Gate -->|通过| Review["人工 Diff 评审：边界、断言与依赖"]
  Agent -->|超出预算| Stop["停止执行，交付日志与当前差异"]
  Review --> Merge["确认后合入主干"]'''),
    ('context-engineering-memory-compression', '+-----------------------------------------------------------------------+', '''flowchart TD
accTitle: 上下文序列的五层组成
  Prefix["静态前缀：系统提示、硬约束、固定排序的工具定义"]
  Summary["滚动摘要与结构化状态：达到高水位时批量更新"]
  Window["近期原文滑窗：追加对话与工具调用轨迹"]
  Retrieval["按需检索与外置引用：精排片段、摘要及 artifact_id"]
  Input["当前输入与简短约束提醒"]
  Prefix --> Summary --> Window --> Retrieval --> Input'''),
    ('data-lake-iceberg-hudi-delta', 'Catalog (Hive Metastore', '''flowchart TD
accTitle: Iceberg 元数据树与文件裁剪
  Catalog["Catalog 原子切换表元数据指针"] --> Metadata["v12.metadata.json"]
  Metadata --> Schema["Schema、分区规则与快照列表"]
  Metadata --> Snapshot["当前快照：Manifest List"]
  Snapshot --> Stats["Manifest 路径与分区上下界"]
  Snapshot --> Manifest["Manifest File"]
  Manifest --> FileStats["文件路径、行数、列 min/max 与 null 计数"]
  Manifest --> Data["数据文件：Parquet"]
  Manifest --> Delete["Format v2：位置删除或等值删除文件"]'''),
    ('data-lake-iceberg-hudi-delta', '[操作开始]', '''flowchart LR
accTitle: Hudi 写入与后台维护的 Timeline
  Requested["写入 requested"] --> Inflight["写入 inflight"]
  Inflight --> COW["COW commit：对读者可见"]
  Inflight --> MOR["MOR deltacommit：对读者可见"]
  MOR --> CR["compaction requested"] --> CI["compaction inflight"]
  CI --> CC["compaction commit：Log 合并进新 Base File"]
  COW --> CleanR["clean requested"]
  CC --> CleanR --> CleanI["clean inflight"] --> CleanC["clean 完成：按保留策略删除旧文件"]'''),
    ('go-goroutine-from-java', '                +------------------- hchan', '''flowchart TD
accTitle: Channel 内部结构与网络阻塞唤醒
  subgraph Channel["hchan：互斥锁保护状态与等待队列"]
    State["closed、qcount、dataqsiz、elemtype"]
    Buf["buf 环形槽位：recvx 读取，sendx 写入"]
    Send["sendq：sudog 发送等待队列"]
    Recv["recvq：sudog 接收等待队列"]
    State --- Buf
    State --- Send
    State --- Recv
  end
  Read["G 调用 Read，暂无数据"] --> Park["gopark：G 进入等待态"]
  Park --> Poll["netpoller / epoll"]
  Poll -->|epoll_wait 返回就绪事件| Ready["goready：恢复可运行态"]
  Ready --> Queue["P 的可运行队列"]'''),
    ('kuberay-distributed-inference-autoscaling', 'Client Traffic Spike', '''flowchart TD
accTitle: Ray Serve、Worker 与节点池的三级扩容
  Traffic["客户端流量上升"] --> Serve["Ray Serve：观测副本 ongoing_requests 与队列深度"]
  Serve --> Actors["增加 Deployment 副本，申请 GPU Actor"]
  Actors -->|空闲 GPU 不足，Actor Pending| Workers["Ray Autoscaler：观测 Pending Resource Demands"]
  Workers --> Pods["增加 workerGroup.replicas，创建 GPU Worker Pod"]
  Pods -->|节点无空闲 GPU，Pod Pending| Nodes["Karpenter / Cluster Autoscaler：观测不可调度 Pod"]
  Nodes --> Ready["新 GPU 节点：镜像拉取、模型加载与就绪"]
  Ready --> Pods
  Pods -->|资源可用| Actors
  Actors -->|副本就绪| Capacity["承接新增流量"]'''),
    ('kubernetes-inplace-pod-resize', '[Patch pods/resize (Desired)]', '''flowchart TD
accTitle: 原地资源调整从期望值到实际值的状态流转
  Patch["Patch pods/resize：Desired"] --> Admission{"API 准入校验"}
  Admission -->|配额、QoS 或平台不满足| Reject["拒绝请求：Spec 不变"]
  Admission -->|通过，写入 Spec| Check{"Kubelet 检查节点与策略"}
  Check -->|节点或策略永久不满足| Infeasible["PodResizePending：Infeasible"]
  Infeasible --> Manual["人工改回期望值或重建"]
  Check -->|节点空闲不足| Deferred["PodResizePending：Deferred"]
  Deferred -->|定期重试或节点腾出容量| Check
  Check -->|余量充足，更新 allocatedResources| Progress["PodResizeInProgress"]
  Progress -->|cgroup 写入失败或内存缩容无法完成| Error["reason：Error"]
  Progress -->|写入完成，按策略重启| Actual["containerStatuses.resources：Actual"]'''),
    ('kubernetes-probes-limits-hpa', '  t=0s  kubectl delete', '''sequenceDiagram
accTitle: Pod 终止时控制面收敛与应用排空并行执行
  participant API as 删除或滚动更新
  participant Control as 控制面与流量组件
  participant Kubelet as kubelet
  participant App as 应用进程
  API->>Control: t=0，Pod 进入 Terminating
  API->>Kubelet: 开始终止宽限期
  par 控制面异步收敛
    Control->>Control: 移除 Endpoint，刷新转发与 upstream
  and 节点执行 preStop
    Kubelet->>App: preStop sleep 15s
    Note over App: 继续处理收敛期间的旧流量
    Kubelet->>App: t=15s，发送 SIGTERM
    App->>App: 拒绝新请求，等待在途请求完成
    Note over App: 排空预算 25s，目标在 t=40s 前退出
  end
  Note over Kubelet,App: t=45s 若仍未退出，宽限期结束发送 SIGKILL'''),
    ('rust-backend-axum-tokio', 'Incoming HTTP Request', '''sequenceDiagram
accTitle: Axum 中间件请求进入与响应返回的顺序
  participant Client as HTTP 客户端
  participant Trace as TraceLayer
  participant Panic as CatchPanicLayer
  participant Timeout as TimeoutLayer
  participant Body as DefaultBodyLimit
  participant Handler as Router 与 Handler
  Client->>Trace: 请求进入
  Trace->>Panic: 记录开始
  Panic->>Timeout: panic 转为 500
  Timeout->>Body: 超时取消 Future，返回 408
  Body->>Handler: 检查 1MB body 上限
  Handler-->>Body: 响应
  Body-->>Timeout: 返回
  Timeout-->>Panic: 返回
  Panic-->>Trace: 最终状态
  Trace-->>Client: 记录耗时并返回'''),
    ('technology-selection-framework', '                       +-->', '''flowchart LR
accTitle: 主引擎与候选引擎的影子双写与查询隔离
  Logs["业务日志与明细"] --> Kafka["Kafka"]
  Kafka --> A["Consumer A"] --> Main["当前主引擎：Doris / ClickHouse"]
  Kafka --> B["Consumer B"] --> Candidate["灰度或候选引擎"]
  B --> Archive["对象存储归档"]
  Client["调用方"] --> Adapter["Query Adapter API"] --> Main
  Candidate -.->|抽样对账| Main'''),
    ('spark-4-ansi-variant', '未分片 (Unshredded', '''flowchart TD
accTitle: VARIANT 未分片布局与热点路径拆列的差异
  subgraph Unshredded["未分片：Spark 4.0.0 默认布局"]
    U["payload struct"] --> UM["metadata binary：键名字典"]
    U --> UV["value binary：完整 JSON 载荷"]
    UV --> IO["读取单个 JSON 路径仍需读取完整载荷"]
  end
  subgraph Shredded["分片布局示意"]
    S["payload struct"] --> SM["metadata binary"]
    S --> SV["value binary：长尾字段与类型冲突值"]
    S --> Typed["typed_value struct：热点路径拆列"]
    Typed --> Event["event_type：binary 残余与 string 类型列"]
    Typed --> User["user.id：binary 残余与 int64 类型列"]
    Event --> Prune["类型列可用于裁剪与过滤下推"]
    User --> Prune
  end'''),
    ('clickhouse-cluster-shard-replica', 'Client INSERT (batch)', '''sequenceDiagram
accTitle: ReplicatedMergeTree 写入、复制与后台合并
  participant Client as 写入客户端
  participant A as Replica A
  participant Keeper as ZooKeeper / Keeper
  participant B as Replica B
  Client->>A: 批量 INSERT
  A->>A: 排序写临时目录，原子挂载 active part
  A->>Keeper: 记录块哈希去重与 GET_PART 日志
  A-->>Client: 本地写入确认
  Keeper-->>B: Watch 通知日志变化
  B->>B: 更新 system.replication_queue
  B->>A: HTTP 9009 拉取 part 与校验和
  A-->>B: 压缩数据与校验和
  B->>B: 校验通过，挂载 active part
  B->>Keeper: 推进 log_pointer
  Note over A,B: 后台 MERGE_PARTS 协同；缺少源 part 时可拉取合并后的 part'''),
    ('graphrag-knowledge-graph', '[普通向量 RAG]', '''flowchart TD
accTitle: 向量 RAG 与 GraphRAG 的离线及在线管线
  subgraph Vector["普通向量 RAG"]
    DocV["文档"] --> ChunkV["TextUnit 分块"] --> Embed["Embedding"] --> Index["向量索引"]
    QueryV["Query"] --> Recall["向量 Top-K 与可选混合检索、精排"]
    Index --> Recall --> Context["拼接上下文"] --> AnswerV["LLM 生成"]
  end
  subgraph Offline["GraphRAG 离线索引"]
    DocG["文档"] --> ChunkG["TextUnit 分块"]
    ChunkG --> Extract["实体与关系抽取：本体白名单及来源标识"]
    Extract --> Resolve["消歧与归一化：稳定 canonical_id"]
    Resolve --> Graph["图库或边表"] --> Leiden["Leiden 分层社区聚类"]
    Leiden --> Reports["逐层生成 Community Reports"]
  end
  subgraph Online["GraphRAG 在线双路径"]
    QueryG["Query"] --> Local["Local：实体向量召回"]
    Local --> Expand["邻居扩展、关联 TextUnit 与社区摘要"] --> AnswerL["生成局部答案"]
    QueryG --> Map["Global Map：扫描目标层社区报告并评分"]
    Map --> Reduce["过滤低分要点并合并"] --> AnswerG["生成全局答案"]
  end
  Graph --> Local
  Reports --> Expand
  Reports --> Map'''),
    ('jvm-full-gc-troubleshooting', 'GC Root: System Class', '''flowchart TD
accTitle: 示例堆快照中的缓存与线程引用保留链
  Root["System Class：ReportCacheManager"] --> Cache["static CACHE：ConcurrentHashMap，保留约 1.38GB"]
  Cache --> Table["Node 数组：65536 槽位"] --> Node["缓存条目：示例租户与月份键"]
  Node --> Data["ReportData"]
  Data --> Payload["payload byte 数组：每条约 40–120KB"]
  Data --> Rows["rows：ArrayList of ExportRow"]
  Thread["GC Root：执行导出的工作线程"] --> Stack["栈局部 ArrayList：185000 行，保留约 94MB"]
  Stack --> Elements["Object 数组"] --> Row["ExportRow"] --> Strings["String 与 char 数组"]'''),
    ('kubernetes-storage-pv-pvc-statefulset', 'PVC Created (WaitForFirstConsumer)', '''sequenceDiagram
accTitle: WaitForFirstConsumer 下的 CSI 供给与挂载链路
  participant Scheduler as 调度器
  participant Provisioner as external-provisioner
  participant Controller as attachdetach-controller
  participant Attacher as external-attacher
  participant Kubelet as 目标节点 kubelet
  participant CSI as CSI 驱动
  Scheduler->>Scheduler: 选定目标节点，PVC 写入 selected-node
  Provisioner->>CSI: CreateVolume
  CSI-->>Provisioner: 创建底层卷
  Provisioner->>Provisioner: 创建 PV 并绑定 PVC
  Controller->>Controller: 创建 VolumeAttachment
  Attacher->>CSI: ControllerPublishVolume
  CSI-->>Attacher: 附着为节点块设备
  Kubelet->>CSI: NodeStageVolume：挂载到节点全局目录
  Kubelet->>CSI: NodePublishVolume：映射到 Pod 路径'''),
    ('spring-mybatis-first-crud', 'UserService (AOP Proxy', '''sequenceDiagram
accTitle: Spring 事务与 MyBatis 会话的连接复用
  participant Proxy as UserService AOP 代理
  participant Tx as DataSourceTransactionManager
  participant Thread as TransactionSynchronizationManager
  participant Mapper as Mapper 与 SqlSessionTemplate
  participant Session as SqlSessionUtils
  participant DB as JDBC Connection
  Proxy->>Tx: 开启事务
  Tx->>DB: 从数据源取连接，关闭自动提交
  Tx->>Thread: bindResource：绑定 ConnectionHolder
  Proxy->>Mapper: 执行 Mapper 方法
  Mapper->>Session: getSqlSession
  Session->>Thread: 按 SqlSessionFactory 查找已绑定会话
  alt 首次调用
    Session->>Session: 创建 SqlSession，注册事务同步
    Session->>Thread: 通过 DataSourceUtils 取得已绑定连接
  else 后续调用
    Thread-->>Session: 返回当前事务内同一 SqlSession
  end
  Session->>DB: 使用同一 JDBC Connection 执行 SQL
  Mapper-->>Proxy: 返回结果
  Proxy->>Tx: 正常提交或按回滚规则回滚
  Tx->>DB: commit / rollback，释放连接'''),
    ('ebpf-observability-pixie', '+-------------------------------------------------------------------+', '''flowchart TB
accTitle: Pixie 节点采集与集群查询路径
  subgraph Worker["Kubernetes Worker Node：PEM DaemonSet"]
    App["应用进程：TLS / Socket"] --> Probes["eBPF uprobes / kprobes"]
    Probes --> Parse["HTTP、gRPC、MySQL、Redis、DNS 协议解析"]
    Parse --> Tables["内存事件表：http_events、mysql_events 等"]
  end
  subgraph Vizier["Vizier 集群内控制面"]
    Broker["Query Broker"] <--> Metadata["Metadata Service：Pod / Service / Namespace"]
    Broker --> Kelvin["Kelvin：跨节点聚合、Join 与定时导出"]
  end
  Tables -->|PxL 下推，仅返回聚合或过滤结果| Broker
  Kelvin --> UI["px CLI / Live UI / API"]
  Kelvin --> Collector["OTel Collector"] --> Backends["Prometheus / Tempo"]'''),
]



def migrate(path, replacements, write=False):
    original = path.read_text(encoding='utf-8')
    text = original
    count = 0
    pattern = re.compile(r'^```text\n(.*?)^```[ \t]*$', re.M | re.S)
    for prefix, diagram in replacements:
        matches = [m for m in pattern.finditer(text) if m.group(1).startswith(prefix)]
        if not matches:
            if diagram in text:
                continue
            raise ValueError(f'{path.name}: missing reviewed schematic {prefix!r}')
        if len(matches) != 1:
            raise ValueError(f'{path.name}: ambiguous schematic {prefix!r}')
        m = matches[0]
        text = text[:m.start()] + '```mermaid\n' + diagram + '\n```' + text[m.end():]
        count += 1
    if write and text != original:
        path.write_text(text, encoding='utf-8')
    return count


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--write', action='store_true')
    args = ap.parse_args()
    grouped = {}
    for slug, prefix, diagram in REPLACEMENTS:
        grouped.setdefault(slug, []).append((prefix, diagram))
    rows = []
    for slug, items in grouped.items():
        count = migrate(ROOT / 'source' / '_posts' / (slug + '.md'), items, args.write)
        if count:
            rows.append({'slug': slug, 'replaced_schematics': count})
            print(slug, count)
    print('Reviewed schematics replaced:', sum(r['replaced_schematics'] for r in rows))
    if args.write:
        (ROOT / 'tools' / 'quality-evidence' / 'diagram-migrations.json').write_text(
            json.dumps(rows, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
