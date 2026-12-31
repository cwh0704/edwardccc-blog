'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const viewer = require('../source/js/diagram-viewer.js');

test('gallery caption text is escaped rather than interpreted as HTML', () => {
  assert.equal(viewer.escapeHtml('<img src=x onerror="alert(1)"> & \'title\''),
    '&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; &#39;title&#39;');
});

test('caption escaping preserves ordinary Chinese titles', () => {
  assert.equal(viewer.escapeHtml('缓存与数据库：完整请求流程'), '缓存与数据库：完整请求流程');
});

test('original downloads use a descriptive filename and original format', () => {
  assert.equal(viewer.downloadName('请求与缓存', 'svg'), '请求与缓存.svg');
  assert.equal(viewer.downloadName('完整 PlantUML 图片', 'png'), '完整 PlantUML 图片.png');
});

test('download filenames cannot contain path separators or control characters', () => {
  assert.equal(viewer.downloadName('../a\\b:*?"<>|\n', 'svg'), '..-a-b--------.svg');
});

test('empty titles use a safe fallback and long titles are bounded', () => {
  assert.equal(viewer.downloadName('   ', 'svg'), 'diagram.svg');
  assert.equal(viewer.downloadName('图'.repeat(100), 'svg'), '图'.repeat(70) + '.svg');
});

test('viewer exports adaptation hooks, not a custom camera or toolbar API', () => {
  for (const name of ['start', 'scan', 'mount']) assert.equal(typeof viewer[name], 'function');
  assert.equal(viewer.fitCamera, undefined); assert.equal(viewer.zoomAtPoint, undefined);
});
