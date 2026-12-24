---
title: "Git 分支与合并：团队协作里的常用命令"
date: 2017-12-15 22:54:00
description: "围绕团队日常协作整理 feature 分支、merge、rebase、cherry-pick 与冲突处理的正确用法，重点说明哪些历史可以改、哪些命令会丢提交，以及发版和热修复时的分支流程。"
categories:
  - 工程实践
tags:
  - Git
  - 协作
cover: /img/covers/git-branch-merge-notes.svg
---

在共享分支上执行 `git rebase` 再 `git push -f`，是团队协作里破坏性最大的操作之一：其他人下次 pull 会看到一串重复提交，合并时到处冲突，还得逐个确认谁覆盖了谁。Git 命令本身不难，难的是分清哪些历史属于自己可以改写，哪些已经共享出去就不能动。分支约定、merge 与 rebase 的选择、冲突处理、出错后的恢复，这些场景几乎每天都会碰到。

<!-- more -->

## Git 对象模型与分支模型

### 提交图与分支指针的结构

理解分支和合并之前，先看 Git 内部怎么存放历史。Git 仓库的核心是四类不可变对象：blob 保存文件内容，tree 保存目录结构，commit 记录树对象哈希、父提交哈希、作者和提交说明，annotated tag 指向某个具体提交。每个提交通过父指针向上串联，整条历史构成一张有向无环图（DAG）。

分支在 Git 里没有独立目录，只是 `.git/refs/heads/` 下的一个纯文本文件，里面存着 40 位十六进制 SHA-1 哈希；`HEAD` 则指向当前所在分支的引用。新建分支或切换分支只改指针，不复制文件，开销极低。正因每次提交的哈希都由内容、父哈希与时间戳共同算出，只要改动祖先提交的任何信息，后续整条链的哈希都会跟着重算。

### 共享分支约定与日常切分支

团队里常见做法是保留两条长期分支：`master` 对应线上可发布状态，`develop` 集成下一次发布的功能；需求从 `develop` 切出 `feature/xxx`，线上故障从 `master` 或发布分支切 `hotfix/xxx`，发版时打 tag。小团队也可以精简为 `master` 加短期功能分支，发布前拉 `release/x.y` 冻结回归。

无论选哪种分支模型，底线规则一致：`master`、`develop` 这类共享分支禁止强推改写历史；功能分支尽量短命，合入后及时清理；发布包只从带 tag 的提交构建。

提交说明要让人一眼看出变更意图。主题行简明交代目的，正文解释背景和取舍，不必在文案里重复罗列文件名。一次提交尽量只做一件事，避免把重构、格式化和业务逻辑混在同一笔里，后续需要 cherry-pick 或 revert 时才好精确摘取。日常切出功能分支前，先用快进模式同步主干：

```bash
git checkout develop
git pull --ff-only origin develop
git checkout -b feature/order-export
```

`git pull --ff-only` 在本地误提交导致分叉时会直接报错退出，比静默生成一个合并提交更容易暴露历史偏离。功能合入后，用 `git branch --merged` 检查哪些分支已经并入当前主干，再用 `git branch -d feature/order-export` 删除本地分支，避免陈旧分支堆积。

## merge 与 rebase 的提交图演变

### fast-forward、`--no-ff` 与三方合并

执行 `git merge` 时，Git 先寻找两条分支的共同祖先（`merge-base`）。如果目标分支自共同祖先之后没有任何新提交，Git 默认只把指针向前快进（fast-forward），不生成新的合并提交，历史图上也看不出曾存在过功能分支。想保留“某功能在某时刻并入”的拓扑痕迹，需要显式加上 `--no-ff`。

当目标分支和功能分支在 `merge-base` 之后各自都有新提交时，Git 会以 `merge-base`、当前分支末端、待合入分支末端做三方合并，生成带有两个父指针的合并提交。`git rebase` 走的是另一条路：它把功能分支上的提交逐个摘成补丁，在目标分支最新提交之上重新应用，生成一批全新哈希的提交，并把原分支指针移到新链末端。

