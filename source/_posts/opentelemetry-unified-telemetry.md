---
title: "可观测性进阶：OpenTelemetry 统一采集"
date: 2023-12-04 12:52:00
description: "从 API/SDK 与 Collector 管道讲清 OpenTelemetry 采集模型，结合 Java 接入与采样配置，讨论日志关联、上下文传播与尾部采样边界。"
categories:
  - 云原生
tags:
  - OpenTelemetry
  - 可观测性
cover: /img/covers/opentelemetry-unified-telemetry.svg
---

指标、日志和链路分别存储时，排查需要人工对齐时钟、服务名和请求标识。OpenTelemetry 用共同的 API、SDK 和 OTLP 传输组织遥测，Collector 再分发到观测后端。统一协议减少接线差异，但不提供自动持久化、完整采样或业务权限隔离。

<!-- more -->

## API、SDK 与 Collector 的职责

埋点代码依赖 API，运行时绑定 SDK。API 表达 span、指标和上下文，SDK 承担采样、聚合、批处理与导出。库只依赖 API，应用决定实际导出目标，避免每个业务模块分别绑定一家观测后端。

Collector 是独立进程，receiver 接收数据，processor 按顺序处理，exporter 导出，pipeline 按信号配置。组件写在配置中不代表已被激活，还需要被管线引用；错误的组件类型或缺失组件应在启动阶段发现。

| 层次 | 管理内容 | 主要失败 | 验证范围 |
| --- | --- | --- | --- |
| API 埋点 | span 和指标语义 | 属性或生命周期错误 | 业务测试 |
| SDK | 采样、聚合与导出 | 队列满、上下文丢失 | 应用接入测试 |
| Collector | 接收、处理与路由 | 拒收、采样和后端失败 | 配置与故障测试 |
| 存储后端 | 索引、查询与留存 | 基数和容量失控 | 查询与保留期验收 |

OTLP 的 gRPC 与 HTTP 接收端口通常分别配置为四三一七和四三一八，协议与端点必须一致。Collector 换后端不需要重写所有埋点，但字段转换、指标聚合和查询语义仍需验证，不能只凭连接成功认定迁移完成。

资源身份与请求属性分开管理。服务、环境和实例构成长期关联维度，请求标识用于定位单次事件；不能把订单号混入服务身份。跨语言统一属性命名后再建立看板，语义约定升级也需要迁移计划。

## Java 服务接入与 span 生命周期

javaagent 可以通过字节码增强接入常见框架与客户端。命令是配置结构例，需要准备匹配版本的 agent 和业务 JAR，本地没有执行此应用。兼容性按 JDK、框架与客户端分别测试，不把“零代码改造”理解为无需回归。

```bash
java -javaagent:/opt/otel/opentelemetry-javaagent.jar \
  -Dotel.service.name=order-service \
  -Dotel.exporter.otlp.endpoint=http://otel-collector:4317 \
  -Dotel.traces.sampler=parentbased_traceidratio \
  -Dotel.traces.sampler.arg=0.1 \
  -jar order-service.jar
```

手动 SDK 适合补充业务 span。异常通过 `recordException` 记录事件，错误状态需另设，`end` 放在确定会执行的结束路径。当前上下文的 Scope 要及时关闭，否则线程复用时可能把一个请求的 span 带给另一个请求。

### 日志注入与业务读取是两条路径

日志事件中的 trace 和 span 标识可以关联链路，但注入到日志事件不必等于写入业务线程 MDC。程序内读取当前 span 上下文与日志格式配置分别验证，不能因日志里有标识就认定业务代码能从 MDC 取得相同值。

线程池、消息消费和自定义 RPC 是重点边界。提交任务时捕获上下文，消费消息时提取传播头，结束后恢复原上下文。被支持的自动插桩范围受版本限制，自定义封装仍可能断链，应检查第二跳是否出现新的根 span。

跨进程使用 `traceparent` 和 `tracestate`，baggage 只放获准传播的小字段。它会随调用扩散，不适合个人身份、凭据或原始业务正文。trace 标识不提供授权，日志查询还需按服务与租户控制访问。

自动与手动埋点可能重复生成 span。选择一个清晰的边界，业务 span 描述领域动作，框架 span 描述传输和依赖。重复采集会增加成本，也会让耗时层级难以解释，接入时用固定测试请求核对 span 数与父子关系。

## Collector 管道与尾部采样

配置采用 Collector Contrib 0.87.0 的组件范围。限内存放在前面，清理请求属性后进行尾部采样和批处理；指标分支独立处理。端点、明文传输与小容量用于隔离测试场景，未启动 Collector，不作为生产安装清单。

```yaml
receivers:
  otlp:
    protocols:
      grpc: {endpoint: 127.0.0.1:4317}
      http: {endpoint: 127.0.0.1:4318}
processors:
  memory_limiter:
    check_interval: 2s
    limit_mib: 512
  attributes/clean:
    actions:
      - key: http.target
        action: delete
      - key: user.id
        action: delete
  tail_sampling:
    decision_wait: 10s
    num_traces: 1000
    policies:
      - name: errors
        type: status_code
        status_code: {status_codes: [ERROR]}
      - name: slow
        type: latency
        latency: {threshold_ms: 500}
      - name: sample-rest
        type: probabilistic
        probabilistic: {sampling_percentage: 10}
  batch:
    timeout: 5s
    send_batch_size: 512
exporters:
  otlp/tempo:
    endpoint: tempo:4317
    tls: {insecure: true}
    sending_queue:
      enabled: true
      queue_size: 163
      num_consumers: 2
    retry_on_failure:
      enabled: true
      max_elapsed_time: 30s
  prometheus:
    endpoint: 127.0.0.1:9464
service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [memory_limiter, attributes/clean, tail_sampling, batch]
      exporters: [otlp/tempo]
    metrics:
      receivers: [otlp]
      processors: [memory_limiter, batch]
      exporters: [prometheus]
```

