# DevLog

一个开箱即用的个人技术博客，基于 **Hexo 8 + Butterfly 5** 构建，可免费托管在 **GitHub Pages**。

- 纯静态站点：无服务器、无数据库、免备案
- 内置本地搜索、RSS、深色模式、归档与标签
- 全站资源本地化，不依赖第三方 CDN
- 一条命令发布

## 本地预览

```bash
npm install        # 首次
npm run server     # 打开 http://localhost:4000
```

## 目录结构

```
source/
├── _posts/             文章（Markdown）
├── about/              关于页
├── tags/               标签页
└── img/                头像、横幅与封面图
_config.yml             站点配置（标题、作者、URL）
_config.butterfly.yml   主题配置（菜单、外观、搜索）
publish.sh              一键发布脚本
```

## 改成你自己的站点

| 想改什么 | 改哪里 |
| --- | --- |
| 站点名称 / 副标题 / 作者 / 描述 | `_config.yml` 顶部 |
| 头像 | 替换 `source/img/avatar.svg` |
| 浏览器图标 | 替换 `source/img/favicon.svg` |
| 首页横幅 | 替换 `source/img/banner.svg` |
| 文章默认封面 | 替换 `source/img/cover-1.svg` 等，或调整 `_config.butterfly.yml` 的 `cover.default_cover` |
| 导航菜单 | `_config.butterfly.yml` 的 `menu` |
| 社交链接 / RSS | `_config.butterfly.yml` 的 `social` |
| 关于页 | `source/about/index.md` |
| 示例文章 | `source/_posts/` 下三个文件，可删可改 |
| 评论（可选） | `_config.butterfly.yml` 的 `comments`，推荐 Giscus |

## 写一篇新文章

```bash
npx hexo new post "文章标题"
```

然后编辑 `source/_posts/` 下生成的 Markdown 文件，本地预览无误后发布。

## 发布到 GitHub Pages

发布需要一个 GitHub 账号——这是唯一无法由工具代替的一步：账号必须属于你本人。

首次发布：

```bash
gh auth login     # 登录 GitHub，只需一次；未安装 gh 见 https://cli.github.com/
./publish.sh
```

脚本会自动完成：

1. 创建 `<你的用户名>.github.io` 仓库
2. 推送源码到 `main` 分支
3. 推送构建产物到 `gh-pages` 分支
4. 启用 GitHub Pages 并等待构建
5. 输出访问地址 `https://<你的用户名>.github.io`

以后每次更新，只需再次运行 `./publish.sh`。

> 安全说明：如果同名仓库已存在且不是本脚本创建的站点，脚本会停止，避免覆盖已有内容。

## 部署方式 B：Cloudflare Pages + is-a.dev

不想使用 `github.io` 时，可以改用 Cloudflare Pages 免费托管，并绑定免费域名 `*.is-a.dev`：

```bash
CUSTOM_DOMAIN=devlog.is-a.dev \
CLOUDFLARE_API_TOKEN=... \
CLOUDFLARE_ACCOUNT_ID=... \
./publish-cloudflare.sh
```

完整步骤、分工和注意事项见 [DEPLOY-CLOUDFLARE.md](DEPLOY-CLOUDFLARE.md)。

## 可选：国内访问更稳

如果主要读者在国内，可以把同一个 GitHub 仓库连接到 Cloudflare Pages（免费）：

1. 注册 Cloudflare，进入 Workers & Pages → 创建 → 连接 Git 仓库
2. 构建命令填 `npx hexo generate`，输出目录填 `public`
3. 获得一个 `*.pages.dev` 免费地址，与 GitHub Pages 并存

## 常见问题

- **没有域名可以用吗？** 可以。GitHub Pages 免费提供 `*.github.io` 子域名并自动启用 HTTPS。
- **需要备案吗？** 使用 GitHub Pages / Cloudflare Pages 的默认域名不需要。
- **想加评论？** 推荐 Giscus（基于 GitHub Discussions），在 `_config.butterfly.yml` 的 `comments` 中设置 `use: Giscus` 并填写仓库信息。
- **想换主题？** 修改 `_config.yml` 的 `theme`；主题参数集中在 `_config.butterfly.yml`。
