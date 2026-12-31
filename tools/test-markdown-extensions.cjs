'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Marked } = require('marked');
const { mathExtensions, footnoteExtension, namespaceFootnotes, linkExcerptFootnotes, injectKatexCSS } = require('./markdown-extensions.cjs');

function render(source, file = '/site/source/_posts/example.md') {
  const renderer = new Marked().use(mathExtensions(), footnoteExtension());
  return namespaceFootnotes(renderer.parse(source), file, '/site/');
}
const count = html => (html.match(/class="katex"/g) || []).length;

test('renders adjacent Chinese prose and GraphRAG-style subscripts at build time', () => {
  const source = '社区数$C$，报告$T_r$，预算$B$，提示$T_p$，输出$T_{mo}$，比例$r$。\n\n参数 $T_r = 800$、$B = 8,000$、$T_p = 500$、$T_{mo} = 400$、$r = 0.25$。';
  const html = render(source);
  assert.equal(count(html), 11);
  assert.match(html, /katex-mathml/);
  assert.match(html, /annotation encoding="application\/x-tex">T_\{mo\}/);
  assert.match(html, /社区数/);
  assert.equal(count(render('分组 $(a+b)^2$ 和 ${x+y}$。')), 2);
});

test('supports inline and display dollar/backslash delimiters before Markdown escaping', () => {
  const html = render('内联 $x^2$ 和 \\(\\frac{1}{2}\\)。\n\n$$\n\\sum_{i=1}^n i = \\frac{n(n+1)}{2}\n$$\n\n\\[\n\\begin{aligned}a&=b+c\\\\d&=e\\end{aligned}\n\\]\n\n独立 \\[x+y\\]。');
  assert.equal(count(html), 5);
  assert.equal((html.match(/class="katex-display"/g) || []).length, 3);
  assert.ok(!html.includes('\\('));
});

test('preserves inline, fenced, indented and raw-HTML code that looks like math/footnotes', () => {
  const html = render('`shop\\\\..*:$pk$` `$Proxy` `$$EnhancerBySpringCGLIB` `[^same]`\n\n```sql\nSELECT $1, $2, \'$x$\';\n```\n\n~~~bash\nprintf \'lab:bucket:$bucket\'\nverify\\(\n~~~\n\n    $x$ [^same]\n\n<pre><code>$x$ [^same]</code></pre>\n\n<code>$x$ [^same]</code>\n\n正常[^same]。\n\n[^same]: 脚注内容。');
  assert.equal(count(html), 0);
  assert.match(html, /\$pk\$/);
  assert.match(html, /\$\$EnhancerBySpringCGLIB/);
  assert.match(html, /lab:bucket:\$bucket/);
  assert.equal((html.match(/data-footnote-ref/g) || []).length, 1);
});

test('preserves escapes, currency, SQL placeholders, shell substitutions and incomplete math', () => {
  const source = '价格 $5 和 $10，参数 $1、$2。变量 $HOME/$USER、${HOME}/${USER}、$(date)。转义 \\$x\\$，孤立 $。\n\n`\\(x\\)`\n\n未闭合 \\(x 和 $$，尾部 $。';
  const html = render(source);
  assert.equal(count(html), 0);
  assert.match(html, /\$5 和 \$10/);
  assert.match(html, /\$1、\$2/);
  assert.match(html, /\$HOME\/\$USER/);
  assert.match(html, /\$\{HOME\}/);
  assert.equal(count(render('无效 $ 后仍有 $x$。')), 1);
});

test('math never enables external HTML, links, graphics or unbounded macro expansion', () => {
  const html = render('$\\href{javascript:alert(1)}{unsafe}$ $\\includegraphics{https://invalid.example/a.png}$');
  assert.ok(!/<a\b|<img\b|<script\b/.test(html));
  assert.throws(() => render('$\\notARealCommand{x}$'), /ParseError|Undefined control sequence/);
  assert.throws(() => render('$\\def\\a{\\a}\\a$'), /Too many expansions/);
  assert.throws(() => render('$' + 'x'.repeat(16385) + '$'), /16 KiB/);
});

