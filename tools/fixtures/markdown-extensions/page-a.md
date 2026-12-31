---
title: 渲染扩展本地夹具 A
layout: page
---

本地渲染夹具：中文紧邻$x^2$，以及内联 \(\frac{1}{2}\)。嵌套花括号 $\frac{{a}}{{b}}$。脚注首次[^shared]，再次[^shared]，另外[^second]。

<!-- more -->

$$
\sum_{i=1}^{n} i = \frac{n(n+1)}{2}
$$

\[
\begin{aligned}
T_{map} &= C \cdot T_r + N \cdot T_p \\
T_{reduce} &= N \cdot T_{mo} \cdot r + T_p
\end{aligned}
\]

## 同一套原生图表查看器

```plantuml
@startuml
title 本地 PlantUML 请求序列
participant "客户端" as Client
participant "缓存" as Cache
participant "数据库" as DB
Client -> Cache: 查询缓存
alt 命中
  Cache --> Client: 返回缓存结果
else 未命中
  Cache -> DB: 查询数据库
  DB --> Cache: 完整结果
  Cache --> Client: 返回响应
end
@enduml
```

~~~puml
@startuml
title 本地 PlantUML 组件关系
component "入口服务" as Entry
component "缓存服务" as Cache
database "主数据库" as DB
Entry --> Cache: 读取缓存
Cache --> DB: 回源查询
DB --> Entry: 返回完整结果
@enduml
~~~

```mermaid
flowchart LR
accTitle: 保留 Mermaid 查看方式
  Request["请求"] --> Cache{"缓存命中？"}
  Cache -->|命中| Result["返回结果"]
  Cache -->|未命中| DB["数据库"] --> Result
```

## 不应当被公式或脚注处理的内容

行内代码：`shop\\..*:$pk$`、`$Proxy`、`$$EnhancerBySpringCGLIB`、`[^shared]`、`\(x\)`。

价格 $5 和 $10。SQL 参数 $1、$2。Shell 变量 $HOME/$USER、${HOME}/${USER}、$(date)。

```sql
SELECT $1, $2, '$x$';
```

```bash
printf 'lab:bucket:$bucket\n'
verify\(
```

```text
Map 批次数 N     = ceil( (C * T_r) / B )
Map 总输入 Token = C * T_r + N * T_p
Map 总输出 Token = N * T_mo
Reduce 输入 Token = N * T_mo * r + T_p
```

<pre><code>$x$ [^shared]</code></pre>

[^shared]: 脚注中的 **强调**、`代码` 和公式 $T_r = 800$。

    第二段解释。

    - 第一条边界
    - 第二条边界

[^second]: 第二个脚注，编号按引用顺序。
