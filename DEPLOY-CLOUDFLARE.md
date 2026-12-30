# 部署：Cloudflare Pages + GitHub Actions + is-a.dev

目标地址：

- 主域名：<https://edwardccc.is-a.dev>（HTTPS 可访问）
- 备用地址：<https://edwardccc.pages.dev>

2026-12-30 发布前检查确认两个地址均返回 HTTPS 200。域名注册 PR 仍由账号本人维护，本站发布流程不修改该 PR；发布后需另行核对正文版本与图表渲染，而非仅检查首页状态码。

## 架构

```text
GitHub 仓库 cwh0704/edwardccc-blog
  │  push / Pages CMS 保存
  ▼
GitHub Actions
  npm ci
  npx hexo clean && npx hexo generate
  npx wrangler pages deploy public
  │
  ▼
Cloudflare Pages 项目 edwardccc
  ├── edwardccc.pages.dev
  └── edwardccc.is-a.dev  ──CNAME──►  edwardccc.pages.dev
```

## 初次部署记录（2026-12-16）

- Icarus Cyberpunk 新版本已部署到生产：<https://edwardccc.pages.dev>。
- GitHub Actions 自动构建 + 部署已跑通；`main` 分支每次提交都会发布。
- 用于部署的 Cloudflare Token 已收窄为 **Pages Read + Pages Write**，只对当前账户生效；已写入 GitHub Actions secret `CLOUDFLARE_API_TOKEN`。
- 自定义域名 `edwardccc.is-a.dev` 仍是 `pending`，原因是 is-a.dev 的 CNAME 尚未生效；PR [#65868](https://github.com/is-a-dev/register/pull/65868) 由账号本人提交，CI 已通过，等待维护者审核。
- Pages CMS 的 GitHub App 还需要账号本人安装一次（见下文）。

## 一次性配置 GitHub Actions

### 1. 创建 Cloudflare API Token

Cloudflare Dashboard → **My Profile → API Tokens → Create Token**：

- 使用模板 **Edit Cloudflare Workers** 也可以，但更小权限更好：
- 自定义 Token，权限选择：
  - **Account → Cloudflare Pages → Edit**
- Account Resources 选择你的账户。
- 设置较短的有效期（例如 30 天），到期后重新创建。

复制生成的 Token（只显示一次）。

### 2. 找到 Account ID

Cloudflare Dashboard → 任意域名/Workers & Pages 概览页右侧，或 URL 中的 32 位十六进制字符串。

### 3. 写入 GitHub Secrets

GitHub 仓库 → **Settings → Secrets and variables → Actions → New repository secret**：

| Name | Value |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | 上一步的 Token |
| `CLOUDFLARE_ACCOUNT_ID` | 你的 Account ID |

### 4. 触发部署

两种方式：

- 推送任意提交到 `main`；或
- GitHub → **Actions → Build and deploy → Run workflow**。

首次运行会安装依赖、构建并上传 `public/`。成功后：

- <https://edwardccc.pages.dev> 会切换到新版本；
- 自定义域名仍绑定在同一个 Pages 项目上，不需要重新添加。

## 可视化后台：Pages CMS

Pages CMS 是 MIT 开源的 Git-based CMS，托管版免费。它不存内容，所有保存都是对 GitHub 仓库的 commit。

1. 打开 <https://app.pagescms.org/>，用 GitHub 登录。
2. 安装/授权 [Pages CMS GitHub App](https://github.com/apps/pages-cms/installations/new)，选择仓库 `cwh0704/edwardccc-blog`。
3. 进入项目，左侧会出现：
   - **文章**：管理 `source/_posts/`
   - **关于页**：管理 `source/about/index.md`
   - 媒体库：管理 `source/img/`
4. 修改后点击保存。Pages CMS 提交到 `main`，GitHub Actions 自动发布。

配置文件是仓库根目录的 `.pages.yml`。它只描述哪些文件可编辑、字段是什么，不参与构建。

## 自定义域名（is-a.dev）

注册 PR 合并后，is-a.dev 会自动创建：

```text
edwardccc.is-a.dev  CNAME  edwardccc.pages.dev
```

Cloudflare 会自动完成域名验证并签发 HTTPS，无需手动操作。

### 重要：不要用 AI 操作 is-a.dev PR

is-a.dev 的服务条款明确禁止使用 AI（包括 Claude Code）创建 PR，否则可能关闭 PR、限制账号。当前 PR 由账号本人提交；如果维护者要求修改，请用你自己的话回复。

PR：<https://github.com/is-a-dev/register/pull/65868>

## 本地手动部署（备用）

如果 GitHub Actions 不可用，可以在本地直接上传：

```bash
cp .env.example .env
# 编辑 .env，填入 CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID
./publish-cloudflare.sh
```

脚本会：

1. 校验 Token；
2. 复用 `edwardccc` 项目（不存在则创建）；
3. 构建；
4. 用 Wrangler 上传 `public/`；
5. 如果设置了 `CUSTOM_DOMAIN`，尝试绑定并查询状态。

`.env` 已被忽略，不要提交。

## 安全建议

- Cloudflare Token 只授予 **Cloudflare Pages: Edit**，不要使用 Global API Key。
- 设置有效期，过期后重新创建并更新 GitHub Secret。
- GitHub PAT 不要写进仓库；如果曾经出现在聊天/日志中，用完请撤销。
- 仓库是 Public，代码和文章都公开；不要把私人笔记或密钥放进 `source/`。
