#!/usr/bin/env bash
# ============================================================
# 部署到 Cloudflare Pages，并绑定 is-a.dev 自定义域名
#
# 所需环境变量：
#   CLOUDFLARE_API_TOKEN   Account API Token，权限：Cloudflare Pages: Edit
#   CLOUDFLARE_ACCOUNT_ID  Cloudflare 账户 ID
#
# 可选环境变量：
#   CUSTOM_DOMAIN=edwardccc.is-a.dev   要绑定的域名
#   CF_PAGES_PROJECT=edwardccc         指定 Pages 项目名（默认由域名前缀推导）
#
# 说明：
#   is-a.dev 在 Public Suffix List 中，Cloudflare 控制台无法直接添加
#   该域名的自定义域名，必须通过 Cloudflare API 完成（本脚本已处理）。
# ============================================================
set -euo pipefail

cd "$(dirname "$0")"

API="https://api.cloudflare.com/client/v4"
WRANGLER_VERSION="4.173.1"

die() {
  echo "错误：$*" >&2
  exit 1
}

need() {
  command -v "$1" >/dev/null 2>&1 || die "缺少命令：$1"
}

need curl
need jq
need python3
need npx

# 可选：从本地 .env 读取凭据（.env 已被 .gitignore 忽略）
if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

: "${CLOUDFLARE_API_TOKEN:?请先设置 CLOUDFLARE_API_TOKEN}"
: "${CLOUDFLARE_ACCOUNT_ID:?请先设置 CLOUDFLARE_ACCOUNT_ID}"

CUSTOM_DOMAIN="${CUSTOM_DOMAIN:-}"
PROJECT="${CF_PAGES_PROJECT:-}"

api() {
  local method="$1"
  local path="$2"
  local body="${3:-}"
  if [ -n "${body}" ]; then
    curl -sS -X "${method}" "${API}${path}" \
      -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
      -H "Content-Type: application/json" \
      --data "${body}"
  else
    curl -sS -X "${method}" "${API}${path}" \
      -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}"
  fi
}

json_ok() {
  jq -e '.success == true' >/dev/null 2>&1
}

# ---------- 校验 Token / Account ID ----------
PROBE="$(api GET "/accounts/${CLOUDFLARE_ACCOUNT_ID}/pages/projects?per_page=1")"
if ! printf '%s' "${PROBE}" | json_ok; then
  printf '%s' "${PROBE}" | jq . 2>/dev/null || printf '%s\n' "${PROBE}"
  die "Cloudflare Token 或 Account ID 校验失败（Token 至少需要 Cloudflare Pages: Edit 权限）"
fi

# ---------- 决定 Pages 项目名 ----------
BASE="${CUSTOM_DOMAIN%%.*}"
[ -n "${BASE}" ] || BASE="edwardccc"
BASE="$(printf '%s' "${BASE}" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9-]/-/g; s/--*/-/g; s/^-//; s/-$//')"
[ -n "${PROJECT}" ] || PROJECT="${BASE}"

project_exists() {
  api GET "/accounts/${CLOUDFLARE_ACCOUNT_ID}/pages/projects/$1" | json_ok
}

if project_exists "${PROJECT}"; then
  echo "==> 复用已有 Cloudflare Pages 项目：${PROJECT}"
else
  echo "==> 创建 Cloudflare Pages 项目：${PROJECT}"
  RESP="$(api POST "/accounts/${CLOUDFLARE_ACCOUNT_ID}/pages/projects" \
    "{\"name\":\"${PROJECT}\",\"production_branch\":\"main\"}")"
  if ! printf '%s' "${RESP}" | json_ok; then
    ALT="${PROJECT}-pages"
    echo "==> 项目名 ${PROJECT} 不可用，改用 ${ALT}"
    RESP="$(api POST "/accounts/${CLOUDFLARE_ACCOUNT_ID}/pages/projects" \
      "{\"name\":\"${ALT}\",\"production_branch\":\"main\"}")"
    if ! printf '%s' "${RESP}" | json_ok; then
      printf '%s' "${RESP}" | jq . 2>/dev/null || printf '%s\n' "${RESP}"
      die "创建项目失败。请用 CF_PAGES_PROJECT 指定一个未被占用的项目名重试"
    fi
    PROJECT="${ALT}"
  fi
fi

SITE_URL="https://${CUSTOM_DOMAIN:-${PROJECT}.pages.dev}"

# ---------- 写入站点地址 ----------
echo "==> 设置站点 URL：${SITE_URL}"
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

# ---------- 部署 ----------
echo "==> 上传到 Cloudflare Pages"
CLOUDFLARE_API_TOKEN="${CLOUDFLARE_API_TOKEN}" \
CLOUDFLARE_ACCOUNT_ID="${CLOUDFLARE_ACCOUNT_ID}" \
npx --yes "wrangler@${WRANGLER_VERSION}" pages deploy public \
  --project-name "${PROJECT}" \
  --branch main \
  --commit-dirty=true

# ---------- 绑定自定义域名 ----------
STATUS=""
if [ -n "${CUSTOM_DOMAIN}" ]; then
  echo "==> 添加自定义域名：${CUSTOM_DOMAIN}"
  RESP="$(api POST "/accounts/${CLOUDFLARE_ACCOUNT_ID}/pages/projects/${PROJECT}/domains" \
    "{\"name\":\"${CUSTOM_DOMAIN}\"}")"
  if ! printf '%s' "${RESP}" | json_ok; then
    MSG="$(printf '%s' "${RESP}" | jq -r '.errors[0].message // empty' 2>/dev/null || true)"
    if printf '%s' "${MSG}" | grep -qiE 'already|duplicate|exists'; then
      echo "==> 域名此前已添加，继续"
    else
      printf '%s' "${RESP}" | jq . 2>/dev/null || printf '%s\n' "${RESP}"
      echo "警告：自定义域名添加失败；pages.dev 地址仍然可用" >&2
    fi
  fi

  echo "==> 查询域名状态（等待 DNS 生效；最长约 2 分钟）"
  for _ in $(seq 1 12); do
    STATUS="$(api GET "/accounts/${CLOUDFLARE_ACCOUNT_ID}/pages/projects/${PROJECT}/domains/${CUSTOM_DOMAIN}" \
      | jq -r '.result.status // empty' 2>/dev/null || true)"
    [ "${STATUS}" = "active" ] && break
    sleep 10
  done
fi

echo
echo "✅ Cloudflare Pages 部署完成"
echo "   pages.dev：https://${PROJECT}.pages.dev"
if [ -n "${CUSTOM_DOMAIN}" ]; then
  echo "   自定义域名：https://${CUSTOM_DOMAIN}（状态：${STATUS:-pending}）"
  echo "   is-a.dev 的 CNAME 目标：${PROJECT}.pages.dev"
fi
