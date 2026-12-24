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

## 从补全到异步代理：四层能力与五步研发链路

### 四个演进层级的瓶颈转移

当前工程团队使用的编程工具大致分为四层，层级越高，瓶颈越从“写代码的速度”转移到“上下文准确度与验证成本”。

行内补全处在第一层，IDE 依据当前编辑文件给出片段建议，适合样板代码、DTO 转换与重复参数校验，人始终掌控结构与边界。带仓库索引的问答是第二层，能跨多文件检索调用链并解释遗留逻辑，产出物主要是排查线索。具备终端与编辑权限的 Agent 循环是第三层，模型自主规划步骤、改写多文件、运行编译与单测并按报错迭代，适合边界明确的中小需求。后台异步代理处在第四层，从 Issue 或任务单启动并在独立环境直接提 PR，人只在需求澄清与 Diff 评审时介入。

2024 年底提出的 MCP（Model Context Protocol）开始尝试用统一协议连接外部文档、Issue 系统与数据库，2025 年春季已经有不少 IDE 和终端 Agent 陆续接入。接入外部工具时要保持最小权限原则：只暴露只读查询或测试环境凭证，绝不能为了让 Agent“什么都能查”就把生产库写权限与发布令牌塞进配置。

### 五步可控研发工作流

想让 Agent 在多文件改动里不越界、不污染主工作区，必须把单次任务放进固定流程里运转，而不能在主分支上直接放手让它改：

```text
  [1. 任务拆分]           [2. 环境隔离]             [3. 规则约束]
  写明目标/允许目录   ---> git worktree 建分支  --->  加载 CLAUDE.md / .cursorrules
  与不变量范围             + 最小权限容器沙箱          限定命令、禁改区与重试上限
                                                           |
                                                           v
  [5. 人工 Diff 评审] <--- [4. 自动化门禁]     <---  Agent 编码与自测迭代
  聚焦边界/断言/依赖        拦截删改断言、迁移脚本     （超限停机，交出完整日志）
  确认后合入主干            密钥扫描 + 格式 + 单测
```

整条链路把“隔离”和“验证”前置到人工看代码之前。就算 Agent 跑偏改坏了一堆文件，直接删掉对应的 worktree 即可止损，主工作区和正在进行的其他任务毫发无损。

## 用 git worktree 与沙箱做环境隔离

### 多任务并行隔离与受限容器运行

在同一个本地仓库目录里既自己写代码又跑 Agent，极容易把未暂存改动、构建缓存和分支状态搅成一团。`git worktree` 允许同一份 `.git` 对象库同时检出多个互不干扰的工作目录，每个目录绑定独立分支，天然适合给每个 Agent 任务分配一块临时沙地。

更进一步，仓库里的 Issue 描述、第三方 README、日志样本甚至外部依赖脚本都可能暗藏提示注入，诱导 Agent 执行越权命令或外传本地环境变量。给 Agent 跑终端命令时，应当只挂载目标 worktree 目录，剥离宿主机 `~/.ssh`、`~/.aws` 等敏感目录，并在非编译拉包阶段用 `--network=none` 切断公网外连：

```bash
#!/usr/bin/env bash
set -euo pipefail

TASK_ID="${1:?usage: run-agent-sandbox.sh <task-id>}"
REPO_ROOT="$(git rev-parse --show-toplevel)"
WT_DIR="${REPO_ROOT}/../wt-${TASK_ID}"
BRANCH="agent/${TASK_ID}"

# 1. 从最新主干拉出独立 worktree 与任务分支
git fetch origin main
git worktree add -b "${BRANCH}" "${WT_DIR}" origin/main

# 2. 在非 root、无公网、只挂载任务目录的容器沙箱里运行构建与测试
docker run --rm -it \
  --user "$(id -u):$(id -g)" \
  --network=none \
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,size=512m \
  -v "${WT_DIR}:/workspace:rw" \
  -v "${HOME}/.m2/repository:/m2-cache:ro" \
  -w /workspace \
  registry.example.com/dev-sandbox:jdk17-2025.03 \
  bash -c "mvn -o -Dmaven.repo.local=/m2-cache test"
```

这里把本地 Maven 缓存以只读方式挂载进容器，搭配 `mvn -o` 离线模式，既保证了测试秒级启动，又彻底阻断 Agent 在沙箱里偷偷下载来路不明的依赖或把代码外发到公网。任务合并或放弃后，执行 `git worktree remove ../wt-${TASK_ID}` 与 `git branch -D agent/${TASK_ID}` 就能清理干净。

