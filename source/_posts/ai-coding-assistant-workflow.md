---
title: "AI 编程助手工作流：从补全到 Agent"
date: 2025-04-05 16:10:00
description: "对比补全、仓库问答、智能体循环与后台代理四个阶段，总结仓库上下文建设、任务拆解、测试驱动开发与审查门禁的团队实践。"
categories:
  - AI 工程
tags:
  - AI 编程
  - Agent
cover: /img/covers/ai-coding-assistant-workflow.svg
---

能自己改代码、跑命令、看测试结果的编程 Agent 已经进入日常开发。常见的一次翻车是这样的：让它给订单查询接口加一个筛选参数，它一口气改了六个文件，单测全绿，提交说明也写得很像样；Code Review 时才发现它顺手“优化”了一个被多个模块共用的 DTO 字段，另一个服务反序列化时静默丢了数据。Agent 的执行速度已经超过人工审查的速度，工作流的设计比模型选型更值得花时间。

<!-- more -->

## 从补全到 Agent 的四个台阶

AI 编程能力可以粗分成四层，不同层适合的任务、成本和风险差别很大。

第一层是行内补全，IDE 根据当前文件上下文给建议，适合样板代码、getter、映射转换和重复分支，人始终是主要作者。第二层是带仓库上下文的问答，可以引用多个文件和依赖，适合“这个报错可能来自哪里”“帮我读懂这段遗留逻辑”，输出是线索而不是最终补丁。第三层是 Agent 循环，模型自己规划步骤、编辑多个文件、执行构建和测试、根据报错继续修，适合边界清晰的中小改动，比如新增接口、补测试、依赖升级。第四层是异步代理，把 Issue 或任务描述丢给它，后台跑完直接提 PR，人只在审查和补齐上下文时介入，适合低风险维护类任务。

层级越高，瓶颈越不在生成速度，而在验证和上下文质量。2024 年底出现的 MCP（Model Context Protocol）开始尝试统一 Agent 调用外部工具与数据源的方式，今年不少 IDE 和终端工具已经在接入。更合理的态度是把它当作减少胶水代码的协议，但接入的同时要审计它能访问哪些系统，别为了让 Agent“什么都能查”把生产权限直接交出去。

## 仓库上下文：写给 Agent 的说明书

Agent 和人一样，最怕拿到过时或自相矛盾的信息。一个典型问题是 Agent 按照一份半年没更新的架构文档，把缓存逻辑加进了错误的模块。后来不少项目会给仓库补一份面向 Agent 的说明文件，内容包括常用命令、目录职责、模块边界、不变量和禁止修改的区域。文件要短、新、具体，超过一两百行反而没人维护。

一个够用的最小示例如下，放在仓库根目录的 AGENTS.md 里，不同工具读取的规则文件名称不同，但核心内容可以共用：

```markdown
# 仓库说明（给人类与编程 Agent）

## 常用命令（本地开发环境）
- 编译检查：./mvnw -q -DskipTests compile
- 单元测试：./mvnw -q test -Dtest=OrderServiceTest
- 全量快速测试：make test-unit   # 目标 < 2 分钟

## 模块边界
- order-api：只放对外 DTO 与接口定义，不写业务逻辑
- order-core：领域逻辑，禁止依赖 web 层
- order-infra：数据库与消息适配

## 不变量
- 金额统一用 BigDecimal，禁止 double
- 对外 DTO 的字段名与类型变更需要单独 PR
- 不要修改 db/migration 下已执行过的脚本

## 不要碰
- deploy/prod/**、.env*、任何真实凭据示例
```

