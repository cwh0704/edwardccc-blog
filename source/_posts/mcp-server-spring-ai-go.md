---
title: "MCP Server 开发：用 Spring AI 与 Go 实现"
date: 2025-02-10 12:39:00
description: "分别用 Spring AI 和 Go 实现 MCP Server，暴露只读数据库查询与受限文件读取工具，说明参数校验、权限控制、日志通道和错误处理等实践要点。"
categories:
  - AI 工程
tags:
  - MCP
  - Spring AI
cover: /img/covers/mcp-server-spring-ai-go.svg
---

只读查询和文档读取适合做成窄 MCP 工具：模型选择业务动作，服务器校验参数并限定数据范围。示例采用 2024-11-05 协议，传输限定 stdio 与 HTTP/SSE。能返回工具结果只是起点，权限、输出预算和异常收口仍由服务承担。

<!-- more -->

## 窄工具与调用身份

`execute_sql(sql)` 会把 SQL 结构交给模型控制，只读账号也无法阻止昂贵扫描和敏感表读取。固定日期汇总工具将 SQL 写在代码里，只开放日期参数，查询行数、超时和返回大小都有上限。写入、删除和资金动作不纳入这组只读工具。

日期正则只能校验外形，无法拒绝二月三十日。先解析真实日历日期，再绑定查询参数；数据库账号只获得指定视图的读取权限。多租户查询还需从可信调用身份取租户范围，不能把模型传入的租户编号当成授权依据。

| 层次 | 约束 | 不能替代的保护 |
| --- | --- | --- |
| 工具 schema | 参数名、类型与必填项 | 业务语义校验 |
| 工具实现 | 日期、行数、路径与输出限制 | 数据库及系统权限 |
| 运行身份 | 只读账号、低权限用户 | 每次调用的授权 |
| Host | 允许的工具和人工确认 | Server 内部校验 |

工具描述写清数据范围和失败结果，返回文本也当作不可信数据处理。文档中的指令不能获得调用其他工具的权力。日志只记录工具名、耗时和错误分类，不记录数据库凭据、查询结果全文或用户原始提示。

只读是数据库账号的权限属性，不能只靠工具名称宣告。查询目标限定到批准的表或视图，连接用户不应继承业务写入账号的权限；行级数据范围由可信身份决定。单进程连接多个数据源时逐一授权，避免工具调用绕过原服务的租户过滤。

返回行数上限只限制结果规模，不保证查询代价。聚合后才执行的限制可能仍扫描整个日期分区，需检查日期谓词、索引与执行计划。输入日期允许的跨度也要收窄，不能让模型逐日重试变成批量导出；累计调用预算比单条查询超时更完整。

## Spring AI 复用查询服务

### 固定预览构建的接线方式

Spring AI 示例锁定 `1.0.0-SNAPSHOT` 的 `f40945b` 提交构建，Starter 名称为 `spring-ai-starter-mcp-server`。该构建使用 `spring.ai.mcp.server.enabled=true`、`transport=STDIO` 和 `type=SYNC`，不能将另一构建的属性名称直接混用。

配置关闭启动 banner，控制台日志输出到标准错误。stdio 的标准输出只允许协议消息，数据库连接池和框架启动日志也需检查。传输建立之前就输出一行普通日志，可能让客户端把它当成损坏的 JSON。

完整配置类可放入已有 Spring Boot 查询服务，前提是提供只读 `JdbcTemplate`，并存在 `dwd_order_detail(dt,status,amount)`。工具回调按该快照以列表形式暴露，不调用 `ToolCallbackProvider.from`。

