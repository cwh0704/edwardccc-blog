/* Generated article/About layouts retain the profile and TOC, without categories.
 * Article width and cover sizing remain the theme's normal layout. Idempotent.
 */
'use strict';

const parse5 = require('parse5');

function hasClass(node, cls) {
  const value = getAttr(node, 'class') || '';
  return value.split(/\s+/).includes(cls);
}

function getAttr(node, name) {
  return node?.attrs?.find(attr => attr.name === name)?.value;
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
  for (const child of root.childNodes || []) {
    map.set(child, root);
    buildParents(child, map);
  }
}

function adjustLayout(html) {
  const doc = parse5.parse(html);
  const parents = new Map();
  buildParents(doc, parents);
  let changed = false, categoriesHidden = false;
  const left = findFirst(doc, node => hasClass(node, 'column-left'));
  const categories = left && findFirst(left, node => hasClass(node, 'widget') && getAttr(node, 'data-type') === 'categories');
  if (categories) {
    const parent = parents.get(categories);
    if (parent?.childNodes) {
      parent.childNodes = parent.childNodes.filter(child => child !== categories);
      changed = categoriesHidden = true;
    }
  }
  return { html: changed ? parse5.serialize(doc) : null, categoriesHidden };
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
  let hidden = 0;
  return Promise.all(paths.map(async p => {
    let html;
    try { html = await readRoute(route, p); } catch (_) { return; }
    const out = adjustLayout(html);
    if (out.html) route.set(p, out.html);
    if (out.categoriesHidden) hidden++;
  })).then(() => {
    hexo.log.info('article-layout: hid categories on %d pages; preserved normal article widths', hidden);
  });
});