## 用规则文件收敛仓库上下文

### 精简且可执行的规则模板

Agent 翻车的一大诱因是读到了过时或互相打架的文档。相比在外部 Wiki 里堆砌几千字规范，在仓库根目录维护一份不超过百行的规则文件（按团队工具放在 `CLAUDE.md`、`.cursorrules` 或 `.github/copilot-instructions.md`，核心条款保持一致）更易维护，只写高频命令、目录边界、硬性不变量和明确禁区：

```markdown
# 仓库工程约束（供研发人员与编程 Agent 共用）

## 构建与快速验证命令
- 编译检查：./mvnw -q -o -DskipTests compile
- 定向单测：./mvnw -q -o test -Dtest=OrderQueryServiceTest
- 快速回归：make test-unit   # 单次执行耗时 < 90 秒

## 目录边界
- order-api/    : 对外 DTO 与接口契约，字段改名或删减须单独拆 PR
- order-core/   : 纯领域逻辑，禁止反向依赖 web 或持久化框架注解
- order-infra/  : 数据库映射与外部客户端适配

## 硬性不变量与禁改区域
- 金额计算统一使用 BigDecimal，禁止 float/double
- 禁止修改或删除已有单元测试的断言逻辑，仅允许补充新用例
- 禁止修改 db/migration/ 下已提交的历史版本 SQL 脚本
- 禁止触碰 deploy/prod/**、.env* 及任何密钥配置模板

## 迭代止损规则
- 同一测试连续失败超过 3 轮时停止修改，输出最后一次完整堆栈交由人工接管
```

规则文件要像 CI 配置一样纳入强制 Code Review。如果放任外部贡献或未审核改动直接改写规则文件，一条恶意指令就能被持久化进仓库，影响后续所有人的 Agent 会话。同时，快速单测是 Agent 自我纠错的前提：如果单测跑一轮要十分钟，模型在循环里几乎无法拿到有效反馈，只能靠猜。

### 长会话污染与上下文重置习惯

除了仓库静态规则，单次会话的生命周期管理同样影响产出质量。当 Agent 在同一个对话里连续经历五六轮报错、回退和试探后，上下文窗口里会堆满过时的堆栈、被放弃的中间方案与相互冲突的文件片段，模型越修越容易在局部打转，甚至把原本正常的邻近逻辑改坏。

更稳妥的节奏是把“发现问题”和“落地修复”拆成两个短会话：第一轮只让 Agent 跑复现、读日志并总结根因与改动方案，确认无误后结束当前会话，带着精炼后的结论和受限目录清单开启一个干净的新会话执行编码，并把连续失败重试上限卡在 3 轮以内。

## 自动化门禁与本地拦截实战

### 用脚本拦住“改绿测试”与越权改动

多轮自测循环里最危险的失败模式，是 Agent 为了让测试变绿去弱化或删掉原本的测试断言，或者顺手改动已经上线执行过的数据库迁移脚本。另外一种隐蔽失效是“永真新测试”：Agent 补了一批看似严谨的新用例，但断言写得过于宽松，哪怕回到改动前的旧代码也能顺利通过，根本测不出回归。

验证新测试是否有效，可以在合入前把新增测试文件暂存到旧基线上跑一遍，确认至少有一条用例如预期失败。至于拦截删改现有断言与历史迁移脚本，靠口头写在规则文件里只能起引导作用，必须在本地 `pre-commit` 钩子和 CI 里用硬规则守门：

```bash
#!/usr/bin/env bash
set -euo pipefail

# 1. 检查是否改动了已固化的数据库迁移脚本
if git diff --cached --name-only --diff-filter=MD | grep -qE '^db/migration/V[0-9]+__.*\.sql$'; then
  echo "[BLOCK] 检测到已提交的 db/migration 脚本被修改或删除，禁止提交"
  exit 1
fi

# 2. 检查现有测试文件是否被删除了断言语句（仅允许新增，不允许静默删减）
TEST_FILES="$(git diff --cached --name-only --diff-filter=M | grep -E 'src/test/.*Test\.java$' || true)"
if [ -n "${TEST_FILES}" ]; then
  REMOVED_ASSERTS="$(git diff --cached -U0 -- ${TEST_FILES} | grep -E '^-.*(assert[A-Z]|verify\()' || true)"
  if [ -n "${REMOVED_ASSERTS}" ]; then
    echo "[BLOCK] 检测到已有单元测试断言被删除或改写，请人工复核测试契约："
    echo "${REMOVED_ASSERTS}"
    exit 1
  fi
fi

# 3. 暂存区密钥扫描与代码格式校验
gitleaks protect --staged --no-banner --redact
./mvnw -q -o spotless:check

# 4. 运行快速单元测试，确保门禁全绿
./mvnw -q -o test
```