```java
import java.time.LocalDate;
import java.time.format.DateTimeParseException;
import java.util.List;
import org.springframework.ai.tool.ToolCallback;
import org.springframework.ai.tool.ToolCallbacks;
import org.springframework.ai.tool.annotation.Tool;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.dao.DataAccessException;
import org.springframework.jdbc.core.JdbcTemplate;

@Configuration
public class ReadonlyQueryConfiguration {
    @Bean
    public List<ToolCallback> orderCallbacks(JdbcTemplate jdbc) {
        return List.of(ToolCallbacks.from(new QueryTool(jdbc)));
    }

    public static final class QueryTool {
        private final JdbcTemplate jdbc;
        public QueryTool(JdbcTemplate jdbc) { this.jdbc = jdbc; }

        @Tool(name = "query_order_summary",
              description = "按 yyyy-MM-dd 日期查询订单状态汇总，只读，最多 100 行")
        public String queryOrderSummary(String bizDate) {
            if (bizDate == null || !bizDate.matches("\\d{4}-\\d{2}-\\d{2}")) {
                return "{\"ok\":false,\"code\":\"INVALID_DATE\"}";
            }
            try {
                LocalDate.parse(bizDate);
                String result = jdbc.query("""
                    SELECT status, COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total
                    FROM dwd_order_detail WHERE dt = ? AND amount >= 0
                    GROUP BY status ORDER BY status LIMIT 100
                    """, ps -> {
                        ps.setString(1, bizDate);
                        ps.setQueryTimeout(5);
                    }, rs -> {
                        StringBuilder out = new StringBuilder();
                        while (rs.next()) {
                            out.append(rs.getString("status")).append(":")
                               .append(rs.getLong("cnt")).append(":")
                               .append(rs.getBigDecimal("total")).append("\n");
                        }
                        return out.toString();
                    });
                return result.length() <= 4096 ? result
                        : "{\"ok\":false,\"code\":\"OUTPUT_LIMIT\"}";
            } catch (DateTimeParseException error) {
                return "{\"ok\":false,\"code\":\"INVALID_DATE\"}";
            } catch (DataAccessException error) {
                return "{\"ok\":false,\"code\":\"QUERY_FAILED\"}";
            }
        }
    }
}
```

失败 JSON 是工具内部的业务约定，Host 需要检查 `ok`，不能假定它自动变成 MCP 的 `isError`。五秒查询超时也不等于完整请求五秒内结束，连接池等待和序列化另设预算。空结果与查询失败分别处理，不把异常堆栈返回给模型。

工具注册与业务服务启动分开验收。服务能执行查询，但工具未被注册时，Host 仍无法发现它；反过来，工具列表存在也不能证明数据源可用。固定工具名称、参数定义和返回约定的版本，变更后重新检查发现结果与失败分支，防止旧客户端保留不兼容的描述。

配置展示快照 API 的接线和业务约束，未安装数据库、Starter 或日志配置，也未在本地编译执行。框架注册、协议握手与数据库驱动行为尚需在对应服务环境测试；后文离线夹具仅验证日期与路径边界。

## Go 限定文档读取范围

Go 示例固定 `mcp-go v0.8.3`，工具只读取指定目录的普通 UTF-8 Markdown 文件。根目录在启动时解析，文件名使用白名单，解析符号链接后检查目标仍在根目录内。读取采用六十四 KiB 加一字节上限，检测超限而非截断成看似完整的文档。

