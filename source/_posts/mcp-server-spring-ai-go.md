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

上一篇梳理了 MCP 的协议结构，这次动手写两个真正能用的 Server。常见需求有两类：内部运维助手需要按日期查询订单汇总，也需要读取运维文档；已有数据服务是 Spring Boot 写的，日常小工具则更适合用 Go 编成单文件二进制分发。示例跑起来只是起点，重点在把工具暴露得足够窄、参数校验足够严、权限边界足够清楚，避免模型拿着一个万能工具在系统里乱跑。

<!-- more -->

## 工具设计：窄接口比万能接口安全

最常见的错误是直接暴露一个 `execute_sql(sql)` 工具，相当于把数据库账号交给了模型。模型偶尔生成的 SQL 可能包含全表扫描、删除语句，或者被提示词注入诱导去读敏感表。读场景更稳妥的做法是固定语义的窄工具：比如 `query_order_summary(biz_date)` 只接受一个日期，SQL 写死在代码里，最多返回有限行数。确实需要灵活查询时，也必须配只读账号、语句白名单或 SQL 解析器、超时和行数上限。

工具描述是提示词的一部分，要写清楚参数格式、数据范围和返回格式，别让模型猜。工具数量也不要贪多，每个工具的 schema 都会占用上下文，十几个含义相近的工具反而会让模型选错。涉及写入、删除、发消息这类有副作用的操作，不要只靠模型自觉，应在 Host 侧做人工确认或干脆不通过 MCP 暴露。工具返回同样要限长，日志和查询结果动辄几千行，直接塞回上下文既浪费 token，也会埋掉关键信息。

## Spring AI：复用 Spring 服务体系

Spring AI 1.0.0（`1.0.0-SNAPSHOT` 里程碑预览期）基于 MCP Java SDK 提供了 Server Starter（`spring-ai-mcp-server-spring-boot-starter`），用注解定义工具、由自动配置注册到 MCP 服务端，对已有 Spring Boot 服务比较顺手。里程碑版本 API 变化较快，升级时记得看 release notes。配置里要关闭启动 banner，并确保日志不写到标准输出：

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

`stdio` 默认为 `false`，`type` 默认就是 `SYNC`，写出来只是为了明确意图。工具方法用 `@Tool` 声明，参数用 `@ToolParam` 补充说明（预览期由 Spring AI 基于 MCP Java SDK 封装为工具回调），两者都在 `org.springframework.ai.tool.annotation` 包下。数据源最好指向只读账号。这个工具按业务日期做聚合，参数用预编译绑定，查询超时和行数都设了上限：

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

还要声明一个 `ToolCallbackProvider` Bean，把工具对象转换成 MCP Starter 能识别的回调，例如 `ToolCallbackProvider.from(ToolCallbacks.from(tools))`；自动配置会收集容器里的 `ToolCallback` 与 `ToolCallbackProvider`，按名字去重后注册。这里有几个容易忘的点：Spring Boot 默认日志走标准输出，会污染 JSON-RPC 流，需要把 logback 的 ConsoleAppender target 改成 `System.err` 或写入文件；工具方法里的数据访问异常不要直接把 SQL 和表结构堆栈返回给模型，在方法内捕获并记录审计日志，只给模型一句可读的失败原因。

## Go：编译成单文件的小服务

Go 侧可以用 `mark3labs/mcp-go`，注册工具和处理函数后直接 `ServeStdio`。读取运维文档的工具正好演示几个安全细节：文件名白名单、符号链接解析后做目录边界检查、只读取普通文件、大小限制，以及用 `NewToolResultError` 把参数错误返回给模型自行修正。

