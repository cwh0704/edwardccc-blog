/* Post-processing for generated HTML.
 *
 * - Article pages: remove the left sidebar (profile + categories), move the TOC
 *   card into a fixed floating aside outside the content column, and widen the
 *   article column to full width.
 * - About page: remove the categories widget but keep profile and TOC.
 *
 * Runs after Hexo writes the public directory. The transform is idempotent.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const parse5 = require('parse5');

function attrsOf(node) {
  const out = {};
  if (node && Array.isArray(node.attrs)) {
    for (const a of node.attrs) out[a.name] = a.value;
  }
  return out;
}

function hasClass(node, cls) {
  if (!node || !Array.isArray(node.attrs)) return false;
  const c = attrsOf(node)['class'] || '';
  return c.split(/\s+/).includes(cls);
}

function getAttr(node, name) {
  if (!node || !Array.isArray(node.attrs)) return undefined;
  const found = node.attrs.find(a => a.name === name);
  return found ? found.value : undefined;
}

function setAttr(node, name, value) {
  if (!Array.isArray(node.attrs)) node.attrs = [];
  const found = node.attrs.find(a => a.name === name);
  if (found) found.value = value;
  else node.attrs.push({ name, value });
}

function findFirst(root, pred) {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (!node) continue;
    if (node.tagName && pred(node)) return node;
    const kids = node.childNodes || [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
  return null;
}

function buildParents(root, map) {
  const kids = root.childNodes || [];
  for (const child of kids) {
    map.set(child, root);
    buildParents(child, map);
  }
}

function removeNode(node, parents) {
  const parent = parents.get(node);
  if (!parent || !Array.isArray(parent.childNodes)) return;
  parent.childNodes = parent.childNodes.filter(c => c !== node);
}

function element(tag, attrs, children) {
  return {
    nodeName: tag,
    tagName: tag,
    attrs: Object.entries(attrs || {}).map(([name, value]) => ({ name, value })),
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    childNodes: children || [],
    parentNode: null
  };
}

function text(value) {
  return { nodeName: '#text', value, parentNode: null };
}

function transformPost(html) {
  const doc = parse5.parse(html);
  const body = findFirst(doc, n => n.tagName === 'body');
  if (!body) return null;
  if (findFirst(doc, n => hasClass(n, 'floating-toc'))) return null; // already done

  const left = findFirst(doc, n => n.tagName === 'div' && hasClass(n, 'column-left'));
  if (!left) return null;

  const parents = new Map();
  buildParents(doc, parents);

  const toc = findFirst(left, n => hasClass(n, 'widget') && getAttr(n, 'data-type') === 'toc')
    || findFirst(left, n => getAttr(n, 'id') === 'toc');
  if (toc) {
    removeNode(toc, parents);
    const toggle = element('button', {
      class: 'floating-toc-toggle',
      type: 'button',
      'aria-controls': 'toc',
      'aria-expanded': 'false'
    }, [text('目录')]);
    const aside = element('aside', {
      class: 'floating-toc',
      id: 'floating-toc',
      'aria-label': '文章目录'
    }, [toggle, toc]);
    body.childNodes = body.childNodes || [];
    body.childNodes.push(aside);
  }

  removeNode(left, parents);

  const main = findFirst(doc, n => hasClass(n, 'column-main'));
  if (main) {
    const cleaned = (getAttr(main, 'class') || '')
      .replace(/\bis-8-(?:tablet|desktop|widescreen)\b/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    setAttr(main, 'class', cleaned + ' is-12 article-full');
  }

  const bodyClass = (getAttr(body, 'class') || '').replace(/\bis-2-column\b/g, 'is-1-column');
  setAttr(body, 'class', bodyClass);

  return parse5.serialize(doc);
}

function transformAbout(html) {
  const doc = parse5.parse(html);
  const left = findFirst(doc, n => n.tagName === 'div' && hasClass(n, 'column-left'));
  if (!left) return null;
  const parents = new Map();
  buildParents(doc, parents);
  const categories = findFirst(left, n => hasClass(n, 'widget') && getAttr(n, 'data-type') === 'categories');
  if (!categories) return null;
  removeNode(categories, parents);
  return parse5.serialize(doc);
}

function readRoute(route, routePath) {
  return new Promise((resolve, reject) => {
    const stream = route.get(routePath);
    if (typeof stream === 'string') return resolve(stream);
    if (Buffer.isBuffer(stream)) return resolve(stream.toString('utf8'));
    const chunks = [];
    stream.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}

hexo.extend.filter.register('after_generate', function () {
  const route = hexo.route;
  const paths = route.list().filter(p =>
    /^\d{4}\/\d{2}\/\d{2}\/[^/]+\/index\.html$/.test(p) || p === 'about/index.html'
  );

  let posts = 0;
  let about = 0;
  return Promise.all(paths.map(async p => {
    // Read from route list snapshot; ignore routes already rewritten or removed.
    let html;
    try {
      html = await readRoute(route, p);
    } catch (err) {
      return;
    }
    const isPost = p !== 'about/index.html';
    const out = isPost ? transformPost(html) : transformAbout(html);
    if (out) {
      route.set(p, out);
      if (isPost) posts++;
      else about++;
    }
  })).then(() => {
    hexo.log.info('article-layout: transformed %d posts, %d about page%s', posts, about, about === 1 ? '' : 's');
  });
});