```text
初始分叉（C2 为共同祖先 merge-base）：
      C1 --- C2 --- C5          (develop)
               \
                C3 --- C4       (feature/order-export)

1) develop 上执行 git merge feature/order-export（三方合并）：
      C1 --- C2 --- C5 --- M    (develop，M 有两个父提交 C5 与 C4)
               \         /
                C3 --- C4       (feature/order-export)

2) 若无 C5，git merge --ff-only 只移动指针；git merge --no-ff 强制产生 M：
      ff-only: C1 --- C2 --- C3 --- C4     (develop, feature/order-export)
      --no-ff: C1 --- C2 --------- M       (develop)
                        \         /
                         C3 --- C4         (feature/order-export)

3) feature 上执行 git rebase develop（变基重放，生成全新哈希 C3'、C4'）：
      C1 --- C2 --- C5                     (develop)
                      \
                       C3' --- C4'         (feature/order-export)
```

从提交图可以看出，merge 忠实保留分支分叉与合并时刻，适合共享集成；rebase 把分叉拉直，读 `git log` 时更清爽，代价是重算了提交哈希。

### rebase 整理、强推保护与策略对比

rebase 最适合整理尚未共享的个人提交。例如开发完成后，用 `git rebase -i HEAD~3` 把“修拼写”“补单测”压成一两笔语义清晰的提交，或在个人功能分支上拉齐 `origin/develop` 的最新进度。边界规则只有一条：绝对不要对已经推送并被他人拉取的分支做 rebase。一旦改写公共提交的哈希，其他人的本地历史里仍留着旧哈希，再次合并时 Git 会把同一批改动识别为不同提交，引发重复记录和连环冲突。

```bash
# 功能开发期间拉齐主干：仅在个人分支上变基
git fetch origin
git rebase origin/develop

# 推送改写后的个人分支：使用租约保护，拒绝覆盖他人提交
git push --force-with-lease origin feature/order-export

# 合回 develop 时保留功能分支的合并记录
git checkout develop
git merge --no-ff feature/order-export
```

`git push --force-with-lease` 会先比对远端引用是否与本地上次 `fetch` 看到的哈希一致，若远端已被他人推进就直接拒绝推送，比裸 `git push --force` 安全得多。合并策略的取舍可以按场景对照选择：

| 操作方式 | 提交图形状 | 是否改写哈希 | 回滚粒度 | 适用场景 |
| --- | --- | --- | --- | --- |
| `merge --ff-only` | 线性无合并节点 | 否 | 单笔提交 | 本地同步远端、个人分支无分叉快进 |
| `merge --no-ff` | 保留分叉与合并节点 | 否 | 可一次性 `revert -m 1` | 功能分支合入 `develop`/`master` |
| `merge --squash` | 单笔新提交 | 生成新提交 | 整功能单笔回滚 | 功能分支提交零碎、只需保留最终结果 |
| `rebase` | 线性拉直 | 是 | 单笔提交 | 个人分支拉齐主干、提审前整理本地提交 |

`merge --squash` 把整条功能分支压缩成工作区改动，再由人工补一条完整提交说明，适合提交记录很乱的临时分支，代价是丢失中间演进细节，且源分支不会被 Git 识别为已合并，清理时需用 `git branch -D`。

## 冲突拆解、diff3 视图与 cherry-pick

### 用 diff3 看清共同祖先

合并或变基碰到同一区域被双方修改时，Git 会暂停操作并在文件里写入冲突标记，`git status` 会列出处于 `both modified` 状态的文件。默认的两方标记只展示当前分支和传入分支的内容，经常看不出某行代码是被一方删掉还是被另一方新增。在本地开启 `diff3` 样式后，Git 会把共同祖先（`merge-base`）的原版内容一并贴在中间，判断意图容易得多：

```bash
git config --global merge.conflictstyle diff3
```

在本地合并 `feature/order-export` 与 `develop` 时，同一方法被双方改动后，文件里会出现三段式冲突块：

```java
<<<<<<< HEAD
    public ExportResult exportOrders(ExportQuery query) {
        query.validateDateRange(31);
        return exporter.writeCsv(query, Charset.forName("UTF-8"));
    }
||||||| merged common ancestors
    public ExportResult exportOrders(ExportQuery query) {
        return exporter.writeCsv(query);
    }
=======
    public ExportResult exportOrders(ExportQuery query) {
        query.setMaxRows(50000);
        return exporter.writeCsv(query);
    }
>>>>>>> feature/order-export
```

有了中间的 `merged common ancestors` 区块，就能一眼确认：共同祖先原本既没有日期校验也没有行数上限，当前分支补了 31 天校验和编码参数，功能分支补了 5 万行上限，两者并不互斥，应该同时保留。

