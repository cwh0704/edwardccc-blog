---
title: "代码评审与工程规范：风险分级与自动化落地"
date: 2026-11-13 18:44:00
description: "从风险分级、评审清单、自动化门禁和 AI 辅助代码的核验入手，讨论高级工程师如何做有价值的代码评审，并把个人经验沉淀为能落地的团队工程规范。"
categories:
  - 工程实践
tags:
  - Code Review
  - 工程规范
cover: /img/covers/code-review-engineering-standards.svg
---

评审流于形式时有几个典型信号：单个 PR 动辄数百上千行、评审几分钟就点通过、评论集中在格式和命名。线上缺陷复盘里也常看到两类遗漏：并发路径漏掉了失败分支，日志里打印了完整手机号。这类问题通常与技术能力无关，更多是评审注意力没有放在风险上。

编码助手普及之后，PR 数量进一步上升，很多变更看起来工整、测试齐全，隐藏的问题却更不容易靠扫一眼发现。高级工程师的评审重点，已经从挑语法毛病转向风险排序、证据核验，以及把规范固化到工具里。

<!-- more -->

## 评审要回答的三个问题

评审时先回答三个问题：这个改动可能以什么方式出错；出了问题影响谁、怎么发现、怎么回滚；作者提供了哪些验证证据。在此基础上，把变更分成风险等级。

低风险变更包括文档、测试补充、配置默认值调整、纯重命名，可以快速看，重点是别误改行为。中风险是普通业务逻辑、接口字段扩展、性能优化，重点看边界、兼容性和测试覆盖。高风险包括鉴权、支付类计算、数据迁移、并发与线程池、发布脚本、基础设施配置，需要领域 owner 参与，要求说明回滚路径，必要时安排结对评审。

评审之前，作者的责任同样重要：PR 描述要写清背景、变更范围、风险点、验证方式和回滚方案；大的重构和功能改动拆开提交；涉及数据库变更要给出向前兼容和回填步骤。一个两千行的 PR 如果描述只有“fix bug”，评审质量基本无法保证。控制 PR 大小本身就是提高评审质量的手段，几百行以内最容易得到认真阅读，超过一千行时评审人往往会跳过细节。

评审清单可以覆盖这些方面：正确性与边界（空值、溢出、时区、重试幂等）、接口和数据结构兼容性、失败模式（超时、部分失败、取消、资源释放）、可观测性（关键指标、日志是否含敏感信息、链路上下文）、安全（每个新接口的鉴权、注入、反序列化、外发请求）、测试是否真的断言了行为、性能上是否有无界集合或 N+1 查询。对于不构成风险的个人偏好，最多标成建议，不阻塞合并。

## 规范尽量写进工具

团队规范最容易失败的形式，是写一份很长的 Wiki，然后没人看。能执行的规范应该尽量前移到工具：代码格式交给 formatter，静态问题交给 linter，依赖漏洞和密钥泄漏交给扫描，PR 结构交给模板，架构约束交给自动化检查。

一个简化的 CI 门禁配置，提交 PR 时自动执行格式检查、测试、依赖和密钥扫描：

```yaml
name: pr-check
on: [pull_request]
permissions:
  contents: read
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: '21'
          cache: maven
      - name: Format and lint
        run: ./mvnw -q spotless:check checkstyle:check
      - name: Unit and integration tests
        run: ./mvnw -q verify
      - name: Dependency scan
        uses: aquasecurity/trivy-action@0.28.0
        with:
          scan-type: fs
          scan-ref: .
          severity: HIGH,CRITICAL
          exit-code: '1'
      - name: Secret scan
        run: |
          curl -sSfL https://github.com/gitleaks/gitleaks/releases/download/v8.24.2/gitleaks_8.24.2_linux_x64.tar.gz \
            | tar -xz -C "$RUNNER_TEMP" gitleaks
          "$RUNNER_TEMP/gitleaks" dir --exit-code 1 .
```

门禁要快而稳定：跑一轮要半小时的检查会被绕过或重跑，flaky test 要单独治理，不能靠“再点一次通过”混过去。密钥扫描用 `gitleaks dir`（旧版的 `detect --no-git` 已不推荐），如果涉及历史提交还得走 `gitleaks git` 扫描提交范围。PR 模板则提醒作者补充评审需要、但工具判断不了的信息：

```markdown
## 变更说明
- 背景与目标：
- 风险等级：低 / 中 / 高
- 是否包含数据库或配置变更：是 / 否（如是，附回滚步骤）
- 验证方式：单测 / 集成测试 / 本地或预发结果
- 可观测性：新增指标、日志或告警
```

评审评论本身也有规范。可以用标签标明严重程度：`[blocker]` 表示必须修改，`[suggestion]` 表示建议但不阻塞，`[question]` 表示需要解释，`[nit]` 表示可有可无的小问题。评论要指出具体风险和可行方向，少写一句“这样写不好”；对写得好的地方也明确说出来，能显著改善评审氛围。

