#!/usr/bin/env bash
# ============================================================
# DevLog 一键发布脚本
#
# 将本站构建并发布到 GitHub Pages：
#   https://<你的用户名>.github.io
#
# 使用前提：
#   1. 已安装 GitHub CLI（gh）
#   2. 已执行 gh auth login 登录 GitHub
#
# 仓库结构：
#   main 分支     -> 博客源码（本目录）
#   gh-pages 分支 -> 构建产物（GitHub Pages 实际提供的内容）
# ============================================================
set -euo pipefail

cd "$(dirname "$0")"

MARKER="site-marker.txt"

die() {
  echo "错误：$*" >&2
  exit 1
}

# ---------- 前置检查 ----------
command -v gh >/dev/null 2>&1 || die "未找到 GitHub CLI（gh）。请先安装并执行 gh auth login。"
command -v git >/dev/null 2>&1 || die "未找到 git。"
gh auth status >/dev/null 2>&1 || die "GitHub CLI 尚未登录。请先执行：gh auth login"

USER_LOGIN="$(gh api user --jq .login)"
REPO="${USER_LOGIN}.github.io"
SITE_URL="https://${REPO}"

echo "==> GitHub 用户：${USER_LOGIN}"
echo "==> 目标仓库：${REPO}"

# ---------- 安全检查：避免覆盖已有站点 ----------
REPO_EXISTS=false
if gh repo view "${REPO}" >/dev/null 2>&1; then
  REPO_EXISTS=true
  # 只接管由本脚本创建的仓库：检查站点根目录的标记文件
  if ! gh api "repos/${REPO}/contents/${MARKER}?ref=gh-pages" >/dev/null 2>&1; then
    die "仓库 ${REPO} 已存在，但看起来不是本脚本创建的站点。为避免覆盖，已停止。"
  fi
  echo "==> 检测到已有站点仓库，将执行更新发布"
fi

# ---------- 写入站点地址 ----------
echo "==> 设置站点地址：${SITE_URL}"
python3 - "${SITE_URL}" <<'PY'
import pathlib
import re
import sys

p = pathlib.Path('_config.yml')
s = p.read_text(encoding='utf-8')
s2, n = re.subn(r'(?m)^url:.*$', 'url: ' + sys.argv[1], s)
if n != 1:
    raise SystemExit('无法在 _config.yml 中找到唯一的 url 配置行')
p.write_text(s2, encoding='utf-8')
PY

# ---------- 构建 ----------
echo "==> 构建静态站点"
npx hexo clean
npx hexo generate
touch public/.nojekyll

# ---------- 推送源码到 main ----------
echo "==> 推送源码到 main 分支"
if [ ! -d .git ]; then
  git init -b main
fi
git add -A
git -c user.name="${USER_LOGIN}" -c user.email="${USER_LOGIN}@users.noreply.github.com" \
  commit -m "source: $(date '+%Y-%m-%d %H:%M:%S')" || true

if [ "${REPO_EXISTS}" = false ]; then
  gh repo create "${REPO}" --public \
    --description "Personal tech blog (Hexo + Butterfly)" \
    --homepage "${SITE_URL}" >/dev/null
fi

# 让 git 通过 gh 的凭据助手访问 GitHub
gh auth setup-git

if git remote get-url origin >/dev/null 2>&1; then
  git remote set-url origin "https://github.com/${REPO}.git"
else
  git remote add origin "https://github.com/${REPO}.git"
fi
git push -u origin main

# ---------- 推送构建产物到 gh-pages ----------
echo "==> 推送构建产物到 gh-pages 分支"
WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT
cp -R public/. "${WORK}/"
git -C "${WORK}" init -q -b gh-pages
git -C "${WORK}" add -A
git -C "${WORK}" -c user.name="${USER_LOGIN}" -c user.email="${USER_LOGIN}@users.noreply.github.com" \
  commit -qm "deploy: $(date '+%Y-%m-%d %H:%M:%S')"
git -C "${WORK}" remote add origin "https://github.com/${REPO}.git"
git -C "${WORK}" push -q -f -u origin gh-pages

# ---------- 启用 / 更新 GitHub Pages ----------
echo "==> 配置 GitHub Pages（gh-pages 分支根目录）"
PAGES_PAYLOAD='{"source":{"branch":"gh-pages","path":"/"}}'
if ! printf '%s' "${PAGES_PAYLOAD}" | gh api -X POST "repos/${REPO}/pages" --input - >/dev/null 2>&1; then
  printf '%s' "${PAGES_PAYLOAD}" | gh api -X PUT "repos/${REPO}/pages" --input - >/dev/null
fi

# ---------- 等待构建 ----------
echo "==> 等待 GitHub Pages 构建完成（最多约 5 分钟）"
STATUS=""
for _ in $(seq 1 30); do
  STATUS="$(gh api "repos/${REPO}/pages" --jq '.status' 2>/dev/null || true)"
  if [ "${STATUS}" = "built" ]; then
    break
  fi
  sleep 10
done

echo
if [ "${STATUS}" = "built" ]; then
  echo "✅ 发布完成：${SITE_URL}"
else
  echo "⏳ 内容已推送，GitHub Pages 仍在构建。稍后访问：${SITE_URL}"
fi
echo "   源码：https://github.com/${REPO}"
echo "   构建状态：仓库 Settings → Pages"