手工编辑并删掉所有冲突标记后，执行 `git add` 标记已解决；merge 状态下运行 `git commit`（或 `git merge --continue`），rebase 状态下运行 `git rebase --continue`。想放弃本次操作回到冲突前状态，分别执行 `git merge --abort` 或 `git rebase --abort`。

需要整文件偏向某一方时，可以用 `git checkout --ours <file>` 或 `--theirs`，但两个参数在 merge 和 rebase 里的指代恰好相反：merge 时 `ours` 是当前所在分支，`theirs` 是待合入分支。

rebase 时 Git 会先切到目标分支基线再逐笔重放提交，所以 `ours` 变成了目标分支，`theirs` 才是当前功能分支正在重放的那笔提交。拿不准时，先用 `git diff --ours` 与 `git diff --theirs` 对照再选。

### 用 git rerere 复用重复冲突解法

维护长期发布分支，或者每天把功能分支往主干反复变基时，同一处冲突可能被逼着解好几遍。Git 内置了 `rerere`（Reuse Recorded Resolution）机制，开启后会在 `.git/rr-cache` 下记录冲突前的指纹与人工解决后的补丁。下次再遇到一模一样的冲突上下文，Git 会自动套用上次的解法，只需核对 `git diff` 并 `git add` 即可：

```bash
# 全局开启冲突解法记忆，自动更新缓存
git config --global rerere.enabled true

# 遇到复用冲突时，查看本次自动应用的变更再确认暂存
git rerere status
git rerere diff
```

`rerere` 默认不会自动 `git add`，特意留出人工复核的窗口。万一上次解错了不想继续复用，可以用 `git rerere forget <path>` 清掉该文件的缓存记录，重新手工解决。

### cherry-pick 的适用边界

线上热修复往往要在主干和多个发布分支同步生效，这时用 `cherry-pick` 把单笔修复提交摘过去最直接：

```bash
# 假设热修复提交 a1b2c3d 已在 master 验证通过
git checkout release/1.4
git cherry-pick -x a1b2c3d    # -x 在提交说明末尾追加来源提交哈希
# 若发生冲突，手工编辑后继续或放弃：
git add src/main/java/com/example/order/OrderExportService.java
git cherry-pick --continue    # 放弃则用 git cherry-pick --abort
```

`cherry-pick` 做的是提取该提交相对其父提交的 diff，在当前分支重新生成一笔新提交，并不会复用原提交对象。如果之后两个分支再次互相合并，同一改动可能触发重复变更或冲突，`-x` 留下的 `cherry picked from commit ...` 线索能帮排查者快速辨认来源。它适合摘取一两笔独立热修复，不适合把整条功能分支逐笔搬运，大块功能仍然应该通过分支合并流转。

## 故障恢复与二分定位回归

### reset、revert、stash 与 reflog 救回现场

撤销本地改动前，先分清 `git reset` 三种模式影响的范围：`--soft` 只回退 `HEAD` 指针，改动留在暂存区；`--mixed`（默认）同时重置暂存区，改动留在工作区；`--hard` 连工作区文件一并覆盖，未提交的改动会彻底丢失。已经推到共享分支的提交禁止 `reset` 后强推，应该用 `git revert <sha>` 追加一笔反向提交；若要回滚的是一笔双父合并提交，必须用 `-m 1` 指定保留哪一侧主线（通常 `1` 表示合并前所在的当前分支）。

临时切分支又不想提交半成品时，用 `git stash save -u "wip: export csv"`（`-u` 把未跟踪的新文件一起暂存）。恢复时如果 `git stash pop` 触发冲突，Git 不会删除对应的 stash 记录，解完冲突并提交后，需要手动 `git stash drop` 清理。

只要提交曾进入过本地对象库，即便误执行 `git reset --hard` 或误删未合并分支，对象在 GC 过期前（默认至少 30 天）依然躺着，靠 `git reflog` 就能找回。在本地实验仓库模拟误回退两笔提交后的恢复过程，终端输出类似这样：

