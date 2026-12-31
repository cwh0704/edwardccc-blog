'use strict';
// Regression for the reported article-width/oversized-cover and custom-toolbar symptoms.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { createServer } = require('./check-diagrams.cjs');
const root = path.resolve(__dirname, '..');
const evidence = path.resolve(root, process.env.ARTICLE_UI_EVIDENCE_DIR || 'tools/online-verification/article-gallery/layout');
assert.ok(evidence.startsWith(root + path.sep));
const article = '/2026/12/15/kubernetes-inplace-pod-resize/';
async function measure(page, base, route) {
  const response = await page.goto(base + route, { waitUntil: 'load', timeout: 120000 });
  assert.equal(response.status(), 200);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForFunction(() => [...document.querySelectorAll('.column-main > .card, .column-left > .card')]
    .filter(node => node.offsetWidth > 0 && node.offsetHeight > 0).every(node => {
      const style = getComputedStyle(node), matrix = new DOMMatrixReadOnly(style.transform);
      return Number(style.opacity) > 0.99 && Math.abs(matrix.a - 1) < 0.00001 && Math.abs(matrix.d - 1) < 0.00001;
    }));
  if (route === article) await page.waitForFunction(() => document.querySelector('.article-diagram[data-viewer-ready]'));
  return page.evaluate(() => {
    const box = selector => { const r = document.querySelector(selector).getBoundingClientRect(); return { left: r.left, width: r.width, height: r.height }; };
    return { container: box('body > .section > .container'), sidebar: box('.column-left'), main: box('.column-main'),
      cover: box('.column-main > .card .card-image'),
      customButtons: document.querySelectorAll('.diagram-button').length,
      customToolbars: document.querySelectorAll('.diagram-toolbar').length,
      customLayers: document.querySelectorAll('.diagram-layer').length,
      wideClass: Boolean(document.querySelector('.article-diagram-layout')),
      profile: Boolean(document.querySelector('.column-left .widget[data-type="profile"]')),
      toc: Boolean(document.querySelector('.column-left .widget[data-type="toc"]')),
      overflow: document.documentElement.scrollWidth - innerWidth };
  });
}
async function main() {
  fs.mkdirSync(evidence, { recursive: true });
  const configured = process.env.BLOG_VERIFY_BASE_URL;
  let server, browser, base;
  if (configured) {
    const url = new URL(configured); assert.equal(url.protocol, 'https:');
    assert.ok(!url.username && !url.password && url.pathname === '/' && !url.search && !url.hash); base = url.origin;
  } else { server = createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); base = 'http://127.0.0.1:' + server.address().port; }
  const rows = [], errors = [], failures = [];
  try {
    browser = await chromium.launch({ args: ['--no-sandbox'],
      ...(process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {}) });
    const page = await browser.newPage(); page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => { const url = new URL(route.request().url());
      return url.origin === base || ['data:', 'blob:'].includes(url.protocol) ? route.continue() : route.abort(); });
    for (const viewport of [{ width: 1024, height: 768 }, { width: 1366, height: 640 }, { width: 1600, height: 900 }]) {
      await page.setViewportSize(viewport);
      const home = await measure(page, base, '/'), post = await measure(page, base, article);
      const row = { viewport, home, post }; rows.push(row);
      if (Math.abs(home.container.width - post.container.width) > 2 || Math.abs(home.container.left - post.container.left) > 2) {
        failures.push(`${viewport.width}: article container differs from homepage (${post.container.width} versus ${home.container.width})`);
      }
      if (Math.abs(home.sidebar.width - post.sidebar.width) > 2 || Math.abs(home.main.width - post.main.width) > 2) {
        failures.push(`${viewport.width}: article column ratio differs from the normal layout`);
      }
      if (Math.abs(home.cover.height - post.cover.height) > 2) failures.push(`${viewport.width}: article cover enlarged (${post.cover.height} versus ${home.cover.height})`);
      if (post.customButtons || post.customToolbars || post.customLayers) failures.push(`${viewport.width}: custom viewer UI is still present`);
      if (post.wideClass) failures.push(`${viewport.width}: diagram-only wide class is still present`);
      if (!post.profile || !post.toc || post.overflow > 2) failures.push(`${viewport.width}: profile/TOC or page overflow regression`);
      await page.screenshot({ path: path.join(evidence, `article-${viewport.width}.png`) });
      console.log('MEASURE', viewport.width, JSON.stringify({ home: home.container, article: post.container,
        homeCoverHeight: home.cover.height, articleCoverHeight: post.cover.height, customButtons: post.customButtons }));
    }
    fs.writeFileSync(path.join(evidence, 'layout.json'), JSON.stringify({ base, rows, failures, errors }, null, 2) + '\n');
    assert.deepEqual(errors, []); assert.deepEqual(failures, [], 'Article layout and built-in viewer UI regression');
    console.log('PASS article width, cover ratio, profile/TOC and no custom viewer buttons');
  } finally { if (browser) await browser.close(); if (server) await new Promise(resolve => server.close(resolve)); }
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
