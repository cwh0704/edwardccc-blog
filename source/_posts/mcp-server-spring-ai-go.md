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

上一篇梳理了 MCP 的协议结构，这次动手写两个真正能用的 Server。需求很具体：一个内部运维助手需要查询订单汇总，也需要读取运维文档。团队里数据服务是 Spring Boot 写的，日常小工具更习惯用 Go 发布单文件二进制。目标不是把示例跑起来，而是让工具暴露得足够窄、参数校验足够严、权限边界足够清楚，避免模型拿着一个万能工具在系统里乱跑。

<!-- more -->

## 工具设计：窄接口比万能接口安全

最常见的错误是直接暴露一个 `execute_sql(sql)` 工具，相当于把数据库账号交给了模型。模型偶尔生成的 SQL 可能包含全表扫描、删除语句，或者被提示词注入诱导去读敏感表。读场景我更愿意做成固定语义的窄工具：比如 `query_order_summary(biz_date)` 只接受一个日期，SQL 写死在代码里，最多返回有限行数。确实需要灵活查询时，也必须配只读账号、语句白名单或 SQL 解析器、超时和行数上限。

工具描述是提示词的一部分，要写清楚参数格式、数据范围和返回格式，别让模型猜。工具数量也不要贪多，每个工具的 schema 都会占用上下文，十几个含义相近的工具反而会让模型选错。涉及写入、删除、发消息这类有副作用的操作，不要只靠模型自觉，应在 Host 侧做人工确认或干脆不通过 MCP 暴露。

## Spring AI：复用 Spring 服务体系

Spring AI 1.0.0-M 系列已经提供了基于 MCP Java SDK 的 Server Starter，用注解定义工具、由自动配置注册到 MCP 服务端，对已有 Spring Boot 服务比较顺手。里程碑版本 API 变化较快，升级时记得看 release notes。简化配置如下，需要关闭启动 banner，并确保日志不写到标准输出：

```yaml
spring:
  main:
    banner-mode: off
  ai:
    mcp:
      server:
        name: ops-readonly-mcp
        version: 0.1.0
        type: SYNC
        stdio: true
```

工具方法用 `@Tool` 声明，参数校验和 SQL 全部自己控制。数据源最好指向只读账号，下面这个工具按业务日期做聚合，参数用预编译绑定，查询超时和行数都设了上限：

```java
@Service
public class ReadonlyQueryTools {
    private static final int MAX_ROWS = 100;
    private final JdbcTemplate jdbc;

    public ReadonlyQueryTools(JdbcTemplate jdbc) { this.jdbc = jdbc; }

    @Tool(name = "query_order_summary",
          description = "按业务日期统计各状态订单数和支付金额，只读，日期格式 yyyy-MM-dd")
    public String queryOrderSummary(
            @ToolParam(description = "业务日期，例如 2025-02-09") String bizDate) {
        if (bizDate == null || !bizDate.matches("\\d{4}-\\d{2}-\\d{2}")) {
            throw new IllegalArgumentException("bizDate 必须是 yyyy-MM-dd");
        }
        return jdbc.query("""
                SELECT status, COUNT(*) AS cnt,
                       COALESCE(SUM(amount), 0) AS total
                FROM dwd_order_detail
                WHERE dt = ? AND amount >= 0
                GROUP BY status
                ORDER BY cnt DESC
                LIMIT ?
                """,
                ps -> {
                    ps.setString(1, bizDate);
                    ps.setInt(2, MAX_ROWS);
                    ps.setQueryTimeout(5);
                },
                rs -> {
                    StringBuilder sb = new StringBuilder();
                    while (rs.next()) {
                        sb.append(rs.getString("status")).append(": ")
                          .append(rs.getLong("cnt")).append(" 单, ")
                          .append(rs.getBigDecimal("total")).append(" 元\n");
                    }
                    return sb.toString();
                });
    }
}
```