在本地示例仓库里模拟 Agent 为修复订单筛选报错、私自删掉旧断言并改动历史迁移脚本后的提交尝试，门禁脚本的拦截输出类似这样：

```text
$ git commit -m "feat: add status filter to order query"
[BLOCK] 检测到已提交的 db/migration 脚本被修改或删除，禁止提交
（撤回 db/migration 修改后再次尝试提交）

$ git commit -m "feat: add status filter to order query"
[BLOCK] 检测到已有单元测试断言被删除或改写，请人工复核测试契约：
-        assertEquals(OrderStatus.PAID, result.get(0).getStatus());
-        assertEquals(new BigDecimal("199.00"), result.get(0).getPayableAmount());
```

这道硬门禁把“Agent 偷偷改卷子交满分”的路径直接封死。如果业务需求确实变更、旧断言必须调整，由开发者显式把测试契约改动拆成独立提交并附上说明，审查者一眼就能聚焦到契约变化本身。

## 按改动风险划分人机分工与审查标准

### 不同风险等级的协作矩阵

团队在推广 Agent 工作流时，最容易走两个极端：要么一刀切禁止自动改代码，白白放弃效率；要么把核心资金与鉴权模块也全权托管，结果一次线上故障把信任彻底透支。按改动风险分层约定人机分工和门禁强度，执行起来清晰得多：

| 改动风险等级 | 典型研发任务 | 推荐工具层级 | 隔离与门禁要求 | 人工评审重点 |
| --- | --- | --- | --- | --- |
| 低风险 | DTO 样板、补充单测、API 文档同步、依赖小版本升级 | 补全 / 异步代理 | 独立分支 + 全量单测 + 密钥与格式扫描 | 新增测试是否在旧代码上失败、无多余文件改动 |
| 中风险 | 单模块新接口、已有功能增补筛选条件、明确根因的缺陷修复 | Agent 循环 | `git worktree` + 受限容器沙箱 + 断言保护门禁 | 边界输入、错误处理、资源关闭与外部依赖新增 |
| 高风险 | 跨模块重构、公共 DTO 演进、数据库表结构变更 | 仓库问答 + 局部 Agent | 先输出改造计划经人确认，拆分为多笔小 PR | 上下游序列化兼容性、回滚方案与迁移脚本幂等性 |
| 极高风险 | 认证鉴权、资金与库存状态机、线上发布与权限策略脚本 | 人手主导，仅辅助查资料与补用例 | 禁止自动提交与直接操作敏感目录 | 全行逐一推演状态机、并发竞态与安全威胁模型 |

### 团队落地与度量口径

审查 Agent 产出的 PR 时，应当像审查陌生外部贡献者的代码一样保持同等严格度。审查重心放在边界条件、并发语义、异常传播、资源释放与新增依赖核验上，不要被工整的代码排版和详尽的 PR 摘要分散注意力。提交者必须能解释每一处改动背后的原因，讲不清的改动一律打回重写。

衡量这套工作流是否真正有效，不能看“工具生成了多少行代码”或“采纳率多高”这种虚荣指标，而要盯住端到端需求交付周期、PR 返工轮次和上线后的变更失败率。把任务边界写小、把运行环境关进沙箱、把契约校验做成自动门禁，Agent 提速带来的红利才不会在代码审查和线上排障环节连本带利还回去。

## 参考文档

- [Martin Fowler — Exploring Generative AI](https://martinfowler.com/articles/exploring-gen-ai.html)
- [OWASP Top 10 for LLM Applications — LLM01: Prompt Injection](https://genai.owasp.org/llmrisk/llm01-prompt-injection/)
- [Git Documentation — git-worktree](https://git-scm.com/docs/git-worktree)
- [Google Engineering Practices — Small CLs](https://google.github.io/eng-practices/review/developer/small-cls.html)
- [MCP Specification 2024-11-05 — Architecture](https://modelcontextprotocol.io/specification/2024-11-05/architecture)