```go
var docName = regexp.MustCompile(`^[A-Za-z0-9_-]{1,60}\.md$`)

func validDocName(name string) bool { return docName.MatchString(name) }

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
    name, ok := req.Params.Arguments["name"].(string)
    if !ok || !validDocName(name) {
        return mcp.NewToolResultError("name 必须是字母数字、下划线或短横线组成的 .md 文件名"), nil
    }
    root, err := filepath.EvalSymlinks("/srv/agent-docs")
    if err != nil {
        return mcp.NewToolResultError("文档根目录不可用"), nil
    }
    full, err := filepath.EvalSymlinks(filepath.Join(root, name))
    if err != nil {
        return mcp.NewToolResultError("文件不存在"), nil
    }
    rel, err := filepath.Rel(root, full)
    if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
        return mcp.NewToolResultError("路径越界"), nil
    }
    const maxDocBytes = 64 * 1024
    info, err := os.Stat(full)
    if err != nil || !info.Mode().IsRegular() {
        return mcp.NewToolResultError("只能读取普通文件"), nil
    }
    if info.Size() > maxDocBytes {
        return mcp.NewToolResultError("文档超过 64KB，请缩小范围"), nil
    }
    f, err := os.Open(full)
    if err != nil {
        return mcp.NewToolResultError("读取失败"), nil
    }
    defer f.Close()
    data, err := io.ReadAll(io.LimitReader(f, maxDocBytes+1))
    if err != nil {
        return mcp.NewToolResultError("读取失败"), nil
    }
    if len(data) > maxDocBytes {
        return mcp.NewToolResultError("文档超过 64KB，请缩小范围"), nil
    }
    return mcp.NewToolResultText(string(data)), nil
}
```

注意 `filepath.Join` 本身不能防 `..`，先 Clean 再判断也不够，因为目录里可能存在指向外部的符号链接，所以这里先对根目录和目标路径都做了 `EvalSymlinks`，再比较相对路径。路径检查与真正打开文件之间仍有时间窗，安全要求更高的场景可以用 `openat` 系列系统调用在打开时校验；另外 Go 的 `fmt.Println` 同样会写标准输出，调试和审计日志必须走 `log` 包或显式写 `os.Stderr`，否则协议流立刻失效。

## 工具错误、协议错误与权限

MCP 里有两类错误，处理方式不同。参数不合法、文件不存在、查询无结果这类属于工具执行层面的问题，应该返回带 `isError` 的结果，让模型看到原因并调整下一次调用；JSON 解析失败、未知方法、请求结构不合法属于协议错误，应按 JSON-RPC 规范分别返回 `-32700`、`-32601`、`-32602` 之类的 error。把校验异常包装成协议错误会断开连接，把系统异常原样返回又可能泄露内部信息，所以处理函数里要统一收口。

权限上，stdio 模式下 Server 的边界基本就是操作系统用户的权限，Roots 只是约定而不是强制限制。除了代码里的校验，还应使用独立的低权限系统用户、只读数据库账号、只允许访问白名单目录，并设置查询超时和执行用户级资源限制。远程部署走 SSE 时，当前规范还没有统一的远程授权标准，生产环境通常在网关层加 token 校验、TLS 和网络隔离。

验证不要只靠手工在聊天界面点两下。可以用 MCP Inspector 观察消息，或者写一个小脚本按行发送 `initialize`、`tools/list`、`tools/call` 三个 JSON-RPC 请求，断言返回结构和错误分支。测试用例至少覆盖非法参数、路径穿越、空结果、超长输出和超时。至于选 Spring AI 还是 Go，判断标准是按服务归属选：已有 Java 服务体系就复用连接池、鉴权和监控；轻量本地工具用 Go 单二进制启动快、分发简单，但校验、审计和配置都得自己补齐。

## 参考文档

- [MCP Specification 2024-11-05 — Tools](https://modelcontextprotocol.io/specification/2024-11-05/server/tools)
- [MCP Specification 2024-11-05 — Transports](https://modelcontextprotocol.io/specification/2024-11-05/basic/transports)
- [MCP Docs — Build an MCP Server](https://modelcontextprotocol.io/docs/2024-11-05/develop/build-server)
- [Spring AI Reference — MCP Server Boot Starter](https://docs.spring.io/spring-ai/reference/api/mcp/mcp-server-boot-starter-docs.html)
- [mcp-go server package documentation](https://pkg.go.dev/github.com/mark3labs/mcp-go/server)
