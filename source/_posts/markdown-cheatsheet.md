---
title: Markdown 写作速查
date: 2026-12-10 20:30:00
updated: 2026-12-10 20:30:00
description: 写博客最常用的 Markdown 语法，一页速查。
categories:
  - 工具
tags:
  - Markdown
  - 写作
cover: /img/cover-2.svg
top_img: /img/cover-2.svg
---

写博客的大部分时间应该花在思考上，而不是排版上。Markdown 的价值就在于此：用很少的标记，让文字保持干净、结构清晰。

这篇把最常用的语法整理成一页速查，也顺便当作本站的排版示例。

## 标题

用 `#` 表示层级，最多六级：

```markdown
# 一级标题
## 二级标题
### 三级标题
```

## 强调

```markdown
**加粗**
*斜体*
~~删除线~~
`行内代码`
```

效果：**加粗**、*斜体*、~~删除线~~、`行内代码`。

## 列表

无序列表用 `-`，有序列表用数字：

```markdown
- 第一项
- 第二项
  - 嵌套项

1. 第一步
2. 第二步
```

## 链接与图片

```markdown
[链接文字](https://example.com)
![图片描述](/img/cover-1.svg)
```

## 引用

```markdown
> 学而不思则罔，思而不学则殆。
```

> 学而不思则罔，思而不学则殆。

## 表格

```markdown
| 工具 | 用途 | 是否免费 |
| --- | --- | --- |
| Hexo | 静态站点生成 | 是 |
| GitHub Pages | 静态托管 | 是 |
```

| 工具 | 用途 | 是否免费 |
| --- | --- | --- |
| Hexo | 静态站点生成 | 是 |
| GitHub Pages | 静态托管 | 是 |

## 代码块

用三个反引号包起来，并标注语言，就能获得语法高亮：

```javascript
const posts = ['hello', 'world'];
console.log(posts.map((post) => post.toUpperCase()));
```

## 在 Hexo 中新建文章

一条命令就能创建带 front matter 的文章文件：

```bash
npx hexo new post "文章标题"
```

front matter 里常用的字段：

```yaml
title: 文章标题
date: 2026-12-01 10:00:00
tags:
  - 随笔
categories:
  - 随笔
description: 一句话摘要，会显示在首页和搜索结果里。
```

## 小结

Markdown 的语法不多，记住上面这些就够写了。剩下的精力，留给内容本身。
