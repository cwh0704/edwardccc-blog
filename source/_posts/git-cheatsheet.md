---
title: Git 常用命令速查
date: 2026-12-12 09:00:00
categories:
  - 工具
tags:
  - Git
  - 效率
cover: /img/cover-4.svg
---

日常开发里，真正高频的 Git 命令其实不多。把下面这些记熟，已经足够应付绝大多数场景。


<!-- more -->
## 开始与查看

```bash
git status -sb                 # 当前分支和改动概览
git log --oneline --graph -20  # 最近的提交图
git diff --stat                # 改了哪些文件
git diff                       # 具体改了什么
```

`git status -sb` 比完整的 `git status` 更适合频繁查看：一行分支信息，下面直接列改动。

## 提交

```bash
git add -p                     # 按块暂存，提交前再检查一遍
git commit -m "feat: ..."      # 提交
git commit --amend             # 修改上一条提交（还没推送时）
```

提交信息建议遵循 `type: summary`，例如 `feat: add search page`、`fix: correct feed URL`。类型不必教条，关键是让半年后的自己一眼看懂。

## 分支

```bash
git switch -c feature/search   # 新建并切换分支
git switch main                # 切回主分支
git branch -vv                 # 本地分支和上游关系
git branch -d feature/search   # 删除已合并分支
```

`git switch` 比 `git checkout` 语义更清晰；`checkout` 仍然可以用来恢复文件。

## 撤销

```bash
git restore path/to/file       # 丢弃工作区改动
git restore --staged file      # 取消暂存，保留改动
git reset --soft HEAD~1        # 撤销提交，改动留在暂存区
git revert <commit>            # 安全地反向提交（已推送时优先）
```

已经推送的提交不要用 `reset` 改写历史，用 `revert` 更稳妥。

## 远程

```bash
git fetch --prune              # 拉取远程并清理失效分支
git pull --rebase              # 变基方式同步
git push -u origin HEAD        # 首次推送当前分支
```

`pull --rebase` 能让提交历史保持线性，但团队协作时先确认大家都接受这种工作流。

## 一个顺手的别名

```bash
git config --global alias.st "status -sb"
git config --global alias.lg "log --oneline --graph --decorate -20"
```

之后用 `git st`、`git lg` 就够了。

工具的价值在于减少重复决策。把这些命令练成肌肉记忆，剩下的时间留给真正的问题。