```text
$ git log --oneline -n 4
8f3c91a (HEAD -> feature/order-export) Add CSV UTF-8 BOM option
4d91b02 Limit max export rows to 50000
e72a4c1 Validate 31-day query range
9b10d44 Base order export endpoint

$ git reset --hard HEAD~2
HEAD is now at e72a4c1 Validate 31-day query range

$ git reflog -n 5
e72a4c1 (HEAD -> feature/order-export) HEAD@{0}: reset: moving to HEAD~2
8f3c91a HEAD@{1}: commit: Add CSV UTF-8 BOM option
4d91b02 HEAD@{2}: commit: Limit max export rows to 50000
e72a4c1 HEAD@{3}: commit: Validate 31-day query range
9b10d44 HEAD@{4}: checkout: moving from develop to feature/order-export

$ git checkout -b rescue/order-export 8f3c91a
Switched to a new branch 'rescue/order-export'
```

先从 `8f3c91a` 拉出救援分支确认代码完整，再决定把原分支重置回来还是合并，比直接再跑一次 `reset --hard` 稳妥得多。

### 用 git bisect 二分定位回归提交

版本回归时如果跨越了几十笔提交，肉眼翻 `git log` 效率很低。`git bisect` 会在已知正常的旧提交（good）和已出错的新提交（bad）之间做二分查找，64 笔提交只需验证 6 次就能定位到引入问题的那一笔。如果项目已有可复现故障的单元测试，可以直接用 `git bisect run` 自动跑完整个二分过程：脚本返回退出码 `0` 表示当前提交正常，返回 `1` 到 `127`（除 `125` 外）表示异常，返回 `125` 表示该提交编译不过、让 Git 跳过并改测相邻提交。

在本地示例仓库中对 16 笔提交执行自动二分定位单测失败，一次终端复现记录：

```text
$ git bisect start HEAD v1.3.0
Bisecting: 8 revisions left to test after this (roughly 3 steps)
[c91e30a] Refactor CSV column formatter

$ git bisect run ./mvnw -q test -Dtest=OrderExportTest
running ./mvnw -q test -Dtest=OrderExportTest
Bisecting: 4 revisions left to test after this (roughly 2 steps)
[71a0e4b] Cache export header template
running ./mvnw -q test -Dtest=OrderExportTest
Bisecting: 2 revisions left to test after this (roughly 1 step)
[3b5f81d] Reuse StringBuilder across export rows
running ./mvnw -q test -Dtest=OrderExportTest
Bisecting: 0 revisions left to test after this (roughly 1 step)
[6e42c90] Switch date parser to shared SimpleDateFormat
running ./mvnw -q test -Dtest=OrderExportTest
6e42c908b21a7d3f9c4e1028a5f6c7b8e9d0a1b2 is the first bad commit
commit 6e42c908b21a7d3f9c4e1028a5f6c7b8e9d0a1b2
Author: dev <dev@example.com>
Date:   Thu Dec 14 15:18:22 2017 +0800

    Switch date parser to shared SimpleDateFormat

:040000 040000 9a1c... 4f8e... M	src

$ git bisect reset
Previous HEAD position was 6e42c90 Switch date parser to shared SimpleDateFormat
Switched to branch 'develop'
```

定位完成后务必执行 `git bisect reset`，把 `HEAD` 从分离头指针状态切回原分支。如果某笔历史提交依赖旧配置文件导致环境跑不起来，可以把判断逻辑包进一个小 shell 脚本，编译失败时返回 `125`，单测失败时返回 `1`，交给 `git bisect run ./check.sh` 自动完成。

### 用分支保护兜底团队协作

判断一条 Git 命令能不能执行，标准很单纯：这些提交有没有推送到别人会拉取的共享分支。没推上去的本地历史可以放心 `rebase -i` 整理；已经共享出去的历史只靠追加提交或 `revert` 修正，绝不改写过去。

靠人记住所有规则总有疏漏，把约束落在仓库平台层更可靠：对 `master`、`develop` 和 `release/*` 开启分支保护，禁用强推与直接推送，要求所有变更经由 Merge Request 或 Pull Request 至少一人评审，并且 CI 构建与单元测试全部通过才允许合入。

## 参考文档

- [Pro Git — Basic Branching and Merging](https://git-scm.com/book/en/v2/Git-Branching-Basic-Branching-and-Merging)
- [Pro Git — Rebasing](https://git-scm.com/book/en/v2/Git-Branching-Rebasing)
- [Git — git-cherry-pick Documentation](https://git-scm.com/docs/git-cherry-pick)
- [Git — git-push Documentation](https://git-scm.com/docs/git-push)
- [Atlassian Git Tutorial — Merging vs. Rebasing](https://www.atlassian.com/git/tutorials/merging-vs-rebasing)