示例里的线程池代码在评审时经常被放过，下游变慢时就会出问题：

```java
// 变更前：Executors.newFixedThreadPool(8) 内部使用无界队列，
// 下游变慢时任务持续堆积，最终内存上涨、请求全部超时。
ExecutorService pool = new ThreadPoolExecutor(
    8, 16, 60, TimeUnit.SECONDS,
    new LinkedBlockingQueue<>(2000),            // 有界队列，满后触发拒绝
    new ThreadFactoryBuilder().setNameFormat("remote-query-%d").build(), // Guava
    new ThreadPoolExecutor.CallerRunsPolicy()   // 背压：让调用线程慢下来
);
```

队列容量要按单任务内存占用和可接受排队时间估算，不能随手填一个 2000；`CallerRunsPolicy` 在池已关闭时会静默丢弃任务，如果要求不丢任务，需要在拒绝策略里记录指标或显式失败；最好同时监控活跃线程数、队列长度和拒绝次数。这类评论能起作用的地方，是把一次具体问题和一类故障模式连起来。如果同类问题反复出现，就不该只在评审里提醒，应该沉淀成团队规范或公共组件，让默认实现就是安全的。

## AI 时代的评审：作者变了，底线没变

编码助手让生成代码的成本骤降，但代码的责任人仍然是提交 PR 的人。评审 AI 参与生成的变更时，有几处要多看。

模型可能编造方法名或版本，需以编译和集成测试为准，不能只看代码像不像。测试是否有效也要抽查：有些测试只是复制了实现逻辑，或者把 mock 配得让测试必然通过，需要检查断言是否针对行为，必要时用变异测试抽查。为一个简单需求引入一整套库，可能带来许可证、体积和维护问题。

鉴权、数据导出、日志内容要人工重点复核，防止上下文里混入敏感信息或被提示注入引导。助手倾向于重新发明，要确认没有绕开现有公共组件和错误处理约定。

AI 也可以用在评审端：自动总结变更、标记潜在问题和测试缺口。但机器评论必须控制误报率，否则很快会被所有人忽略；高风险变更不能只靠机器人批准，最终审批仍需具备上下文的工程师。另外，仓库里的文件和提交信息都可能成为编码助手的输入，CI 权限、分支保护、依赖来源校验和密钥管理都要按新威胁模型重新检查。高风险目录用 `CODEOWNERS` 绑定领域 owner，并让分支保护强制要求 code owner 评审：

```text
# 高风险路径必须由领域 owner 评审
/payments/                @org/payments-team
/src/main/java/**/auth/   @org/security-team
```

## 规范怎么定，怎么维护

规范很难一次写成，有效的规则大多从真实问题中长出来。比较有效的做法是：

1. 从事故和线上缺陷反推规则，每条硬性规范尽量能对应到具体风险，规则总数控制在团队能记住的范围内。
2. 把规则分成“必须执行”和“强烈建议”，前者尽量自动化，后者在评审中讨论，不用低优先级问题阻塞合并。
3. 建立轻量的架构决策记录，重要规范变更走讨论，不要某个人在群里通知就改。
4. 关注过程指标：评审等待时间、PR 大小分布、回滚率、泄漏缺陷数，少看评论数量；避免用评审活动量考核工程师。
5. 定期回顾规范：过时的及时删除，工具升级后能自动解决的从人工清单里拿掉。

评审的边界也很重要。评审不是教学基本语法的场所，也不是审稿人证明自己更聪明的地方。单点专家成为瓶颈时，要培养第二评审人、轮换负责人；低风险变更可以通过合并后审查或自动化来提速；跨团队的大改动要先写设计文档，别在 PR 里争论方向。

代码评审是团队对自己变更风险的最后一道人工防线。好的工程规范让常见问题在提交前被工具挡住，评审人把有限的时间花在需要判断的地方；好的评审文化也让作者愿意尽早暴露问题，不用等 PR 变成既成事实。

## 参考文档

- [Google Engineering Practices — The Standard of Code Review](https://google.github.io/eng-practices/review/reviewer/standard.html)
- [Google Engineering Practices — What to look for in a code review](https://google.github.io/eng-practices/review/reviewer/looking-for.html)
- [Google Engineering Practices — Writing good CL descriptions](https://google.github.io/eng-practices/review/developer/cl-descriptions.html)
- [GitHub Docs — Reviewing proposed changes in a pull request](https://docs.github.com/en/pull-requests/how-tos/review-pull-requests/reviewing-proposed-changes-in-a-pull-request)
- [Martin Fowler — Pull Request](https://martinfowler.com/bliki/PullRequest.html)
