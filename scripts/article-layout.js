/* Post-processing for generated HTML.
 *
 * Article pages and the About page share the left sidebar with the profile
 * widget and TOC; the categories widget is only shown on the home page and
 * other listing pages, so remove it from these two layouts.
 *
 * Runs after Hexo builds routes and before files are written. Idempotent.
 */
'use strict';

const parse5 = require('parse5');

function hasClass(node, cls) {
  if (!node || !Array.isArray(node.attrs)) return false;
  const c = (node.attrs.find(a => a.name === 'class') || {}).value || '';
  return c.split(/\s+/).includes(cls);
}

function getAttr(node, name) {
  if (!node || !Array.isArray(node.attrs)) return undefined;
  const found = node.attrs.find(a => a.name === name);
  return found ? found.value : undefined;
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

function removeCategories(html) {
  const doc = parse5.parse(html);
  const left = findFirst(doc, n => n.tagName === 'div' && hasClass(n, 'column-left'));
  if (!left) return null;
  const parents = new Map();
  buildParents(doc, parents);
  const categories = findFirst(left, n => hasClass(n, 'widget') && getAttr(n, 'data-type') === 'categories');
  if (!categories) return null;
  const parent = parents.get(categories);
  if (!parent || !Array.isArray(parent.childNodes)) return null;
  parent.childNodes = parent.childNodes.filter(c => c !== categories);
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

  let changed = 0;
  return Promise.all(paths.map(async p => {
    let html;
    try {
      html = await readRoute(route, p);
    } catch (err) {
      return;
    }
    const out = removeCategories(html);
    if (out) {
      route.set(p, out);
      changed++;
    }
  })).then(() => {
    hexo.log.info('article-layout: hid categories widget on %d pages', changed);
  });
});
