# edwardccc

个人技术博客：Hexo + Icarus Cyberpunk，纯静态、零服务器、可视化写作。

- 生产地址：<https://edwardccc.is-a.dev>（自定义域名，HTTPS 可访问）
- 备用地址：<https://edwardccc.pages.dev>（同一 Cloudflare Pages 项目）
- 源码：<https://github.com/cwh0704/edwardccc-blog>
- 可视化后台：<https://app.pagescms.org/>（Pages CMS，GitHub App）

## 技术栈

| 层 | 使用 |
| --- | --- |
| 生成 | Hexo 8.1 |
| 主题 | Icarus 7.0.1，`cyberpunk` 变体 |
| 托管 | Cloudflare Pages（免费） |
| 构建 | GitHub Actions |
| 写作 | Markdown + Pages CMS |
| 搜索 | `hexo-generator-searchdb` 本地索引 |
| 字体/图标 | 全站本地化，不依赖 CDN |

## 本地开发

```bash
npm install
npm run server      # http://localhost:4000
npm run build       # 生成 public/
```

要求 Node.js 22+。

## 目录

```text
.pages.yml                 Pages CMS 的可视化编辑配置
.github/workflows/deploy.yml  GitHub Actions：构建 + 部署到 Cloudflare Pages
_config.yml                站点配置（标题、URL、搜索、sitemap）
_config.icarus.yml         主题配置（Cyberpunk、导航、组件、页脚）
scripts/inject-custom.js   注入自定义 CSS / 本地搜索脚本
source/_posts/             文章（Markdown，2017–2026 共 204 篇，含 1 篇定时发布）
source/about/              关于页
source/search/             本地搜索页
source/css/custom.css      Icarus 定制样式
source/js/local-search.js  本地搜索实现
source/img/                Logo、头像、文章封面（SVG）
source/fonts/              自托管 Oxanium + JetBrains Mono
source/vendor/fontawesome/ 本地 Font Awesome
```

## 写文章

### 方式一：浏览器后台（推荐）