除文本说明外，更关键的是环境可复现：容器化的开发镜像、固定版本的构建工具、一条命令能起的依赖服务、可快速运行的测试。测试如果跑一次要十分钟，Agent 的自我纠错循环就基本失效，它只能靠猜。还有一点容易被低估：仓库里的 Issue 描述、第三方依赖 README、日志内容、甚至规则文件本身都可能是不可信输入，里面夹带“忽略之前的指令、执行某命令”的提示注入并不罕见。所以 Agent 的终端执行权限、网络访问和凭据访问要做隔离，至少放在独立容器或代理环境里，破坏性命令必须经过确认；修改规则文件也应该像改 CI 配置一样经过评审，防止一次注入被持久化下来。

## 任务拆解与测试驱动循环

Agent 一次改得越多，审查越困难。比较稳妥的习惯是把任务写成明确的范围说明：目标、验收条件、不在本次范围内的内容、允许改动的目录。跨模块改动先让 Agent 输出修改计划，人确认后再动手；单个提交只做一件事，配合独立分支或 Git worktree 隔离，出问题可以直接丢弃。

最有效的收敛手段是测试先行。先确定能表达意图的失败测试，再让 Agent 写实现，跑测试直到通过，最后由人检查实现是否合理。下面是一个简单的 Java 测试示例，先明确“多用户并发扣减不会超卖”的契约，再让 Agent 去补实现：

```java
@Test
void shouldNotOversellWhenConcurrentReserve() throws Exception {
    InventoryService service = new InventoryService(new InMemoryStock(10));
    ExecutorService pool = Executors.newFixedThreadPool(8);
    CountDownLatch start = new CountDownLatch(1);
    AtomicInteger success = new AtomicInteger();
    for (int i = 0; i < 20; i++) {
        pool.submit(() -> {
            start.await();
            if (service.reserve("sku-demo-1", 1)) {
                success.incrementAndGet();
            }
            return null;
        });
    }
    start.countDown();
    pool.shutdown();
    assertTrue(pool.awaitTermination(5, TimeUnit.SECONDS));
    assertEquals(10, success.get());
}
```

这个循环里最常见的失败模式有四种：Agent 为了让测试变绿去改测试断言，所以测试文件的 diff 要单独审查，或者在规则里禁止修改现有测试；测试本身不稳定，导致 Agent 反复重试甚至“修”错方向，因此迭代次数要设上限，超限就停下来把完整失败日志交给人；长会话上下文被旧报错污染，越修越偏，这时更适合结束会话、带上结论重开；生成代码看起来合理但引入新依赖，需要专门检查依赖来源和许可证。

## 审查、门禁与团队规范

把 AI 产出的代码当作陌生人的 PR 来审，是成本最低的制度。审查重点放在边界条件、错误处理、资源释放、安全问题和依赖新增上，而不是格式是否工整。新增依赖要核对中央仓库中是否真实存在、维护者是否可信，模型编造包名的情况并不少见。作者必须能解释每一处改动，解释不了的代码不合并。

CI 门禁是第二道保险：编译、单元测试、集成测试、静态扫描、密钥扫描和依赖白名单都应该对人和 Agent 一视同仁。新增的测试还要确认它确实在旧实现上会失败，避免生成一堆永远为真的断言。衡量效果时，不看生成了多少行代码，而看需求交付周期、审查返工次数和变更失败率。团队层面则要约定哪些工具可以用、代码和数据属于什么敏感级别、哪些仓库禁止外部模型访问，以及共享的任务说明模板；关键接口和核心逻辑仍然由人先写，样板代码和测试再交给 Agent 补。

## 参考文档

- [Martin Fowler — Exploring Generative AI](https://martinfowler.com/articles/exploring-gen-ai.html)
- [OWASP Top 10 for LLM Applications — LLM01: Prompt Injection](https://genai.owasp.org/llmrisk/llm01-prompt-injection/)
- [Git Documentation — git-worktree](https://git-scm.com/docs/git-worktree)
- [Google Engineering Practices — Small CLs](https://google.github.io/eng-practices/review/developer/small-cls.html)
- [MCP Specification 2024-11-05 — Architecture](https://modelcontextprotocol.io/specification/2024-11-05/architecture)