还需要一个 `ToolCallbackProvider` Bean 把工具对象注册进去，服务启动后由 MCP Starter 接管 stdio 通信。这里有两个容易忘的点：Spring Boot 默认日志走标准输出会污染 JSON-RPC 流，需要把 logback 的 ConsoleAppender target 改成 `System.err` 或写入文件；查询工具的异常不要直接把 SQL 和表结构堆栈返回给模型，记录到审计日志，给模型一句可读的失败原因即可。

## Go：轻量单文件工具服务

Go 侧可以用 `mark3labs/mcp-go`，注册工具和处理函数后直接 `ServeStdio`。下面用读取运维文档的工具演示几个安全细节：文件名白名单、符号链接解析后做目录边界检查、大小限制，以及用 `NewToolResultError` 把参数错误返回给模型自行修正。

```go
func main() {
    s := server.NewMCPServer("ops-readonly-mcp", "0.1.0")
    s.AddTool(mcp.NewTool("read_doc",
        mcp.WithDescription("读取运维文档目录内的 Markdown 文档"),
        mcp.WithString("name", mcp.Required(),
            mcp.Description("文件名，例如 deploy.md")),
    ), readDoc)
    if err := server.ServeStdio(s); err != nil {
        fmt.Fprintf(os.Stderr, "mcp server error: %v\n", err)
        os.Exit(1)
    }
}

func readDoc(ctx context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
    name, _ := req.Params.Arguments["name"].(string)
    if !validDocName(name) {
        return mcp.NewToolResultError("文件名只允许字母数字、下划线、短横线和 .md 后缀"), nil
    }
    root, _ := filepath.EvalSymlinks("/srv/agent-docs")
    full, err := filepath.EvalSymlinks(filepath.Join(root, name))
    if err != nil {
        return mcp.NewToolResultError("文件不存在"), nil
    }
    rel, err := filepath.Rel(root, full)
    if err != nil || strings.HasPrefix(rel, "..") {
        return mcp.NewToolResultError("路径越界"), nil
    }
    data, err := os.ReadFile(full)
    if err != nil {
        return mcp.NewToolResultError("读取失败"), nil
    }
    if len(data) > 64*1024 {
        return mcp.NewToolResultError("文档超过 64KB，请缩小范围"), nil
    }
    return mcp.NewToolResultText(string(data)), nil
}
```

注意 `filepath.Join` 本身不能防 `..`，先 Clean 再判断也不够，因为目录里可能存在指向外部的符号链接，所以这里先对根目录和目标路径都做了 `EvalSymlinks`，再比较相对路径。另外 Go 的 `fmt.Println` 同样会写标准输出，调试和审计日志必须走 `log` 包或显式写 `os.Stderr`，否则协议流立刻失效。

## 错误、权限与验证方式

MCP 里有两类错误，处理方式不同。参数不合法、文件不存在、查询无结果这类属于工具执行层面的问题，应该返回带 `isError` 的结果，让模型看到原因并调整下一次调用；JSON 格式错误、未知方法属于协议错误，应按 JSON-RPC 规范返回 error。把校验异常包装成协议错误会断开连接，把系统异常原样返回又可能泄露内部信息，所以处理函数里要统一收口。

权限上，stdio 模式下 Server 的边界基本就是操作系统用户的权限，Roots 只是约定而不是强制限制。除了代码里的校验，还应使用独立的低权限系统用户、只读数据库账号、只允许访问白名单目录，并设置查询超时和执行用户级资源限制。远程部署走 SSE 时，当时规范还没有统一的远程授权标准，生产环境通常在网关层加 token 校验、TLS 和网络隔离。

验证不要只靠手工在聊天界面点两下。可以用 MCP Inspector 观察消息，或者写一个小脚本按行发送 `initialize`、`tools/list`、`tools/call` 三个 JSON-RPC 请求，断言返回结构和错误分支。测试用例至少覆盖非法参数、路径穿越、空结果、超长输出和超时。至于选 Spring AI 还是 Go，我的判断是按服务归属选：已有 Java 服务体系就复用连接池、鉴权和监控；轻量本地工具用 Go 单二进制启动快、分发简单，但校验、审计和配置都得自己补齐。
