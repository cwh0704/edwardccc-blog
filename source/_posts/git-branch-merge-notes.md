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

发版前一天下午，有同事在几个共用的 feature 分支上执行了 `git rebase develop`，然后又 `git push -f` 推到了远端。第二天其他人 pull 时各自多出一串重复提交，之后再合并全是冲突，光理清谁覆盖了谁就花了半天。Git 的命令不难，难的是理解哪些历史属于自己可以改，哪些已经共享出去就不能动。这篇整理团队协作里最常用的分支、合并和撤销操作。

<!-- more -->

## 分支模型：先约定哪些分支是共享的

常见做法是保留两条长期分支：`master` 始终对应线上可发布状态，`develop` 用于集成下一次发布的功能；功能从 `develop` 切出 `feature/xxx` 分支，修复线上问题从 `master` 或对应的发布分支切 `hotfix/xxx`，发布时打 tag。小团队也可以简化为 `master` 加功能分支，发布前拉 `release/x.y` 冻结测试。无论哪种模型，核心约定都是一样的：`master` 和 `develop` 是共享分支，任何人都不能强推改历史；功能分支的生命周期尽量短，完成后尽快合并删除。

提交信息要能看出做了什么。团队一般约定主题行简洁描述目的，正文写原因而不是重复改了哪些文件；一次提交只做一件事，避免一次几十个文件的大杂烩，后面 cherry-pick 或者 revert 时才知道该挑哪一笔。

```bash
# 2017 年日常操作还是以 checkout 为主
git checkout develop
git pull origin develop
git checkout -b feature/order-export
```

## merge 与 rebase：历史不同，风险也不同

merge 会把两个分支的共同祖先到各自顶端做三方合并，必要时生成一个合并提交，保留真实的分支拓扑和合并时间；如果当前分支可以直接快进，默认会直接移动指针，看不到“曾经有一个功能分支”的痕迹，所以想保留记录时用 `git merge --no-ff`。rebase 则是把当前分支上的提交逐个摘下来，在目标分支最新提交上重新应用，生成新的提交 ID，历史变成一条直线。它适合合并前整理自己本地的提交，比如把“修复拼写”“再改一下”压成有意义的提交，也适合在功能分支上同步主干进度。

黄金规则是不要 rebase 已经被别人拉取并基于它开发的提交。改写历史后提交 ID 全变，别人再合并时 Git 会认为这是两批不同的变更。自己的分支同步主干可以这么做：

```bash
# 功能开发期间保持与主干同步：只在个人分支上 rebase
git fetch origin
git rebase origin/develop

# 合并回 develop，保留分支合并记录
git checkout develop
git merge --no-ff feature/order-export
```

如果确实需要强推改写后的个人分支，使用 `git push --force-with-lease`，它会在远端分支被其他人更新过时拒绝推送，比 `git push --force` 安全得多。功能分支准备合入时，如果团队习惯干净历史，可以用 `git merge --squash feature/xxx` 压成一个提交，代价是丢失中间提交的粒度，提交信息就得更完整。

## 冲突处理与 cherry-pick

冲突发生时 Git 会在文件里写入 `<<<<<<<`、`=======`、`>>>>>>>` 标记，`git status` 会列出未合并的文件。解决后执行 `git add`，merge 状态下直接 `git commit`，rebase 状态下则 `git rebase --continue`；想放弃当前操作，分别用 `git merge --abort` 和 `git rebase --abort`。用 `git checkout --ours file` 或 `--theirs` 整体选择一方时要特别小心：rebase 过程中 ours 指目标分支的基线版本，theirs 指你正在重放的提交，含义和 merge 时正好相反。`git rerere` 可以记住以前的冲突解法，在长期分支反复冲突时省时间，但最好只在本地开启。

线上紧急修复经常需要把一个提交同时带到主干和发布分支，这时用 cherry-pick：

```bash
# 假设热修复提交 a1b2c3d 已经在主干上验证通过
git checkout release/1.4
git cherry-pick -x a1b2c3d    # -x 在提交信息里记录来源提交号
# 若发生冲突，解决后：
git add path/to/conflicted.ext
git cherry-pick --continue
```

cherry-pick 不是复制提交，而是把那次提交的 diff 重新应用一遍并生成新的提交，因此后续两个分支再合并时可能出现重复改动或冲突。它适合少量提交的热修复，不适合把整条功能分支挨个搬过去，那种情况应该合并分支本身。用 `-x` 记下来源，以后查提交历史时能明白同一改动为什么有两份。

## 撤销、恢复与协作纪律

本地提交改错了，`git reset --soft HEAD~1` 把提交撤回暂存区，`--mixed` 撤回工作区但保留改动，`--hard` 连改动一起丢，只适合确定不要的本地内容。已经推到共享分支的提交不要 reset 后强推，用 `git revert` 生成一个反向提交，历史完整且别人拉取时不会冲突。误删分支、误 reset 也别慌，`git reflog` 记录了本地 HEAD 的移动轨迹，找到之前的提交 ID 再 `git checkout -b rescue <sha>` 就能捞回来。切换分支前临时放不下的改动用 `git stash`，未跟踪文件要加 `-u`，`git stash pop` 冲突时先别丢 stash 记录。

回到开头那次事故，问题不在 rebase 命令本身，而在把可公开历史当成私有历史去改写。比记住命令更重要的是团队纪律：主干和集成分支开启保护，禁止强推；合并通过 MR/PR 附带至少一次代码评审；CI 对每个合并请求跑构建和测试；发布只从打了 tag 的提交构建。工具层面的限制，比口头约定可靠。
