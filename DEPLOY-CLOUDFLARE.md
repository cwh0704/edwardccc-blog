# 部署到 Cloudflare Pages + is-a.dev

目标地址：`https://<前缀>.is-a.dev`（默认候选：`devlog.is-a.dev`）

架构：

```
Hexo 构建产物 public/
        │  wrangler 上传
        ▼
Cloudflare Pages 项目  ──►  <项目名>.pages.dev（免费 HTTPS）
        ▲
        │  自定义域名（通过 Cloudflare API 添加）
        │
is-a.dev 子域名  ──CNAME──►  <项目名>.pages.dev
```

## 分工：哪些必须由你本人完成

1. **注册/登录 Cloudflare**（邮箱注册即可，不需要信用卡），并创建一个短期 API Token。
2. **提交 is-a.dev 的 PR**：is-a.dev 服务条款第 6 条明确禁止使用 AI（包括 Claude Code）创建 PR，违者可能被关闭 PR、限制账号。因此这一步只能你本人操作。请使用官方模板、自己写一句 PR 描述，不要生成批量/模板化申请。
3. **拥有一个 GitHub 账号**（is-a.dev 必须用个人 GitHub 账号注册，组织账号不行）。
4. **确认子域名前缀**（默认 `devlog`）。

其余（构建、创建 Pages 项目、上传、添加自定义域名、等待状态、验证）都由代理完成。

## 第一步：Cloudflare 账号与 Token

1. 打开 https://dash.cloudflare.com 注册并登录（邮箱验证，无需信用卡）。
2. 在浏览器地址栏或 Workers & Pages 页面找到 **Account ID**（形如 `023e105f...`），复制备用。
3. 右上角头像 → **My Profile → API Tokens → Create Token → Create Custom Token**：
   - Permissions：`Account` → `Cloudflare Pages` → **Edit**
   - 可选：`Account` → `Account Settings` → **Read**
   - Account Resources：Include → 你的账号
   - TTL：建议 1 天（部署完成后立即撤销）
   - Create Token，复制一次性显示的 Token
4. 把 **Token** 和 **Account ID** 发给代理（仅用于本次部署，完成后到同一页面 Revoke）。

## 第二步：代理部署并添加自定义域名

代理执行（Token 通过环境变量传入，不写入仓库）：

```bash
CUSTOM_DOMAIN=devlog.is-a.dev \
CLOUDFLARE_API_TOKEN=... \
CLOUDFLARE_ACCOUNT_ID=... \
./publish-cloudflare.sh
```

脚本会：

1. 创建（或复用）Cloudflare Pages 项目（若 `devlog` 被占用会自动改用 `devlog-pages`）
2. 构建并上传 `public/`
3. 输出 `https://<项目名>.pages.dev`
4. 通过 Cloudflare API 添加 `devlog.is-a.dev`（is-a.dev 在 Public Suffix List 中，**Cloudflare 控制台无法添加，必须走 API**）
5. 输出 is-a.dev 需要的 CNAME 目标：`<项目名>.pages.dev`

## 第三步：你提交 is-a.dev PR

**请勿使用 AI 生成/提交这个 PR。** 按官方指南操作：

- 官方 Cloudflare Pages + is-a.dev 指南：https://docs.is-a.dev/guides/cloudflare-pages/
- 注册仓库：https://github.com/is-a-dev/register

步骤概要：

1. Fork `is-a-dev/register`。
2. 在 `domains/` 下新建 `<前缀>.json`，按官方示例填写：
   - `owner.username`：你的 GitHub 用户名
   - `records.CNAME`：脚本输出的 `<项目名>.pages.dev`
3. 提交 commit，向 `is-a-dev/register` 的 `main` 分支发起 Pull Request。
4. PR 描述用你自己的话简单说明：这是个人技术博客，托管在 Cloudflare Pages。保持简洁、真实，不要复制 AI 生成的模板。
5. 关注 PR，按维护者要求修改；合并后 DNS 几分钟内生效。

## 第四步：验证

PR 合并后，代理会轮询并验证：

- DNS：`devlog.is-a.dev` 能解析到 Cloudflare Pages
- HTTPS：证书签发成功
- 页面：首页、文章页、搜索、RSS 正常

最终地址：`https://devlog.is-a.dev`

## is-a.dev 规则要点（务必遵守）

- 仅限个人、非商业、与软件开发相关的项目；**与开发无关的生活博客会被拒绝**。本站是技术博客，符合要求。
- 必须使用个人 GitHub 账号；组织账号不能注册。
- 审核通常 1~3 天，可能要求修改；不保证永久保留，运营方可随时收回。
- 免费域名不要绑定重要邮箱、支付或账号找回；它只是门面，不是长期资产。
- 官方明确禁止 AI 创建 PR；使用官方模板 + 自己的描述最稳妥。

## 安全提示

- Token 只给 `Cloudflare Pages: Edit` 权限，设置最短有效期，部署完成后立即 Revoke。
- Token 放在环境变量或本机 `.env`（已加入 `.gitignore`），不要提交到 Git。
- 如果 `devlog.is-a.dev` 的 PR 被拒或前缀被占用，换一个前缀即可，Cloudflare Pages 的 `pages.dev` 地址不受影响。