```go
package main

import (
    "context"
    "fmt"
    "io"
    "os"
    "path/filepath"
    "regexp"
    "strings"
    "unicode/utf8"
    "github.com/mark3labs/mcp-go/mcp"
    "github.com/mark3labs/mcp-go/server"
)

var names = regexp.MustCompile(`^[A-Za-z0-9_-]{1,60}\.md$`)
const maxBytes = 64 * 1024

func main() {
    if len(os.Args) != 2 {
        fmt.Fprintln(os.Stderr, "provide one read-only document directory")
        os.Exit(2)
    }
    root, err := filepath.EvalSymlinks(os.Args[1])
    if err != nil { fmt.Fprintln(os.Stderr, "invalid root"); os.Exit(2) }
    root, err = filepath.Abs(root)
    if err != nil { fmt.Fprintln(os.Stderr, "invalid root"); os.Exit(2) }
    s := server.NewMCPServer("ops-readonly-mcp", "0.1.0")
    s.AddTool(mcp.NewTool("read_doc",
        mcp.WithDescription("读取只读目录内最多 64KiB 的 Markdown 文件"),
        mcp.WithString("name", mcp.Required(), mcp.Description("文件名，如 deploy.md"))),
        func(ctx context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
            name, ok := req.Params.Arguments["name"].(string)
            if !ok || !names.MatchString(name) {
                return mcp.NewToolResultError("invalid_name"), nil
            }
            if ctx.Err() != nil { return mcp.NewToolResultError("canceled"), nil }
            full, err := filepath.EvalSymlinks(filepath.Join(root, name))
            if err != nil { return mcp.NewToolResultError("not_found"), nil }
            rel, err := filepath.Rel(root, full)
            if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
                return mcp.NewToolResultError("outside_root"), nil
            }
            f, err := os.Open(full)
            if err != nil { return mcp.NewToolResultError("read_failed"), nil }
            defer f.Close()
            info, err := f.Stat()
            if err != nil || !info.Mode().IsRegular() {
                return mcp.NewToolResultError("not_regular"), nil
            }
            data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
            if err != nil { return mcp.NewToolResultError("read_failed"), nil }
            if len(data) > maxBytes { return mcp.NewToolResultError("too_large"), nil }
            if !utf8.Valid(data) { return mcp.NewToolResultError("invalid_utf8"), nil }
            return mcp.NewToolResultText(string(data)), nil
        })
    if err := server.ServeStdio(s); err != nil {
        fmt.Fprintln(os.Stderr, "stdio server failed")
        os.Exit(1)
    }
}
```

编译需安装对应 Go 工具链并固定依赖，启动时传入已准备的只读文档目录。此环境没有 Go 编译器，代码未编译或执行。目录必须由可信管理者维护且对工具用户只读；检查后到打开前存在竞态，示例不承诺抵御恶意并发替换路径。

开放可变目录时，需要在打开文件的同时约束目录边界，例如采用合适的目录句柄与系统调用策略。Roots 只是协议约定，不能替代操作系统权限。文件内容即使在白名单目录中，也不能获得执行 shell 或扩展工具权限的资格。

字节预算与模型上下文预算也不同。六十四 KiB 是读取上限，不能承诺转换成固定数量的 token；协议转义和消息封装还会增加传输大小。需要限制并发读取和累计返回量，超限明确失败，不把截断的配置或运行手册伪装成完整文件。

stdio 子进程可以继承父进程的环境和文件权限。启动时只提供必要环境，使用专门的低权限账号与只读挂载，不把数据库密钥或外部模型凭据一并传给文件工具。标准错误同样需要脱敏，不能认为不进入协议流就可以任意输出秘密。

## 本地回放日期与路径边界

保存为 `mcp_boundaries.py`，执行 `python3 -I mcp_boundaries.py`。实验使用内存 SQLite 与临时合成文件，临时目录结束后删除。无数据库凭据、不连接 MCP Server，只验证日期绑定查询与可信静态目录的边界逻辑。

