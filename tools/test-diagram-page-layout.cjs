'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const parse5 = require('parse5');
const sandbox = { require, Buffer, hexo: { extend: { filter: { register() {} } } } };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'article-layout.js'), 'utf8'), sandbox);
const adjust = sandbox.adjustLayout;

function html(content, categories = true) {
  return '<!doctype html><html><head><title>Fixture</title></head><body class="is-2-column">' +
    '<nav><div class="container">Header</div></nav><section class="section"><div class="container"><div class="columns">' +
    '<div class="column column-left"><div class="card widget" data-type="profile">Profile</div>' +
    '<div id="toc" class="card widget" data-type="toc">TOC</div>' +
    (categories ? '<div class="card widget" data-type="categories">Categories</div>' : '') +
    '</div><div class="column column-main"><div class="card"><article class="article"><div class="content">' + content +
    '</div></article></div></div></div></div></section><footer><div class="container">Footer</div></footer></body></html>';
}
function nodes(root, tag) {
  const result = [];
  function visit(node) { if (node.tagName === tag) result.push(node); for (const child of node.childNodes || []) visit(child); }
  visit(root); return result;
}

test('widening does not depend on a categories widget and is idempotent', () => {
  const result = adjust(html('<figure class="article-diagram"></figure>', false), true);
  assert.equal(result.diagramWide, true); assert.equal(result.categoriesHidden, false);
  assert.ok(result.html.includes('container article-diagram-layout'));
  assert.equal(adjust(result.html, true).html, null);
});

test('only the article container is widened, leaving header/footer/profile/TOC intact', () => {
  const result = adjust(html('<figure class="article-diagram"></figure>'), true);
  assert.equal(result.categoriesHidden, true); assert.ok(!result.html.includes('data-type="categories"'));
  assert.ok(result.html.includes('data-type="profile"') && result.html.includes('data-type="toc"'));
  const doc = parse5.parse(result.html);
  assert.equal(nodes(doc, 'nav')[0].childNodes[0].attrs[0].value, 'container');
  assert.equal(nodes(doc, 'footer')[0].childNodes[0].attrs[0].value, 'container');
});

test('diagram-free articles and About never receive the wide class', () => {
  const ordinary = adjust(html('<p>Ordinary article</p>'), true);
  const about = adjust(html('<figure class="article-diagram"></figure>'), false);
  assert.equal(ordinary.diagramWide, false); assert.equal(about.diagramWide, false);
  assert.ok(!ordinary.html.includes('article-diagram-layout') && !about.html.includes('article-diagram-layout'));
});

test('explicit local image diagrams also receive the wide class', () => {
  assert.equal(adjust(html('<img data-diagram="plantuml" src="/img/complete.svg" alt="Complete diagram">'), true).diagramWide, true);
  assert.equal(adjust(html('<img src="/img/photo.png" alt="Ordinary photo">'), true).diagramWide, false);
});

const filters = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'diagrams.js'), 'utf8'), {
  require, hexo: { extend: { filter: { register(name, callback) { filters[name] = callback; } } } }
});

test('viewer is injected before Mermaid on every page, with a configured root', () => {
  const inject = filters['after_render:html'];
  const result = inject.call({ config: { root: '/blog/' } }, '<html><body>Page</body></html>');
  assert.ok(result.includes('src="/blog/js/diagram-viewer.js"'));
  assert.ok(result.indexOf('diagram-viewer.js') < result.indexOf('/js/diagrams.js'));
  assert.equal((result.match(/diagram-viewer\.js/g) || []).length, 1);
  assert.equal(inject.call({ config: { root: '/blog/' } }, result).match(/diagram-viewer\.js/g).length, 1);
});

test('already-present Mermaid bootstrap still gains an earlier viewer, not a duplicate', () => {
  const inject = filters['after_render:html'];
  const result = inject.call({ config: {} }, '<body><script defer src="/js/diagrams.js"></script></body>');
  assert.ok(result.indexOf('diagram-viewer.js') < result.indexOf('/js/diagrams.js'));
  assert.equal((result.match(/\/js\/diagrams\.js/g) || []).length, 1);
});
