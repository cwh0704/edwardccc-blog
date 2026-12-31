/* Build-time KaTeX and Markdown footnotes; preserve the installed Hexo Marked renderer. */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { KATEX_ROUTE, mathExtensions, footnoteExtension, namespaceFootnotes, linkExcerptFootnotes, injectKatexCSS } = require('../tools/markdown-extensions.cjs');

// hexo-renderer-marked resets Marked's extensions for every parse, then calls this hook.
// Create a fresh footnote extension each time so definitions and numbering cannot leak.
hexo.extend.filter.register('marked:use', function (use) {
  use(mathExtensions());
  use(footnoteExtension());
});

// Namespace the article before it is sliced into excerpts or embedded in listing pages.
// Full-page postprocessing cannot distinguish several articles with the same label.
hexo.extend.filter.register('after_post_render', function (data) {
  const source = data.full_source || (data.source && path.resolve(this.source_dir, data.source));
  data.content = namespaceFootnotes(data.content, source, this.base_dir);
  return data;
}, 5);

hexo.extend.filter.register('after_render:html', function (html, data) {
  if (!html) return html;
  html = namespaceFootnotes(html, data?.path, this.base_dir);
  html = linkExcerptFootnotes(html);
  return injectKatexCSS(html, this.config.root || '/');
});

hexo.extend.filter.register('after_generate', function () {
  const dist = path.join(this.base_dir, 'node_modules', 'katex', 'dist');
  this.route.set(KATEX_ROUTE + 'katex.min.css', fs.readFileSync(path.join(dist, 'katex.min.css')));
  for (const name of fs.readdirSync(path.join(dist, 'fonts'))) {
    if (/\.(?:woff2?|ttf)$/.test(name)) this.route.set(KATEX_ROUTE + 'fonts/' + name, fs.readFileSync(path.join(dist, 'fonts', name)));
  }
  this.route.set(KATEX_ROUTE + 'LICENSE', fs.readFileSync(path.join(this.base_dir, 'node_modules', 'katex', 'LICENSE')));
  this.log.info('markdown: registered local KaTeX stylesheet, fonts and license; formulas and footnotes render at build time');
}, 5);