test('renders repeated footnotes, multiple paragraphs, nested Markdown and every backlink', () => {
  const html = render('第一次[^note]，第二次[^note]，另一个[^other]，第三次[^note]。\n\n[^note]: **强调**与 $x^2$。\n\n    第二段和 `code`。\n\n    - 条目一\n    - 条目二\n\n[^other]: 另一个脚注。');
  assert.equal((html.match(/data-footnote-ref/g) || []).length, 4);
  assert.equal((html.match(/data-footnote-backref/g) || []).length, 4);
  assert.match(html, /<strong>强调<\/strong>/);
  assert.match(html, /第二段/);
  assert.equal(count(html), 1);
  assert.match(html, /ref-note-2/);
  assert.match(html, /ref-note-3/);
  assert.match(html, />\[1\]<\/a>/);
  assert.match(html, /aria-label="返回正文引用"/);
});

test('article namespaces avoid collisions and stay stable across re-renders/PJAX', () => {
  const markdown = '正文[^1]。\n\n[^1]: 解释。';
  const first = render(markdown, '/site/source/_posts/a.md');
  const second = render(markdown, '/site/source/_posts/b.md');
  const ids = html => [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
  assert.notDeepEqual(ids(first), ids(second));
  assert.equal(new Set([...ids(first), ...ids(second)]).size, 6);
  assert.equal(first, render(markdown, '/site/source/_posts/a.md'));
  assert.equal(namespaceFootnotes(first, '/site/source/_posts/a.md', '/site/'), first);
  for (const match of first.matchAll(/(?:href="#|aria-describedby=")([^"]+)"/g)) assert.ok(ids(first).includes(match[1]));
});

test('unknown references and escaped/code markers stay literal; footnote state is per document', () => {
  assert.ok(!render('未知[^missing]。').includes('data-footnotes'));
  assert.match(render('未知[^missing]。'), /\[\^missing\]/);
  assert.equal((render('正文[^a]。\n\n[^a]: 注释。').match(/data-footnote-ref/g) || []).length, 1);
  assert.ok(!render('下一篇正文[^a]。').includes('data-footnotes'));
  assert.equal((render('正文[^b]。\n\n[^b]: 注释。').match(/>\[1\]<\/a>/g) || []).length, 1);
});

test('footnote labels cannot inject markup or attributes', () => {
  const html = render('正文[^x" onmouseover="alert(1)]。\n\n[^x" onmouseover="alert(1)]: 安全内容。');
  assert.ok(!/\sonmouseover=|<script/.test(html));
  assert.match(html, /%22/);
});

test('excerpt footnotes link to full articles, without changing local complete footnotes', () => {
  const html = '<html><body><article class="article"><div class="content"><a id="fn-a-ref-1" href="#fn-a-1" data-footnote-ref>[1]</a></div><a class="article-more" href="/posts/a/#more">阅读全文</a></article>' +
    '<article class="article"><div class="content"><a href="#fn-b-1" data-footnote-ref>[1]</a><li id="fn-b-1">完整脚注</li></div><a class="article-more" href="/posts/b/#more">阅读全文</a></article></body></html>';
  const result = linkExcerptFootnotes(html);
  assert.match(result, /href="\/posts\/a\/#fn-a-1"/);
  assert.match(result, /href="#fn-b-1"/);
  assert.equal(linkExcerptFootnotes(result), result);
});

test('loads only self-hosted KaTeX CSS once, including non-math entry pages', () => {
  const original = '<html><head></head><body>普通页面</body></html>';
  const html = injectKatexCSS(original, '/blog/');
  assert.match(html, /href="\/blog\/vendor\/katex@0.16.47\/katex.min.css"/);
  assert.equal(injectKatexCSS(html, '/blog/'), html);
  assert.equal(injectKatexCSS('<p>片段</p>'), '<p>片段</p>');
  assert.ok(!html.includes('https://'));
});
