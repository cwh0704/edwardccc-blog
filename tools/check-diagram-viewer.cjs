'use strict';
// Drive the real generated site. Image fixtures test the shared viewer, not a PlantUML renderer.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { createServer } = require('./check-diagrams.cjs');
const { camera, paint, waitReady, downloadAsset } = require('./diagram-viewer-checks.cjs');
const root = path.resolve(__dirname, '..');
const evidence = path.resolve(root, process.env.DIAGRAM_VIEWER_EVIDENCE_DIR || 'tools/online-verification/diagram-viewer');
assert.ok(evidence.startsWith(root + path.sep), 'Evidence must stay inside this checkout');
const article = '/2026/12/15/kubernetes-inplace-pod-resize/';
const errors = [], failures = [], results = [];

function near(a, b, tolerance = 0.01) { assert.ok(Math.abs(a - b) <= tolerance, `${a} != ${b}`); }
async function configure(page, base) {
  page.on('pageerror', error => errors.push({ url: page.url(), message: error.message, stack: error.stack }));
  page.on('response', response => {
    if (new URL(response.url()).origin === base && response.status() >= 400) failures.push(response.url());
  });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === base || ['data:', 'blob:'].includes(url.protocol)) return route.continue();
    return route.abort();
  });
}
async function openArticle(page, base, viewport) {
  await page.setViewportSize(viewport);
  const response = await page.goto(base + article, { waitUntil: 'commit', timeout: 120000 });
  assert.equal(response.status(), 200); await waitReady(page);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForFunction(() => Number(getComputedStyle(document.querySelector('.column-main > .card')).opacity) >= 0.99);
  assert.equal(await page.locator('.mermaid svg').count(), 1);
  assert.equal(await page.locator('.article-diagram .diagram-toolbar').count(), 1);
  const entryVisible = await page.evaluate(() => {
    const node = document.querySelector('.mermaid svg .node').getBoundingClientRect();
    const viewport = document.querySelector('.diagram-viewport').getBoundingClientRect();
    const x = node.left + node.width / 2, y = node.top + node.height / 2;
    return x >= viewport.left && x <= viewport.right && y >= viewport.top && y <= viewport.bottom;
  });
  assert.equal(entryVisible, true, 'Readable default hid the entry node');
  const layout = await page.evaluate(() => ({
    width: document.querySelector('body > .section > .container').getBoundingClientRect().width,
    sidebar: document.querySelector('.column-left').getBoundingClientRect().width,
    canvas: document.querySelector('.diagram-viewport').clientWidth,
    wide: document.querySelector('body > .section > .container').classList.contains('article-diagram-layout'),
    overflow: document.documentElement.scrollWidth - innerWidth,
    profile: Boolean(document.querySelector('.column-left .widget[data-type="profile"]')),
    toc: Boolean(document.querySelector('.column-left .widget[data-type="toc"]'))
  }));
  assert.equal(layout.wide, true); assert.ok(layout.profile && layout.toc); assert.ok(layout.overflow <= 2);
  if (viewport.width >= 1024) { near(layout.sidebar, 280, 1); assert.ok(layout.canvas >= (viewport.width === 1024 ? 610 : 1000)); }
  return layout;
}
async function interaction(page, base, viewport) {
  const layout = await openArticle(page, base, viewport);
  const host = page.locator('.article-diagram'), surface = host.locator('.diagram-viewport');
  const initial = await camera(surface);
  assert.ok(initial.scale >= (viewport.width < 600 ? 1 : 0.875));
  await host.locator('[data-action="zoom-in"]').click(); await paint(page);
  assert.ok((await camera(surface)).scale > initial.scale);
  await host.locator('[data-action="zoom-out"]').click(); await paint(page); near((await camera(surface)).scale, initial.scale);
  await surface.press('Equal'); await paint(page); assert.ok((await camera(surface)).scale > initial.scale);
  const beforeArrow = await camera(surface); await surface.press('ArrowRight'); await paint(page);
  assert.ok((await camera(surface)).x < beforeArrow.x);
  await surface.press('0'); await paint(page); assert.equal((await camera(surface)).scale, 1);
  await surface.scrollIntoViewIfNeeded();
  let box = await surface.boundingBox(), x = box.x + box.width / 2, y = box.y + box.height / 2;
  const beforeDrag = await camera(surface);
  await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + 70, y + 45, { steps: 10 }); await page.mouse.up();
  await paint(page); const dragged = await camera(surface);
  assert.ok(dragged.x - beforeDrag.x > 30 && dragged.y - beforeDrag.y > 20, 'Mouse drag did not pan the diagram');
  await surface.scrollIntoViewIfNeeded(); box = await surface.boundingBox(); x = box.x + box.width / 2; y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  const beforeWheel = await camera(surface), scroll = await page.evaluate(() => scrollY);
  await page.mouse.wheel(0, 130);
  await page.waitForFunction(previous => scrollY > previous + 20, scroll, { timeout: 5000 });
  near((await camera(surface)).scale, beforeWheel.scale);
  await surface.scrollIntoViewIfNeeded(); box = await surface.boundingBox(); await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.keyboard.down('Control'); await page.mouse.wheel(0, -150); await page.keyboard.up('Control');
  await page.waitForFunction(old => Number(document.querySelector('.diagram-viewport').dataset.scale) > old, beforeWheel.scale);
  near(await page.evaluate(() => visualViewport.scale), 1);
  await surface.press('Home'); await paint(page);
  const fit = await camera(surface), size = await host.locator('svg').evaluate(svg => ({ width: svg.viewBox.baseVal.width, height: svg.viewBox.baseVal.height }));
  assert.ok(size.width * fit.scale <= fit.width + 1 && size.height * fit.scale <= fit.height + 1);
  await host.locator('[data-action="reset"]').click(); await paint(page);
  await host.locator('[data-action="source"]').click(); assert.equal(await host.locator('.diagram-source').evaluate(node => node.open), true);
  await host.locator('.diagram-source > summary').click();
  await host.screenshot({ path: path.join(evidence, `inline-${viewport.width}.png`) });
  if (viewport.width >= 1024) await page.screenshot({ path: path.join(evidence, `article-${viewport.width}.png`) });
  const inline = await camera(surface);
  await host.locator('svg').evaluate(svg => { window.__viewerOriginalSvg = svg; });
  await host.locator('[data-action="fullscreen"]').click();
  const dialog = page.locator('.diagram-dialog'); await dialog.waitFor({ state: 'visible' }); await paint(page);
  assert.equal(await page.evaluate(() => document.querySelector('.diagram-dialog svg') === window.__viewerOriginalSvg), true);
  assert.equal(await page.locator('.mermaid svg').count(), 1);
  assert.equal(await page.evaluate(() => document.activeElement.dataset.action), 'close');
  const large = dialog.locator('.diagram-viewport');
  await dialog.locator('[data-action="fit"]').click(); await paint(page);
  const fitLarge = await camera(large);
  assert.ok(size.width * fitLarge.scale <= fitLarge.width + 1 && size.height * fitLarge.scale <= fitLarge.height + 1);
  await large.hover(); const beforeLargeWheel = await camera(large); await page.mouse.wheel(0, -120);
  await page.waitForFunction(old => Number(document.querySelector('.diagram-dialog .diagram-viewport').dataset.scale) > old, beforeLargeWheel.scale);
  await dialog.locator('[data-action="fit"]').click(); await paint(page);
  await dialog.screenshot({ path: path.join(evidence, `large-${viewport.width}.png`) });
  await page.keyboard.press('Escape'); await page.waitForFunction(() => !document.querySelector('.diagram-dialog'));
  assert.equal(await page.evaluate(() => document.body.classList.contains('diagram-modal-open')), false);
  assert.equal(await page.evaluate(() => document.activeElement.dataset.action), 'fullscreen');
  const restored = await camera(surface); near(restored.scale, inline.scale); near(restored.x, inline.x, 1); near(restored.y, inline.y, 1);
  assert.equal(await page.evaluate(() => document.querySelector('.article-diagram svg') === window.__viewerOriginalSvg), true);
  await host.locator('[data-action="fullscreen"]').click(); await page.locator('.diagram-dialog [data-action="close"]').click();
  await page.waitForFunction(() => !document.querySelector('.diagram-dialog'));
  results.push({ viewport, layout, mouseDrag: true, ordinaryWheelScroll: true, modifiedWheelZoom: true,
    keyboard: true, fit: true, source: true, modal: true, svgIdentityPreserved: true, inlineCameraRestored: true });
}
async function navigation(page, base) {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto(base + '/about/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof window.Pjax === 'function' && window.BlogDiagramViewer);
  assert.equal(await page.locator('.article-diagram-layout').count(), 0);
  await page.evaluate(() => { window.__viewerPjaxToken = 'alive'; });
  const click = async route => {
    await page.evaluate(route => { const link = document.querySelector('.navbar-start a'); link.href = route; link.click(); }, route);
    await page.waitForFunction(route => location.pathname === route, route, { timeout: 30000 });
  };
  for (let cycle = 0; cycle < 3; cycle++) {
    await click(article); await waitReady(page);
    assert.equal(await page.evaluate(() => window.__viewerPjaxToken), 'alive', 'Full page reload masked PJAX failure');
    assert.equal(await page.locator('.article-diagram-layout').count(), 1, 'PJAX lost diagram-only article width');
    await page.evaluate(() => { for (let i = 0; i < 3; i++) document.dispatchEvent(new Event('pjax:complete')); });
    await paint(page); assert.equal(await page.locator('.article-diagram .diagram-toolbar').count(), 1);
    assert.equal(await page.locator('.mermaid svg').count(), 1);
    await page.locator('[data-action="fullscreen"]').click();
    await click('/about/');
    await page.waitForFunction(() => !document.querySelector('.article-diagram') && !document.querySelector('.diagram-dialog'));
    assert.equal(await page.evaluate(() => document.body.classList.contains('diagram-modal-open')), false);
    assert.equal(await page.locator('.article-diagram-layout').count(), 0, 'PJAX left the About page widened');
  }
  results.push({ pjaxCycles: 3, firstEntry: true, modalCleanup: true, duplicateCompletions: true, layoutRestored: true });
}
async function fixtures(browser, base) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
  const page = await context.newPage(); await configure(page, base);
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 320;
    const c = canvas.getContext('2d'); c.fillStyle = '#07060f'; c.fillRect(0, 0, 640, 320);
    c.fillStyle = '#02d7f2'; c.fillRect(10, 10, 30, 30); c.fillStyle = '#ff2e97'; c.fillRect(600, 280, 30, 30);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  const svg = '<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" width="1800" height="800" viewBox="0 0 1800 800"><rect width="1800" height="800" fill="#07060f"/><rect x="10" y="10" width="30" height="30" fill="#02d7f2"/><rect x="1760" y="760" width="30" height="30" fill="#ff2e97"/><text x="100" y="120" font-size="32" fill="white">Complete local image fixture</text><script>window.__untrustedSvgExecuted = true;</script></svg>';
  const about = fs.readFileSync(path.join(root, 'public', 'about', 'index.html'), 'utf8');
  const markup = '<article class="article" style="max-width:1000px;margin:2rem auto;padding:1rem"><div class="content">' +
    '<img data-diagram="plantuml" src="/diagram-viewer-fixture/complete.svg" alt="Complete SVG image format fixture">' +
    '<img data-diagram="plantuml" src="/diagram-viewer-fixture/complete.png" alt="Complete PNG image format fixture">' +
    '<img data-diagram="plantuml" src="https://diagram-image.invalid/complete.svg" alt="Cross-origin image format fixture">' +
    '</div></article>';
  await page.route('**/diagram-viewer-fixture/**', route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.endsWith('.svg')) return route.fulfill({ contentType: 'image/svg+xml', body: svg });
    if (pathname.endsWith('.png')) return route.fulfill({ contentType: 'image/png', body: Buffer.from(png, 'base64') });
    return route.fulfill({ contentType: 'text/html', body: about.replace('</body>', markup + '</body>') });
  });
  // Synthetic origin is fulfilled locally; no request goes to an external image host.
  await page.route('https://diagram-image.invalid/**', route => route.fulfill({ contentType: 'image/svg+xml', body: svg }));
  await page.goto(base + '/diagram-viewer-fixture/', { waitUntil: 'load' }); await waitReady(page);
  assert.equal(await page.locator('.article-diagram').count(), 3);
  assert.equal(await page.locator('.article-diagram svg').count(), 0, 'Untrusted image SVG was injected into the DOM');
  assert.equal(await page.locator('a.gallery-item .article-diagram').count(), 0, 'Diagram controls are inside a gallery link');
  await page.evaluate(() => window.HexoGallery.init(document, { lightGallery: true, justifiedGallery: true }));
  assert.equal(await page.locator('.article-diagram a.gallery-item').count(), 0, 'Gallery retry wrapped a diagram image');
  assert.equal(await page.evaluate(() => window.__untrustedSvgExecuted), undefined);
  const host = page.locator('.article-diagram').nth(0), surface = host.locator('.diagram-viewport');
  await surface.scrollIntoViewIfNeeded(); const box = await surface.boundingBox(), x = box.x + box.width / 2, y = box.y + box.height / 2;
  const session = await context.newCDPSession(page), old = await camera(surface);
  const touch = async (type, points) => { await session.send('Input.dispatchTouchEvent', { type, touchPoints: points }); await paint(page); };
  await touch('touchStart', [{ x: x - 35, y, id: 1 }, { x: x + 35, y, id: 2 }]);
  await touch('touchMove', [{ x: x - 65, y: y + 10, id: 1 }, { x: x + 65, y: y + 10, id: 2 }]);
  await touch('touchEnd', []);
  const pinched = await camera(surface); assert.ok(pinched.scale > old.scale * 1.5, 'Native touch pinch did not zoom');
  near(await page.evaluate(() => visualViewport.scale), 1);
  const beforePan = await camera(surface);
  await touch('touchStart', [{ x, y, id: 1 }]); await touch('touchMove', [{ x: x + 60, y: y + 35, id: 1 }]); await touch('touchEnd', []);
  const panned = await camera(surface); assert.ok(panned.x - beforePan.x > 25 && panned.y - beforePan.y > 15, 'Native touch drag did not pan');
  await session.detach();
  const imageSVG = (await downloadAsset(page, host, 'svg', path.join(evidence, 'image-fixture.svg'))).toString('utf8');
  assert.equal(imageSVG, svg, 'Local image SVG export did not preserve the complete original');
  const imagePNG = await downloadAsset(page, host, 'png', path.join(evidence, 'image-fixture.png'));
  const bitmap = page.locator('.article-diagram').nth(1);
  assert.equal(await bitmap.locator('[data-action="export-svg"]').isDisabled(), true);
  const bitmapPNG = await downloadAsset(page, bitmap, 'png', path.join(evidence, 'bitmap-fixture.png'));
  for (const [buffer, width, height] of [[imagePNG, 3600, 1600], [bitmapPNG, 1280, 640]]) {
    assert.equal(buffer.readUInt32BE(16), width); assert.equal(buffer.readUInt32BE(20), height);
    const corners = await page.evaluate(async ({ base64, width, height }) => {
      const img = new Image(); await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = 'data:image/png;base64,' + base64; });
      const c = document.createElement('canvas'); c.width = width; c.height = height;
      const ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0);
      return [[40, 40], [width - 40, height - 40]].map(([x, y]) => [...ctx.getImageData(x, y, 1, 1).data]);
    }, { base64: buffer.toString('base64'), width, height });
    assert.deepEqual(corners, [[2, 215, 242, 255], [255, 46, 151, 255]], 'Export cropped an image edge');
  }
  const cross = page.locator('.article-diagram').nth(2);
  assert.equal(await cross.locator('[data-action="export-svg"]').isDisabled(), true);
  assert.equal(await cross.locator('[data-action="export-png"]').isDisabled(), true);
  assert.equal(await cross.locator('[data-action="original"]').count(), 1);
  await host.locator('[data-action="fullscreen"]').click(); await page.locator('.diagram-dialog [data-action="fit"]').click(); await paint(page);
  await page.locator('.diagram-dialog').screenshot({ path: path.join(evidence, 'image-touch-large.png') });
  await page.locator('.diagram-dialog [data-action="close"]').click(); await page.waitForFunction(() => !document.querySelector('.diagram-dialog'));
  assert.equal(await page.evaluate(() => window.__untrustedSvgExecuted), undefined);
  results.push({ localImageFormats: ['SVG', 'PNG'], nativeTouchPinch: true, nativeTouchDrag: true,
    completeImageExports: true, svgNeverInlined: true, crossOriginExportGuard: true, plantumlRendererExecuted: false });
  await context.close();
}
async function fallback(browser, base) {
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 390, height: 844 } });
  const page = await context.newPage(); await configure(page, base);
  await page.goto(base + article, { waitUntil: 'load' });
  assert.equal(await page.locator('.diagram-toolbar').count(), 0);
  await page.locator('.diagram-source > summary').click();
  assert.ok((await page.locator('.diagram-source pre code').textContent()).includes('flowchart'));
  assert.equal(await page.locator('.diagram-viewport').evaluate(node => getComputedStyle(node).overflowX), 'auto');
  await context.close();
  const blocked = await browser.newPage(); await configure(blocked, base);
  await blocked.route('**/vendor/mermaid/**', route => route.abort());
  await blocked.goto(base + article, { waitUntil: 'domcontentloaded' });
  await blocked.waitForFunction(() => document.querySelector('.article-diagram[data-render-state="error"]'));
  assert.equal(await blocked.locator('.diagram-source pre code').count(), 1);
  assert.equal(await blocked.locator('.diagram-toolbar').count(), 0); await blocked.close();
  const degraded = await browser.newPage(); await configure(degraded, base);
  await degraded.goto(base + article, { waitUntil: 'commit' }); await waitReady(degraded);
  await degraded.evaluate(() => { HTMLDialogElement.prototype.showModal = function () { throw new Error('Test modal failure'); }; });
  await degraded.locator('[data-action="fullscreen"]').click(); await paint(degraded);
  assert.equal(await degraded.locator('.diagram-dialog').count(), 0);
  assert.equal(await degraded.evaluate(() => document.body.classList.contains('diagram-modal-open')), false);
  assert.equal(await degraded.locator('.article-diagram svg').count(), 1);
  await degraded.evaluate(() => { HTMLCanvasElement.prototype.toBlob = function () { throw new DOMException('Test origin-clean guard', 'SecurityError'); }; });
  await degraded.locator('.diagram-export-menu > summary').click();
  await degraded.locator('[data-action="export-png"]').click();
  await degraded.waitForFunction(() => document.querySelector('.diagram-status').textContent.includes('导出失败'));
  assert.equal(await degraded.locator('[data-action="export-svg"]').isDisabled(), false);
  assert.equal(await degraded.locator('.diagram-source pre code').count(), 1); await degraded.close();
  const broken = await browser.newPage(); await configure(broken, base);
  const about = fs.readFileSync(path.join(root, 'public', 'about', 'index.html'), 'utf8');
  await broken.route('**/diagram-viewer-broken/**', route => {
    if (route.request().url().endsWith('.png')) return route.fulfill({ contentType: 'image/png', body: 'invalid image fixture' });
    return route.fulfill({ contentType: 'text/html', body: about.replace('</body>',
      '<article class="article"><div class="content"><img data-diagram="plantuml" src="/diagram-viewer-broken/image.png" alt="Unavailable complete image fixture"></div></article></body>') });
  });
  await broken.goto(base + '/diagram-viewer-broken/', { waitUntil: 'load' });
  await broken.waitForFunction(() => document.querySelector('.article-diagram[data-viewer-ready="error"]'));
  assert.equal(await broken.locator('.diagram-image-error').count(), 1);
  assert.equal(await broken.locator('.article-diagram img').count(), 1); await broken.close();
  results.push({ noJavaScriptSourceFallback: true, rendererFailureSourceFallback: true,
    modalFailureRestoresInline: true, canvasSecurityFailureKeepsSVGAndSource: true, brokenImageRetainsOriginal: true });
}
async function main() {
  fs.mkdirSync(evidence, { recursive: true });
  const configured = process.env.BLOG_VERIFY_BASE_URL;
  const server = configured ? null : createServer(); let browser, base;
  if (server) { await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); base = 'http://127.0.0.1:' + server.address().port; }
  else {
    const url = new URL(configured); assert.equal(url.protocol, 'https:');
    assert.ok(!url.username && !url.password && url.pathname === '/' && !url.search && !url.hash); base = url.origin;
  }
  try {
    browser = await chromium.launch({ args: ['--no-sandbox'],
      ...(process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {}) });
    const page = await browser.newPage(); await configure(page, base);
    if (!process.argv.includes('--images')) {
      for (const viewport of [{ width: 1600, height: 900 }, { width: 1024, height: 768 }, { width: 390, height: 844 }, { width: 320, height: 720 }]) {
        await interaction(page, base, viewport); console.log('PASS interactive viewer', viewport.width);
      }
      await navigation(page, base); console.log('PASS PJAX modal cleanup and article width');
    }
    await fixtures(browser, base); console.log('PASS local SVG/PNG image viewer, touch and safe complete exports');
    await fallback(browser, base); console.log('PASS no-JS and renderer-failure source fallback');
    fs.writeFileSync(path.join(evidence, 'interactions.json'), JSON.stringify({ base, results, errors, failures }, null, 2) + '\n');
    assert.deepEqual(errors, [], 'Unexpected browser JavaScript errors'); assert.deepEqual(failures, [], 'Same-origin resource failures');
  } finally { if (browser) await browser.close(); if (server) await new Promise(resolve => server.close(resolve)); }
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
