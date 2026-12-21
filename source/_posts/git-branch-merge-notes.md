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

## 分支模型：先约定哪些分支是共享的

常见做法是保留两条长期分支：`master` 始终对应线上可发布状态，`develop` 集成下一次发布的功能；功能从 `develop` 切出 `feature/xxx`，线上问题从 `master` 或对应发布分支切 `hotfix/xxx`，发布时打 tag。小团队也可以简化成 `master` 加功能分支，发布前拉 `release/x.y` 冻结测试。无论哪种模型，核心约定一致：`master`、`develop` 这类共享分支禁止强推改写历史；功能分支生命周期尽量短，合并后尽快删除；发布只从打了 tag 的提交构建。

提交信息要能看出改了什么。主题行简明描述目的，正文写原因，不要重复列文件；一次提交只做一件事，避免几十个文件的大杂烩，后面要 cherry-pick 或 revert 时才知道该挑哪一笔。日常切换分支用 `git checkout`，从 `develop` 切功能分支前先同步一次主干：

```bash
git checkout develop
git pull --ff-only origin develop
git checkout -b feature/order-export
```

`git pull --ff-only` 在本地误操作分叉时会直接报错，比悄悄生成一个合并提交更容易发现历史已经偏离。合并完成后可以用 `git branch --merged` 查看哪些分支已经并入当前分支，再 `git branch -d feature/order-export` 清理。

## merge 与 rebase 对提交历史的影响

merge 会找到两个分支的共同祖先，把双方共同祖先之后的变更做三方合并，必要时生成一个合并提交，保留真实的分支拓扑和合并时间。如果当前分支可以直接快进，默认只移动指针，看不到曾经有功能分支的痕迹；需要保留合并记录时用 `git merge --no-ff`。

rebase 则是把当前分支上的提交逐个摘下来，在目标分支最新提交上重新应用，生成新的提交哈希，历史变成一条直线。它适合合并前整理自己的本地提交，比如用 `git rebase -i HEAD~3` 把“修复拼写”“再改一下”压成有意义的提交，也适合在个人功能分支上同步主干进度。核心规则只有一条：不要 rebase 已经被别人拉取并基于它开发的提交。改写历史后提交哈希全变，别人再合并时 Git 会把这些变更当成另一批提交，冲突和重复提交都随之而来。

```bash
# 功能开发期间同步主干：只在个人分支上 rebase
git fetch origin
git rebase origin/develop

# 合回 develop 时保留功能分支的合并记录
git checkout develop
git merge --no-ff feature/order-export
```

如果确实需要推送改写后的个人分支，用 `git push --force-with-lease`，它会在远端分支已被其他人更新时拒绝推送，比 `git push --force` 安全得多。功能分支准备合入时，如果团队偏好干净历史，可以用 `git merge --squash feature/xxx` 压成一个提交，代价是丢失中间提交粒度，提交信息要写完整。

## 冲突处理与 cherry-pick

冲突发生时，Git 会在文件里写入 `<<<<<<<`、`=======`、`>>>>>>>` 标记，`git status` 会列出未合并的文件。编辑成想要的结果后执行 `git add`，merge 状态下直接 `git commit`（或 `git merge --continue`），rebase 状态下执行 `git rebase --continue`；想放弃当前操作，分别用 `git merge --abort` 和 `git rebase --abort`。用 `git checkout --ours file` 或 `--theirs` 整体选择一方时要特别小心：merge 时 ours 是当前分支，theirs 是被合入分支；rebase 时 ours 是目标分支的基线，theirs 是正在重放的提交，两者含义正好相反。`git rerere` 可以记住以前的冲突解法，在长期分支反复变基时省时间，适合在本地开启。

线上紧急修复经常需要把一个提交同时带到主干和发布分支，这时用 cherry-pick：

```bash
# 假设热修复提交 a1b2c3d 已经验证通过
git checkout release/1.4
git cherry-pick -x a1b2c3d    # -x 在提交信息里记录来源提交哈希
# 若发生冲突，解决后：
git add path/to/conflicted.ext
git cherry-pick --continue    # 放弃则用 git cherry-pick --abort
```

cherry-pick 做的是把那次提交的 diff 重新应用到当前分支并生成新的提交，并不会复制提交对象。后续两个分支再次合并时，同一改动可能出现重复记录或冲突，`-x` 留下的来源哈希能帮助梳理。它适合少量热修复提交，不适合把整条功能分支逐个搬过去，那种情况应当合并分支本身。

## 撤销、恢复与分支保护

本地提交改错了，`git reset --soft HEAD~1` 把提交撤回暂存区，`--mixed`（默认）撤回工作区但保留改动，`--hard` 连改动一起丢弃，只适合确定不要的本地内容。已经推到共享分支的提交不要 reset 后强推，用 `git revert` 生成一个反向提交，历史完整，别人拉取时也不会分叉。误删分支或误 reset 后，`git reflog` 记录了本地 HEAD 的移动轨迹，找到之前的提交哈希后用 `git checkout -b rescue <sha>` 就能恢复。切换分支前临时放不下的改动交给 `git stash`，未跟踪文件要加 `-u`；`git stash pop` 如果发生冲突，stash 记录不会自动删除，解决冲突后再手动 `git stash drop`。

判断一个操作能不能做，只需要问一句：这些提交是不是已经推送到别人会拉取的分支上？没推送的本地历史可以随便整理；推送过的历史尽量用新增提交表达修正，revert 比 reset 安全。比背下这些命令更可靠的是工具层面的约束：共享分支开启保护禁止强推，合并通过 MR/PR 至少经过一次评审，CI 对每个合并请求跑构建和测试，这些限制比口头约定有效得多。

## 参考文档

- [Pro Git — Basic Branching and Merging](https://git-scm.com/book/en/v2/Git-Branching-Basic-Branching-and-Merging)
- [Pro Git — Rebasing](https://git-scm.com/book/en/v2/Git-Branching-Rebasing)
- [Git — git-cherry-pick Documentation](https://git-scm.com/docs/git-cherry-pick)
- [Git — git-push Documentation](https://git-scm.com/docs/git-push)
- [Atlassian Git Tutorial — Merging vs. Rebasing](https://www.atlassian.com/git/tutorials/merging-vs-rebasing)