1. 打开 <https://app.pagescms.org/>，用 GitHub 登录。
2. 首次使用需安装 [Pages CMS GitHub App](https://github.com/apps/pages-cms/installations/new)，并授权仓库 `cwh0704/edwardccc-blog`。
3. 选择仓库 →「文章」→ 新建或编辑。
4. 点击保存。Pages CMS 会把改动提交到 `main`，GitHub Actions 自动构建并部署。

后台可以编辑标题、日期、分类、标签、摘要、封面和正文，也可以上传图片。所有内容仍然以 Markdown 存在 Git 仓库里。

### 方式二：本地 Markdown

```bash
npx hexo new post "文章标题"
# 编辑 source/_posts/文章标题.md
git add . && git commit -m "post: ..." && git push
```

推送后等待 GitHub Actions 完成即可。发布节奏、选题排期与定时发布机制见 [WRITING-PLAN.md](WRITING-PLAN.md)。

### 正文图表与图片

正文可直接写 `mermaid` 围栏代码，构建会保留源码并在浏览器中生成完整 SVG。渲染库和交互查看器均从本站本地加载，首次打开与 PJAX 切换均支持，不向在线服务发送图表源码。

- 文章宽度、左右栏比例与封面比例保持主题的正常布局，不因正文含图表而改变。
- 正文显示完整图表，点击图表或聚焦后按 Enter，即打开主题已有的 **lightGallery**。不自制按钮、工具栏或拖动画布。
- 大图使用 lightGallery 自带的缩放、原始大小、拖动、全屏、下载与关闭控件；触屏缩放和平移由其缩放插件处理。
- 插件下载完整原图，而不是当前可见区域：Mermaid 下载 SVG；本地 PlantUML 图片保持原 SVG/PNG 格式，不把位图伪装成矢量图，也不额外做格式转换。
- Esc 关闭大图并恢复焦点，不同时关闭后台导航菜单。PJAX 离开时销毁查看器并释放临时 SVG URL。
- 复用已有的 lightGallery 3.0.0、zoom/fullscreen 插件及本地资源，不新增查看库、不修改上游插件界面或许可文件。
- 图表源码仍可展开，禁用 JavaScript 或渲染失败时保留源码回退；查看器加载失败时可右键打开或保存完整原图。

````markdown
```mermaid
flowchart LR
accTitle: 请求经过缓存与数据库
  Request["请求"] --> Cache{"缓存命中？"}
  Cache -->|命中| Response["返回结果"]
  Cache -->|未命中| Database["数据库"] --> Response
```
````

PlantUML 暂不直接渲染围栏代码；先在本地导出完整 SVG 或 PNG，再添加 `data-diagram="plantuml"` 接入同一查看器（优先 SVG）。不会把 PlantUML 源码上传给公共渲染服务。普通图片不会自动变成图表。

```html
<img src="/img/diagrams/request-flow.svg" data-diagram="plantuml" alt="请求经过缓存和数据库的完整流程图">
```

本地 SVG 图片仍以 `<img>` 加载，不把外部 SVG 标记注入页面。跨域图片可以用插件查看，但原图下载控件隐藏；需要下载时先保存到本站，不绕过 CORS 或浏览器安全限制。

也允许使用官方、开源项目或工程博客的完整原图：核对许可与年代，保留全部画布、图例及署名，添加描述性 alt，在 `source/img/article-sources.json` 记录来源页面、许可和 `complete: true`，来源页面列入文末参考文档。不使用 ASCII 架构图；真实终端表格、目录树和诊断输出保留。

质量工具：`npm run lint:quality` 检查全站红线及厚度；`npm run test:quality-tools` 测试图表围栏、查看器元数据转义、正常文章布局和脚本顺序，以及段落工具、线上正文提取和代码示例语法。

先执行 `npm run build` 并安装测试浏览器 `npx playwright install --only-shell chromium`，再运行：

```bash
npm run test:diagrams
```

逐篇验证所有 Mermaid 的完整标签、桌面与窄屏完整 SVG、插件原图下载以及 PJAX 切换，确保不再出现自制工具栏。

```bash
npm run test:diagram-viewer
```

在实际页面上操作 lightGallery 自带的缩放、拖动、全屏、关闭和下载控件，验证焦点恢复、键盘打开与 PJAX 清理；用本地 SVG/PNG 格式夹具验证插件触屏缩放/拖动、完整原图下载及不内联外部 SVG。格式夹具不是 PlantUML 渲染测试。禁用 JavaScript 或渲染库加载失败时保留源码。

```bash
npm run test:layout
```

验证 23 项页头页脚响应式布局，包括 1024×768、1600×900、手机与无 JavaScript 场景；另外对 1024、1366、1600 三种宽度比对首页与文章容器、栏宽及封面比例，并检查无自制按钮。

```bash
npm run test:navbar
```

验证导航栏 Esc 兼容性、折叠菜单、下拉菜单、悬停关闭与重新进入、焦点恢复、重复 PJAX，以及大图 Esc 只关闭弹窗。`scripts/navbar.js` 通过构建期覆盖修复 jQuery 不支持的 `filter(':hover')`，仅把悬停判断改为原生 `matches(':hover')`，不修改主题包、CSS 或文章。

发布工作流在部署前执行这些检查；浏览器结果默认写入已忽略的本地核验目录（全站图表工具可用 `BLOG_VERIFY_EVIDENCE_DIR` 指定目录，导航工具可用 `NAVBAR_EVIDENCE_DIR` 指定目录）。

部署后可对比线上全部 204 篇文章的标准化正文、标题、链接、图片与图表数量。核验不执行文章里的代码，只进行受限并发的只读请求：

```bash
python3 -I tools/check-online-content.py --base-url https://edwardccc.pages.dev --output tools/online-verification/content.json
```

图表工具默认只访问本地构建；指定线上地址后，浏览器仍只允许该站点来源，不向第三方图表服务发送源码。线上结果与截图写入已忽略的目录：

```bash
BLOG_VERIFY_BASE_URL=https://edwardccc.pages.dev BLOG_VERIFY_EVIDENCE_DIR=tools/online-verification/diagrams npm run test:diagrams
```

## 部署

架构：

```text
Pages CMS / 本地 git push
        │
        ▼
GitHub 仓库 cwh0704/edwardccc-blog (main)
        │  GitHub Actions: npm ci → hexo generate
        ▼
Cloudflare Pages 项目 edwardccc
        │
        ├── https://edwardccc.pages.dev
        └── https://edwardccc.is-a.dev (CNAME → pages.dev)
```

首次配置或 token 过期时，需要在 GitHub 仓库的 **Settings → Secrets and variables → Actions** 中设置：

- `CLOUDFLARE_API_TOKEN`：Cloudflare API Token，权限至少包含 **Account → Cloudflare Pages → Edit**
- `CLOUDFLARE_ACCOUNT_ID`：Cloudflare 账户 ID

然后手动运行一次 **Build and deploy** workflow，或推送任意提交。详细步骤见 [DEPLOY-CLOUDFLARE.md](DEPLOY-CLOUDFLARE.md)。

本地手动部署（可选）：

```bash
cp .env.example .env      # 填入 Cloudflare 凭据
./publish-cloudflare.sh
```

`.env` 已被 `.gitignore` 忽略，不要提交。

## 自定义域名

`edwardccc.is-a.dev` 已可通过 HTTPS 访问，`edwardccc.pages.dev` 保留为备用地址。域名注册记录见 [is-a-dev/register#65868](https://github.com/is-a-dev/register/pull/65868)，由账号本人维护；本仓库的自动化发布不修改注册 PR。

> is-a.dev 的服务条款明确禁止使用 AI 创建或修改注册 PR。该 PR 必须由账号本人提交和维护。

## 安全

- 仓库中不包含任何 API Token；`.env`、`.wrangler/`、`public/`、`node_modules/` 均已忽略。
- Cloudflare Token 建议设置为短期有效，只授予 Pages 编辑权限，用完可撤销重建。
- GitHub PAT 只用于本地推送/自动化配置，不要写进文件或提交历史。

## 素材与许可

- 头像：David Martinez，出自《Cyberpunk: Edgerunners》（Studio Trigger / Netflix / CD Projekt Red）。仅作个人博客头像使用，不主张版权；来源页：[AniYuki](https://aniyuki.com/david-martinez-avatar/)。
- 字体：Oxanium、JetBrains Mono，SIL Open Font License。
- 图标：Font Awesome Free，CC BY 4.0（图标）+ SIL OFL 1.1（字体）+ MIT（代码）。

## 常见问题

- **页面没有更新？** 检查 GitHub Actions 最近一次运行是否成功。
- **搜索没有结果？** 确认构建产物中存在 `public/search.xml`，并检查浏览器控制台。
- **想改导航/侧边栏/页脚？** 编辑 `_config.icarus.yml`。
- **想改视觉细节？** 编辑 `source/css/custom.css`；不要直接改 `node_modules`。
- **想加评论？** Icarus 支持多种评论系统；在 `_config.icarus.yml` 增加 `comment` 配置即可。当前为了保持纯静态和零成本，未启用评论。
