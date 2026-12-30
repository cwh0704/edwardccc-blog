# 本轮质量检查证据

这些文件记录本轮本地修订与验证，不代表线上部署完成，也不代表所有外部组件都已实测。

- `baseline.json`：修订前 204 篇文章的字数、段落长度和原始 Front Matter，固定 55 篇薄文与 140 篇长段文章的范围。
- `diagram-migrations.json`：经过逐图确认的 17 处 ASCII 示意图迁移记录；真实终端表格、目录树、执行计划和错误定位输出不作为示意图迁移。
- `reflow*.json`：句子与列表留白修订记录。段落工具验证去除空白后的正文逐字符不变，保留代码、表格、Front Matter 和参考文档。
- `example-syntax.json`：Python AST 与 shell 语法检查。它不会执行基础设施命令，不证明 API、SQL 方言或性能正确。
- `java.json`、`data.json`、`cloud.json`、`ai.json`、`stream.json`：分组的实验说明，区分实际运行、预期输出、离线模型和真实框架环境。是否存在、具体完成状态以文件内容为准。
- `browser.json` 与 `screenshots/`：浏览器检查完成后生成，记录本地站点的 SVG、桌面/窄屏和 PJAX 验证。完整 SVG 与视口截图各有用途；截图不能替代完整原图。

自动检查命令：`npm run lint:quality`、`npm run test:quality-tools`；站点构建后执行 `npm run test:diagrams`。最终汇总见仓库根目录 `POST-QUALITY-REPORT.md`（收尾时生成）。