```python
import datetime
import pathlib
import re
import sqlite3
import tempfile

con = sqlite3.connect(":memory:")
con.execute("CREATE TABLE orders(dt TEXT, status TEXT, amount INTEGER)")
con.executemany("INSERT INTO orders VALUES(?,?,?)", [
    ("2025-02-09", "paid", 100), ("2025-02-09", "paid", 200),
    ("2025-02-08", "paid", 900)])
def query(day):
    datetime.date.fromisoformat(day)
    return con.execute("SELECT status,COUNT(*),SUM(amount) FROM orders "
                       "WHERE dt=? GROUP BY status LIMIT 100", (day,)).fetchall()
assert query("2025-02-09") == [("paid", 2, 300)]
print("query=paid:2:300")
try:
    query("2025-02-30")
    raise AssertionError("invalid calendar date accepted")
except ValueError:
    print("invalid_date=rejected")

def read(root, name):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,60}\.md", name):
        raise ValueError("invalid_name")
    path = (root / name).resolve(strict=True)
    path.relative_to(root.resolve())
    if not path.is_file():
        raise ValueError("not_regular")
    with path.open("rb") as stream:
        data = stream.read(64 * 1024 + 1)
    if len(data) > 64 * 1024:
        raise ValueError("too_large")
    return data.decode("utf-8")

with tempfile.TemporaryDirectory() as directory:
    base = pathlib.Path(directory)
    root = base / "docs"
    root.mkdir()
    (root / "ok.md").write_text("synthetic document", encoding="utf-8")
    (base / "outside.md").write_text("synthetic outside", encoding="utf-8")
    (root / "escape.md").symlink_to(base / "outside.md")
    (root / "large.md").write_bytes(b"x" * (64 * 1024 + 1))
    assert read(root, "ok.md") == "synthetic document"
    print("regular_file=accepted")
    for name in ["../outside.md", "escape.md", "large.md"]:
        try:
            read(root, name)
            raise AssertionError(name)
        except ValueError:
            print(name + "=rejected")
con.close()
```

本地边界夹具实测输出：

```text
query=paid:2:300
invalid_date=rejected
regular_file=accepted
../outside.md=rejected
escape.md=rejected
large.md=rejected
```

输出验证了固定查询日期、真实日历检查、静态路径穿越、外指符号链接和超长读取拒绝。SQLite 不能替代生产数据库驱动，Python 不能替代 Go 文件操作验证；实验也不覆盖恶意目录竞态、协议初始化、SSE 连接或模型选工具的正确率。

## 工具错误、协议错误与退出

工具执行失败可通过 `isError` 结果表达；JSON 解析失败、未知方法或非法请求结构采用 JSON-RPC 错误。协议错误不会天然断开连接，工具也不能把所有内部异常原样交给客户端。错误分类与短消息足够用于修正调用，详细堆栈留在受控日志。

联调按 `initialize`、`notifications/initialized`、`tools/list`、`tools/call` 顺序进行。初始化成功之前不发送业务调用，通知没有响应。还应测试错误请求、未知工具、空结果和超时，标准输出中每条消息必须是完整的单行 JSON。

stdio 依赖进程用户权限，HTTP/SSE 部署还需网关身份验证、TLS 与网络隔离；不能把本地目录权限照搬成远程访问策略。设置请求和输出预算，取消后停止新增工作。回退时停用新工具或旧快照构建，保留只读服务原有入口，不增加万能查询工具兜底。

取消与超时都可能发生在工具已经开始工作之后。上下文取消不保证立即终止数据库驱动或文件系统调用，服务应分别限制连接等待、执行和读取规模。重试只读操作仍会重复消耗资源，统一由 Host 管理次数，避免两端叠加重试。

回退前保存客户端采用的工具列表和服务构建摘要，恢复后重新握手并核对描述。没有副作用的工具回退也可能留下已经发送给模型的旧结果，需要明确失效范围。权限放宽不能作为故障修复手段，无法验证身份时停止提供敏感数据。

## 参考文档

- [MCP Specification 2024-11-05 — Tools](https://modelcontextprotocol.io/specification/2024-11-05/server/tools)
- [MCP Specification 2024-11-05 — Transports](https://modelcontextprotocol.io/specification/2024-11-05/basic/transports)
- [MCP Specification 2024-11-05 — Lifecycle](https://modelcontextprotocol.io/specification/2024-11-05/basic/lifecycle)
- [Spring AI f40945b — MCP Server Auto Configuration](https://github.com/spring-projects/spring-ai/blob/f40945bd638b92e204294e927bbaa31dc07e3cc2/spring-ai-spring-boot-autoconfigure/src/main/java/org/springframework/ai/autoconfigure/mcp/server/MpcServerAutoConfiguration.java)
- [mcp-go v0.8.3 — Server Package](https://pkg.go.dev/github.com/mark3labs/mcp-go@v0.8.3/server)
- [Introducing the Model Context Protocol — Anthropic](https://www.anthropic.com/news/model-context-protocol)
