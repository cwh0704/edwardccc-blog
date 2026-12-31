'use strict';
// Drive the real lightGallery UI; no substitute toolbar or camera is tested.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { createServer } = require('./check-diagrams.cjs');
const { paint, waitReady, openGallery, closeGallery, downloadOriginal, zoomState } = require('./diagram-viewer-checks.cjs');
const root = path.resolve(__dirname, '..');
const evidence = path.resolve(root, process.env.DIAGRAM_VIEWER_EVIDENCE_DIR || 'tools/online-verification/article-gallery/viewer');
assert.ok(evidence.startsWith(root + path.sep));
const article = '/2026/12/15/kubernetes-inplace-pod-resize/';
const errors = [], failures = [], results = [];
async function configure(page, base) {
  page.on('pageerror', error => errors.push({ url: page.url(), message: error.message }));
  page.on('response', response => {
    if (new URL(response.url()).origin === base && response.status() >= 400) failures.push(response.url());
  });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    return url.origin === base || ['data:', 'blob:'].includes(url.protocol) ? route.continue() : route.abort();
  });
}
async function readyZoom(page) {
  await page.waitForFunction(() => Boolean(document.querySelector('.lg-show .lg-current.lg-zoomable')));
}
async function nativeControl(gallery, id, label) {
  const button = gallery.locator(id === 'lg-fullscreen' ? '.lg-fullscreen' : `[id^="${id}-"]`);
  if (await button.isVisible()) await button.click();
  else {
    await gallery.getByRole('button', { name: 'More options', exact: true }).click();
    await gallery.getByRole('menuitem', { name: label, exact: true }).click();
  }
}
async function interaction(page, base, viewport) {
  await page.setViewportSize(viewport);
  await page.goto(base + article, { waitUntil: 'load', timeout: 120000 }); await waitReady(page);
  const host = page.locator('.article-diagram'), link = host.locator('.diagram-gallery-link');
  assert.equal(await host.locator('.diagram-toolbar,.diagram-button,.diagram-layer').count(), 0);
  assert.equal(await page.locator('.article-diagram-layout').count(), 0);
  const completeInline = await host.locator('svg').evaluate(svg => {
    const r = svg.getBoundingClientRect(), viewport = svg.closest('.diagram-viewport');
    return { visibleWidth: r.width, canvasWidth: viewport.clientWidth, ratio: r.width / r.height,
      completeRatio: svg.viewBox.baseVal.width / svg.viewBox.baseVal.height };
  });
  assert.ok(completeInline.visibleWidth <= completeInline.canvasWidth + 2);
  assert.ok(Math.abs(completeInline.ratio - completeInline.completeRatio) < 0.01, 'Inline diagram was cropped');
  await host.screenshot({ path: path.join(evidence, `inline-${viewport.width}.png`) });
  const gallery = await openGallery(page, host); await readyZoom(page);
  await gallery.locator('.lg-outer').screenshot({ path: path.join(evidence, `native-viewer-${viewport.width}.png`) });
  assert.equal(await gallery.locator('.lg-current svg').count(), 0, 'SVG was inlined into the viewer instead of used as an image');
  for (const id of ['lg-zoom-in', 'lg-zoom-out', 'lg-actual-size', 'lg-fullscreen', 'lg-download']) {
    assert.equal(await gallery.locator(id === 'lg-fullscreen' ? '.lg-fullscreen' : `[id^="${id}-"]`).count(), 1, 'Missing native plugin control: ' + id);
  }
  const start = await zoomState(gallery);
  await nativeControl(gallery, 'lg-zoom-in', 'Zoom in'); await paint(page);
  const zoomed = await zoomState(gallery); assert.ok(zoomed.scale > start.scale, 'Native zoom-in did not zoom');
  await nativeControl(gallery, 'lg-zoom-out', 'Zoom out'); await paint(page);
  assert.ok((await zoomState(gallery)).scale < zoomed.scale, 'Native zoom-out did not zoom out');
  await nativeControl(gallery, 'lg-actual-size', 'View actual size'); await paint(page);
  await nativeControl(gallery, 'lg-zoom-in', 'Zoom in'); await nativeControl(gallery, 'lg-zoom-in', 'Zoom in');
  await paint(page);
  const beforeDrag = await zoomState(gallery);
  const outer = await gallery.locator('.lg-inner').boundingBox();
  const x = outer.x + outer.width / 2, y = outer.y + outer.height / 2;
  await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + 65, y + 45, { steps: 12 }); await page.mouse.up();
  await paint(page); assert.notEqual((await zoomState(gallery)).pan, beforeDrag.pan, 'Native zoomed-image drag did not pan');
  if (viewport.width >= 1024) {
    await nativeControl(gallery, 'lg-fullscreen', 'Toggle Fullscreen');
    await page.waitForFunction(() => Boolean(document.fullscreenElement));
    await page.evaluate(() => document.exitFullscreen());
    await page.waitForFunction(() => !document.fullscreenElement);
  }
  await gallery.locator('.lg-outer').screenshot({ path: path.join(evidence, `native-zoomed-${viewport.width}.png`) });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.lg-show'));
  assert.equal(await page.locator('.article-diagram svg').count(), 1);
  assert.equal(await link.evaluate(node => node === document.activeElement), true, 'Native gallery did not restore trigger focus');
  await link.focus(); await page.keyboard.press('Enter');
  await page.waitForFunction(() => Boolean(document.querySelector('.lg-show .lg-image')));
  await closeGallery(page);
  results.push({ viewport, completeInline: true, nativeToolbar: true, nativeZoom: true, nativeDrag: true,
    nativeFullscreen: viewport.width >= 1024, escapeAndFocus: true, keyboardOpen: true, noCustomUI: true });
}
async function navigation(page, base) {
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto(base + '/about/', { waitUntil: 'load' });
  await page.evaluate(() => { window.__galleryPjaxToken = 'alive'; });
  const click = async route => {
    await page.evaluate(route => { const link = document.querySelector('.navbar-start a'); link.href = route; link.click(); }, route);
    await page.waitForFunction(route => location.pathname === route, route, { timeout: 30000 });
  };
  for (let cycle = 0; cycle < 3; cycle++) {
    await click(article); await waitReady(page);
    assert.equal(await page.evaluate(() => window.__galleryPjaxToken), 'alive');
    await page.evaluate(() => { for (let i = 0; i < 3; i++) document.dispatchEvent(new Event('pjax:complete')); });
    await paint(page); assert.equal(await page.locator('.diagram-gallery-link').count(), 1);
    await openGallery(page, page.locator('.article-diagram'));
    await click('/about/');
    await page.waitForFunction(() => !document.querySelector('.lg-show') && !document.querySelector('.article-diagram'));
    // SDK destruction finishes after its close animation; verify removal, not just invisibility.
    await page.waitForFunction(() => !document.querySelector('.lg-container'), null, { timeout: 5000 });
    assert.equal(await page.locator('.lg-container').count(), 0, 'PJAX leaked a gallery container');
    assert.equal(await page.locator('.article-diagram-layout').count(), 0);
  }
  results.push({ pjaxCycles: 3, firstEntry: true, galleryCleanup: true, noDuplicateLinks: true, normalLayoutPreserved: true });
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
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1800" height="800" viewBox="0 0 1800 800"><rect width="1800" height="800" fill="#07060f"/><rect x="10" y="10" width="30" height="30" fill="#02d7f2"/><rect x="1760" y="760" width="30" height="30" fill="#ff2e97"/><text x="100" y="120" font-size="32" fill="white">Complete local image fixture</text><script>window.__untrustedSvgExecuted=true;</script></svg>';
  const about = fs.readFileSync(path.join(root, 'public/about/index.html'), 'utf8');
  // Native browser downloads do not use Playwright's mocked image responses.
  // Data-image fixtures preserve original bytes and work identically on local/live origins.
  const vectorURL = 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
  const bitmapURL = 'data:image/png;base64,' + png;
  const markup = '<article class="article" style="max-width:1000px;margin:2rem auto;padding:1rem"><div class="content">' +
    `<img data-diagram="plantuml" src="${vectorURL}" alt="Complete SVG format fixture">` +
    `<img data-diagram="plantuml" src="${bitmapURL}" alt="Complete PNG format fixture">` +
    '<img data-diagram="plantuml" src="https://diagram-image.invalid/complete.svg" alt="Cross-origin image fixture">' +
    '</div></article>';
  await page.route('**/diagram-viewer-fixture/**', route => {
    const name = new URL(route.request().url()).pathname;
    if (name.endsWith('.svg')) return route.fulfill({ contentType: 'image/svg+xml', body: svg });
    if (name.endsWith('.png')) return route.fulfill({ contentType: 'image/png', body: Buffer.from(png, 'base64') });
    return route.fulfill({ contentType: 'text/html', body: about.replace('</body>', markup + '</body>') });
  });
  await page.route('https://diagram-image.invalid/**', route => route.fulfill({ contentType: 'image/svg+xml', body: svg }));
  await page.goto(base + '/diagram-viewer-fixture/', { waitUntil: 'load' }); await waitReady(page);
  assert.equal(await page.locator('.article-diagram').count(), 3);
  assert.equal(await page.locator('.article-diagram svg').count(), 0);
  assert.equal(await page.evaluate(() => window.__untrustedSvgExecuted), undefined);
  await page.evaluate(() => window.HexoGallery.init(document, { lightGallery: true, justifiedGallery: true }));
  assert.equal(await page.locator('.article-diagram a.gallery-item').count(), 0);
  const gallery = await openGallery(page, page.locator('.article-diagram').nth(0)); await readyZoom(page);
  const session = await context.newCDPSession(page), old = await zoomState(gallery);
  const area = await gallery.locator('.lg-inner').boundingBox(), x = area.x + area.width / 2, y = area.y + area.height / 2;
  const touch = async (type, points) => { await session.send('Input.dispatchTouchEvent', { type, touchPoints: points }); await paint(page); };
  await touch('touchStart', [{ x: x - 35, y, id: 1 }, { x: x + 35, y, id: 2 }]);
  await touch('touchMove', [{ x: x - 70, y, id: 1 }, { x: x + 70, y, id: 2 }]); await touch('touchEnd', []);
  assert.ok((await zoomState(gallery)).scale > old.scale + 0.1, 'Native gallery touch pinch did not zoom');
  assert.equal(await page.evaluate(() => visualViewport.scale), 1);
  await nativeControl(gallery, 'lg-zoom-in', 'Zoom in'); await nativeControl(gallery, 'lg-zoom-in', 'Zoom in'); await paint(page);
  const before = await zoomState(gallery);
  await touch('touchStart', [{ x, y, id: 1 }]); await touch('touchMove', [{ x: x + 65, y: y + 30, id: 1 }]); await touch('touchEnd', []);
  assert.notEqual((await zoomState(gallery)).pan, before.pan, 'Native gallery touch drag did not pan');
  await session.detach();
  const vector = await downloadOriginal(page, gallery, path.join(evidence, 'image-fixture.svg'));
  assert.equal(vector.buffer.toString('utf8'), svg, 'Native download changed the complete SVG original');
  await closeGallery(page);
  const bitmapGallery = await openGallery(page, page.locator('.article-diagram').nth(1));
  const bitmap = await downloadOriginal(page, bitmapGallery, path.join(evidence, 'image-fixture.png'));
  assert.ok(bitmap.buffer.equals(Buffer.from(png, 'base64')), 'Native download cropped or converted the PNG original');
  await closeGallery(page);
  const cross = await openGallery(page, page.locator('.article-diagram').nth(2));
  assert.equal(await cross.locator('[id^="lg-download-"]').isVisible(), false, 'Cross-origin original download must remain guarded');
  await closeGallery(page);
  assert.equal(await page.evaluate(() => window.__untrustedSvgExecuted), undefined);
  results.push({ nativeImageFormats: ['SVG', 'PNG'], completeOriginalDownloads: true, nativeTouchPinch: true,
    nativeTouchDrag: true, svgNeverInlined: true, crossOriginDownloadGuard: true, plantumlRendererExecuted: false });
  await context.close();
}
async function fallback(browser, base) {
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 390, height: 844 } });
  const page = await context.newPage(); await configure(page, base);
  await page.goto(base + article, { waitUntil: 'load' });
  assert.equal(await page.locator('.diagram-gallery-link,.diagram-toolbar').count(), 0);
  await page.locator('.diagram-source > summary').click();
  assert.ok((await page.locator('.diagram-source pre code').textContent()).includes('flowchart'));
  await context.close();
  const blocked = await browser.newPage(); await configure(blocked, base);
  await blocked.route('**/vendor/mermaid/**', route => route.abort());
  await blocked.goto(base + article, { waitUntil: 'load' });
  await blocked.waitForFunction(() => document.querySelector('.article-diagram[data-render-state="error"]'));
  assert.equal(await blocked.locator('.diagram-source pre code').count(), 1); await blocked.close();
  results.push({ noJavaScriptSourceFallback: true, rendererFailureSourceFallback: true });
}
async function main() {
  fs.mkdirSync(evidence, { recursive: true });
  const configured = process.env.BLOG_VERIFY_BASE_URL;
  let server, browser, base;
  if (configured) { const url = new URL(configured); assert.equal(url.protocol, 'https:');
    assert.ok(!url.username && !url.password && url.pathname === '/' && !url.search && !url.hash); base = url.origin; }
  else { server = createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); base = 'http://127.0.0.1:' + server.address().port; }
  try {
    browser = await chromium.launch({ args: ['--no-sandbox'],
      ...(process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {}) });
    const page = await browser.newPage(); await configure(page, base);
    if (!process.argv.includes('--images')) {
      for (const viewport of [{ width: 1600, height: 900 }, { width: 1366, height: 768 }, { width: 390, height: 844 }, { width: 320, height: 720 }]) {
        await interaction(page, base, viewport); console.log('PASS native diagram gallery', viewport.width);
      }
      await navigation(page, base); console.log('PASS native gallery PJAX cleanup');
    }
    await fixtures(browser, base); console.log('PASS native SVG/PNG gallery, touch and original downloads');
    await fallback(browser, base); console.log('PASS source fallback');
    fs.writeFileSync(path.join(evidence, 'interactions.json'), JSON.stringify({ base, results, errors, failures }, null, 2) + '\n');
    assert.deepEqual(errors, []); assert.deepEqual(failures, []);
  } finally { if (browser) await browser.close(); if (server) await new Promise(resolve => server.close(resolve)); }
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