`prometheus` exporter 提供抓取端点，OTLP exporter 主动发送，两个方向不能混淆。队列上限按批次数配置，不等于 span 数；平均批次大小与超时会改变可缓冲时间。批处理阈值也不直接构成所有内存峰值的硬上限。

此版本 `attributes` processor 支持指标属性处理，但删除指标标签不会自动把变成同一身份的数据点聚合起来。示例不在指标管线挂它；需要减少基数时同时设计聚合语义，不能仅删标签后期待数据保持原意。

### 头部采样与尾部等待的取舍

SDK 比例采样可能在入口就丢掉错误与慢请求，尾部采样不能补回它们。保留规则需从实际收到的 span 判断，同一 trace 必须到同一实例。按普通请求轮询会拆散链路，扩容时也要保持路由规则一致。

0.87.0 的尾部处理器默认等待三十秒、保留五万条未决 trace，示例显式改成十秒和一千条。等待越长、到达率越高，未决数量越大；达到上限或 span 晚到都可能影响完整性，应监控拒收与采样决策质量。

## 离线估算队列与未决 trace

保存为 `otel_buffer.py`，执行 `python3 -I otel_buffer.py`。假设每秒一千二百条新 trace、每条八个 span、平均每 span 八百字节。它们是容量输入，不是 Collector 压测数据，也不含运行时对象和索引开销。

```python
import hashlib

trace_rate = 1200
wait_seconds = 10
spans_per_trace = 8
bytes_per_span = 800
configured_traces = 1000
needed = trace_rate * wait_seconds
payload = needed * spans_per_trace * bytes_per_span
queue_budget = 64 * 1024**2
average_batch = 512
queue_batches = queue_budget // (average_batch * bytes_per_span)
batches_per_second = trace_rate * spans_per_trace / average_batch
outage_seconds = queue_batches / batches_per_second
assert needed == 12000 and configured_traces < needed
assert queue_batches == 163
print(f"trace_slots_required={needed} configured={configured_traces} enough=False")
print(f"trace_payload_mib={payload / 1024**2:.2f}")
print(f"queue_batches={queue_batches} estimated_outage_seconds={outage_seconds:.2f}")

def gateway(trace_id):
    return int.from_bytes(hashlib.sha256(trace_id.encode()).digest()[:4], "big") % 2

spans = [("synthetic-trace-a", f"span-{index}") for index in range(8)]
assert len({gateway(trace) for trace, _ in spans}) == 1
print("same_trace_one_gateway=True")
```

本地容量算术与路由夹具实测输出：

```text
trace_slots_required=12000 configured=1000 enough=False
trace_payload_mib=73.24
queue_batches=163 estimated_outage_seconds=8.69
same_trace_one_gateway=True
```

算例揭示了示例未决数量不足，以及给定平均批次和载荷下的队列时间。哈希函数只演示同键路由性质，没有验证负载均衡 exporter、网关扩缩容或真实内存。八点六九秒不是可承诺的故障容忍时间，实际开销和流量抖动会改变结果。

配置审查应同时覆盖队列和尾部缓冲，两者会叠加占内存。增加重试期限不会创造队列容量，后端长期故障时仍可能丢数据；无限增加队列又可能使 Collector OOM。先明确允许的缺口和恢复目标，再选择上限。

平均 span 字节数需要在目标数据分布上测量，长异常、属性和批次封装会改变大小。内存限制触发后的拒收也可能传回应用，引发上游重试；恢复时避免同时释放全部积压。预算不仅覆盖稳态流量，还需覆盖后端恢复后的排空与正常采集并行。

## 基数治理与迁移退路

指标保留服务、路由模板和状态等可聚合维度，原始 URL、用户标识和完整异常不进入标签。日志和 span 也限制属性大小与保留期，低基数不等于不含敏感数据。资源身份改名会影响所有查询，需要并行验证旧新看板。

统一接收端点不提供自动租户隔离。不同信任域分别认证、路由和限制读取范围，不能将应用传入的资源标签当成身份凭证。敏感字段在应用端就避免采集，Collector 清理只是追加防护，不能撤销已经传输的内容。

迁移按 trace、指标、日志分阶段进行。先打通链路和日志关联，再迁移聚合指标，避免同时更换埋点、采样与存储。文件日志采集与 OTel 日志导出并存时先核对去重，否则相同事件会保存两份。

采集失效时保护业务线程，异步导出有明确丢弃和超时策略。采集端重试可能产生重复，后端查询与指标计算不能假定端到端恰好一次。监控数据新鲜度和导出失败，空看板不能被解释为服务恢复。

升级保留已验证的 agent、Collector 配置与后端映射，异常时恢复旧采集入口和查询路径。已经丢失的数据无法靠回退补齐，未决 trace 也可能在重启中丢失。离线实验只验证容量假设与路由算术，完整接入仍需目标版本上的配置和故障测试。

## 参考文档

- [OpenTelemetry Documentation — Context propagation](https://opentelemetry.io/docs/concepts/context-propagation/)
- [OpenTelemetry Documentation — Collector configuration](https://opentelemetry.io/docs/collector/configuration/)
- [OpenTelemetry Collector Contrib 0.87.0 — Tail Sampling Processor](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/v0.87.0/processor/tailsamplingprocessor/README.md)
- [W3C Trace Context](https://www.w3.org/TR/trace-context/)
- [Elastic Observability Labs — Best practices for instrumenting OpenTelemetry](https://www.elastic.co/observability-labs/blog/best-practices-instrumenting-opentelemetry)
