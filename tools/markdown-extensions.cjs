/* Extend the existing Marked renderer, not the theme or article sources. */
'use strict';
const crypto = require('node:crypto');
const path = require('node:path');
const parse5 = require('parse5');
const markedKatex = require('marked-katex-extension');
const markedFootnote = require('marked-footnote');
const KATEX_VERSION = '0.16.47';
const KATEX_ROUTE = `vendor/katex@${KATEX_VERSION}/`;
const MAX_MATH = 16384;

function escapedAt(source, index) {
  let slashes = 0;
  while (index > 0 && source[--index] === '\\') slashes++;
  return slashes % 2 === 1;
}

function checkMath(token) {
  if (token && token.text.length > MAX_MATH) throw new Error('Math expression exceeds the 16 KiB limit');
  return token;
}

function mathExtensions() {
  const { extensions } = markedKatex({ nonStandard: true, output: 'htmlAndMathml', throwOnError: true,
    trust: false, strict: 'warn', maxSize: 20, maxExpand: 1000 });
  const [inline, block] = extensions;
  const inlineTokenizer = inline.tokenizer;
  inline.tokenizer = function (source, tokens) {
    if (this.lexer.state.inRawBlock) return;
    const token = inlineTokenizer.call(this, source, tokens);
    if (!token) return;
    if (!token.displayMode) {
      const body = token.raw.slice(1, -1);
      // A single-dollar opener/closer cannot border whitespace. A closer followed by
      // an ASCII identifier/number is ambiguous with currency, SQL or shell variables.
      // Chinese prose can still sit directly beside formulas. Use \(…\) for ambiguity.
      if (/^\s|\s$/.test(body) || /[A-Za-z0-9_{(]/.test(source.charAt(token.raw.length))) return;
    }
    return checkMath(token);
  };
  inline.start = function (source) {
    for (let index = 0; index < source.length; index++) {
      if (source[index] === '$' && !escapedAt(source, index) && inline.tokenizer.call(this, source.slice(index), [])) return index;
    }
  };
  const blockTokenizer = block.tokenizer;
  block.tokenizer = function (source, tokens) {
    if (!source.startsWith('$$\n')) return;
    return checkMath(blockTokenizer.call(this, source, tokens));
  };
  const aliasInline = {
    name: 'backslashMath', level: 'inline',
    start(source) {
      for (let index = 0; index < source.length - 1; index++) {
        if (source[index] === '\\' && /[([]/.test(source[index + 1]) && !escapedAt(source, index)) return index;
      }
    },
    tokenizer(source) {
      if (this.lexer.state.inRawBlock || !/^\\[([]/.test(source)) return;
      const right = source[1] === '(' ? '\\)' : '\\]';
      let end = 2;
      while ((end = source.indexOf(right, end)) !== -1) {
        if (escapedAt(source, end)) { end += 2; continue; }
        const text = source.slice(2, end);
        if (!text.trim() || text.includes('\n')) return;
        return checkMath({ type: 'backslashMath', raw: source.slice(0, end + 2), text, displayMode: right === '\\]' });
      }
    },
    renderer: inline.renderer
  };
  const aliasBlock = {
    name: 'backslashDisplayMath', level: 'block',
    tokenizer(source) {
      const match = /^ {0,3}\\\[[ \t]*\n([\s\S]+?)\n {0,3}\\\][ \t]*(?:\n|$)/.exec(source);
      if (match) return checkMath({ type: 'backslashDisplayMath', raw: match[0], text: match[1].trim(), displayMode: true });
    },
    renderer: block.renderer
  };
  return { extensions: [...extensions, aliasInline, aliasBlock] };
}

function footnoteExtension() {
  // A static back-link label avoids the upstream renderer inserting a raw author
  // label into an HTML attribute. IDs remain encoded, and each reference is distinct.
  const extension = markedFootnote({ description: '脚注', refMarkers: true, headingClass: '', backRefLabel: '返回正文引用' });
  const reference = extension.extensions.find(item => item.name === 'footnoteRef');
  const tokenizer = reference.tokenizer;
  reference.tokenizer = function (source, tokens) {
    if (!this.lexer.state.inRawBlock) return tokenizer.call(this, source, tokens);
  };
  return extension;
}

function namespaceFootnotes(html, sourcePath, baseDir = '') {
  if (!/data-footnote(?:s|-ref|-backref)\b/.test(html) || !/\bid="footnote-/.test(html)) return html;
  const identity = sourcePath ? path.relative(baseDir || process.cwd(), sourcePath).split(path.sep).join('/') : html;
  const scope = crypto.createHash('sha256').update(identity).digest('hex').slice(0, 16);
  return html.replace(/\b(id|href|aria-describedby)="(#?)footnote-([^"]+)"/g,
    (_, attribute, hash, label) => `${attribute}="${hash}fn-${scope}-${label}"`);
}

function linkExcerptFootnotes(html) {
  if (!html.includes('</body>') || !html.includes('data-footnote-ref')) return html;
  const document = parse5.parse(html);
  const attr = (node, name) => node?.attrs?.find(item => item.name === name);
  const hasClass = (node, name) => (attr(node, 'class')?.value || '').split(/\s+/).includes(name);
  const descendants = root => {
    const result = [], stack = [root];
    while (stack.length) { const node = stack.pop(); result.push(node); stack.push(...(node.childNodes || [])); }
    return result;
  };
  let changed = false;
  for (const article of descendants(document).filter(node => node.tagName === 'article' && hasClass(node, 'article'))) {
    const nodes = descendants(article).filter(node => {
      if (node !== article && node.tagName === 'article' && hasClass(node, 'article')) return false;
      for (let parent = node.parentNode; parent && parent !== article; parent = parent.parentNode) {
        if (parent.tagName === 'article' && hasClass(parent, 'article')) return false;
      }
      return true;
    });
    const ids = new Set(nodes.map(node => attr(node, 'id')?.value).filter(Boolean));
    const link = nodes.find(node => node.tagName === 'a' && hasClass(node, 'article-more')) ||
      nodes.find(node => node.tagName === 'a' && node.parentNode?.tagName === 'h1');
    const url = attr(link, 'href')?.value.split('#')[0];
    if (!url || !/^\/(?!\/)/.test(url)) continue;
    for (const reference of nodes.filter(node => attr(node, 'data-footnote-ref'))) {
      const href = attr(reference, 'href');
      if (href?.value.startsWith('#fn-') && !ids.has(href.value.slice(1))) {
        href.value = url + href.value; changed = true;
      }
    }
  }
  return changed ? parse5.serialize(document) : html;
}

function injectKatexCSS(html, root = '/') {
  if (!html.includes('</head>') || html.includes('/' + KATEX_ROUTE + 'katex.min.css')) return html;
  const prefix = root.replace(/\/?$/, '/');
  // Present on non-math pages too: PJAX may enter a math article from any route.
  return html.replace('</head>', `<link rel="stylesheet" href="${prefix}${KATEX_ROUTE}katex.min.css">\n</head>`);
}

module.exports = { KATEX_VERSION, KATEX_ROUTE, mathExtensions, footnoteExtension, namespaceFootnotes, linkExcerptFootnotes, injectKatexCSS };
