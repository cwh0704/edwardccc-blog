'use strict';
// Exercise the generated site, not a mock DOM. Requests stay on the selected origin.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');
const { camera, paint, verifyExports } = require('./diagram-viewer-checks.cjs');

const root = path.resolve(__dirname, '..');
const publicDir = path.join(root, 'public');
const configuredBase = process.env.BLOG_VERIFY_BASE_URL || '';
const evidenceDir = process.env.BLOG_VERIFY_EVIDENCE_DIR
  ? path.resolve(root, process.env.BLOG_VERIFY_EVIDENCE_DIR)
  : path.join(root, 'tools', 'online-verification', 'diagram-viewer', 'all-diagrams');
assert.ok(evidenceDir.startsWith(root + path.sep), 'Evidence must stay inside this checkout');
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.xml': 'application/xml' };

function createServer() {
  return http.createServer((request, response) => {
    let file;
    try {
      const url = new URL(request.url, 'http://localhost');
      const relative = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      file = path.resolve(publicDir, relative);
      if (file !== publicDir && !file.startsWith(publicDir + path.sep)) throw new Error('Outside public directory');
      if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
        response.writeHead(404); response.end('Not found'); return;
      }
    } catch {
      response.writeHead(400); response.end('Bad request'); return;
    }
    response.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(response);
  });
}

function diagramPosts() {
  const result = [];
  for (const name of fs.readdirSync(path.join(root, 'source', '_posts')).sort()) {
    if (!name.endsWith('.md')) continue;
    const source = fs.readFileSync(path.join(root, 'source', '_posts', name), 'utf8');
    const count = (source.match(/^```mermaid\s*$/gm) || []).length;
    if (!count) continue;
    const date = /^date:\s*(\d{4})-(\d{2})-(\d{2})/m.exec(source);
    assert.ok(date, name + ': missing date');
    result.push({ slug: name.slice(0, -3), count,
      route: '/' + date.slice(1).join('/') + '/' + name.slice(0, -3) + '/' });
  }
  return result;
}

async function inspect(page, post, base, viewport) {
  await page.setViewportSize(viewport);
  let response;
  try {
    response = await page.goto(base + post.route, { waitUntil: 'commit', timeout: 120000 });
  } catch (error) {
    console.error('Navigation failed:', post.slug, await page.evaluate(() => ({
      ready: document.readyState, scripts: Array.from(document.scripts).map(script => script.src),
      figures: document.querySelectorAll('.article-diagram').length,
      unprocessed: document.querySelectorAll('.article-diagram .mermaid:not([data-processed])').length
    })).catch(() => 'page unavailable'));
    throw error;
  }
  assert.equal(response.status(), 200, post.slug + ': page missing');
  try {
    await page.waitForFunction(() => {
      const figures = Array.from(document.querySelectorAll('.article-diagram'));
      return figures.length > 0 && figures.every(figure => figure.dataset.renderState === 'error' ||
        figure.dataset.renderState === 'ok' && ['1', 'error'].includes(figure.dataset.viewerReady));
    }, null, { timeout: 120000 });
  } catch (error) {
    console.error('Diagram startup state:', await page.evaluate(() => ({
      ready: document.readyState, initialized: window.__blogDiagramsInitialized,
      figures: Array.from(document.querySelectorAll('.article-diagram')).map(figure => ({
        state: figure.dataset.renderState, pre: figure.querySelector('.mermaid')?.outerHTML.slice(0, 600)
      }))
    })).catch(() => 'page unavailable'));
    throw error;
  }
  const figures = await page.evaluate(() => Array.from(document.querySelectorAll('.article-diagram')).map(figure => {
    const svg = figure.querySelector('.mermaid svg');
    const viewport = figure.querySelector('.diagram-viewport');
    const box = svg && svg.getBoundingClientRect();
    return { title: figure.querySelector('figcaption').textContent, state: figure.dataset.renderState,
      width: box && box.width, height: box && box.height, viewBox: svg && svg.getAttribute('viewBox'),
      intrinsic: svg && { width: svg.viewBox.baseVal.width, height: svg.viewBox.baseVal.height },
      viewerReady: figure.dataset.viewerReady, toolbars: figure.querySelectorAll('.diagram-toolbar').length,
      scale: Number(viewport.dataset.scale), overflowX: getComputedStyle(viewport).overflowX,
      sourceAvailable: Boolean(figure.querySelector('.diagram-source pre code')),
      clippedLabels: svg ? Array.from(svg.querySelectorAll('foreignObject')).filter(object => {
        if (!object.textContent.trim() || !object.firstElementChild) return false;
        const outer = object.getBoundingClientRect();
        const inner = object.firstElementChild.getBoundingClientRect();
        return inner.width > outer.width + 2 || inner.height > outer.height + 2;
      }).map(object => object.textContent) : [],
      error: figure.querySelector('.mermaid').textContent.slice(0, 500) };
  }));
  assert.equal(figures.length, post.count, post.slug + ': build is stale or diagram missing');
  for (const figure of figures) {
    assert.equal(figure.state, 'ok', post.slug + ': ' + figure.error);
    assert.ok(figure.width > 0 && figure.height > 0 && figure.viewBox, post.slug + ': empty SVG');
    assert.equal(figure.viewerReady, '1', post.slug + ': viewer not initialized');
    assert.equal(figure.toolbars, 1, post.slug + ': duplicate or missing controls');
    assert.equal(figure.overflowX, 'hidden', post.slug + ': interactive canvas not active');
    assert.ok(figure.scale >= (viewport.width < 600 ? 1 : 0.875) && figure.scale <= 1, post.slug + ': unreadable default scale');
    assert.ok(figure.sourceAvailable, post.slug + ': no source fallback');
    assert.deepEqual(figure.clippedLabels, [], post.slug + ': clipped diagram labels');
  }
  for (let index = 0; index < figures.length; index++) {
    const host = page.locator('.article-diagram').nth(index), surface = host.locator('.diagram-viewport');
    const initial = await camera(surface);
    await host.locator('[data-action="zoom-in"]').click(); await paint(page);
    assert.ok((await camera(surface)).scale > initial.scale, post.slug + ': zoom button failed');
    await host.locator('[data-action="fit"]').click(); await paint(page);
    const fit = await camera(surface), size = figures[index].intrinsic;
    assert.ok(size.width * fit.scale <= fit.width + 1 && size.height * fit.scale <= fit.height + 1,
      post.slug + ': fit cropped part of the diagram');
    await host.locator('[data-action="actual"]').click(); await paint(page);
    assert.equal((await camera(surface)).scale, 1, post.slug + ': original size failed');
    await host.locator('[data-action="reset"]').click(); await paint(page);
    if (viewport.width >= 600) figures[index].exports = await verifyExports(page, host,
      path.join(evidenceDir, 'exports'), post.slug + '-' + (index + 1));
  }
  return { ...post, viewport: viewport.width, figures };
}

async function main() {
  assert.ok(fs.existsSync(publicDir), 'Run npm run build first');
  const smoke = process.argv.includes('--smoke');
  const posts = diagramPosts().filter(post => !smoke ||
    ['ai-coding-assistant-workflow', 'kubernetes-inplace-pod-resize'].includes(post.slug));
  assert.ok(posts.length, 'No Mermaid diagrams found');
  const server = configuredBase ? null : createServer();
  let base;
  if (server) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = 'http://127.0.0.1:' + server.address().port;
  } else {
    const url = new URL(configuredBase);
    assert.equal(url.protocol, 'https:', 'Live verification requires HTTPS');
    assert.ok(!url.username && !url.password && url.pathname === '/' && !url.search && !url.hash,
      'Use an origin URL without credentials, path or query');
    base = url.origin;
  }
  let browser;
  const rows = [];
  const errors = [];
  const resourceFailures = [];
  const blocked = new Set();
  try {
    browser = await chromium.launch({ args: ['--no-sandbox'],
      ...(process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {}) });
    const page = await browser.newPage({ javaScriptEnabled: true });
    page.on('pageerror', error => { errors.push(error.message); console.error('PAGE ERROR', error.message); });
    page.on('response', response => {
      if (response.status() >= 400 && new URL(response.url()).origin === base) {
        resourceFailures.push({ status: response.status(), url: response.url() });
      }
    });
    if (process.env.DIAGRAM_DEBUG) {
      page.on('requestfailed', request => console.error('REQUEST FAILED', request.url(), request.failure()));
      page.on('response', response => console.error('RESPONSE', response.status(), response.url()));
      page.on('console', message => console.error('CONSOLE', message.type(), message.text()));
    }
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin === base && ['http:', 'https:'].includes(url.protocol)) return route.continue();
      if (url.protocol === 'data:' || url.protocol === 'blob:') return route.continue();
      blocked.add(url.hostname);
      return route.abort();
    });
    for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
      for (const post of posts) {
        rows.push(await inspect(page, post, base, viewport));
        console.log('PASS', viewport.width, post.slug, post.count);
      }
    }
    // Navigation starts on a page without diagrams, so the listener must already exist.
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(base + '/about/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof window.Pjax === 'function');
    await page.evaluate(route => {
      window.__diagramNavigationToken = 'survived';
      const link = document.querySelector('.navbar-start a');
      link.href = route;
      link.click();
    }, posts[0].route);
    await page.waitForFunction(route => location.pathname === route &&
      document.querySelector('.article-diagram[data-render-state="ok"]'), posts[0].route, { timeout: 30000 });
    assert.equal(await page.evaluate(() => window.__diagramNavigationToken), 'survived', 'Full reload masked broken PJAX');
    // Dispatching another completion event must not create duplicate SVGs.
    await page.evaluate(() => document.dispatchEvent(new Event('pjax:complete')));
    assert.equal(await page.locator('.article-diagram .mermaid svg').count(), posts[0].count);
    const sample = posts.find(post => post.slug === 'kubernetes-inplace-pod-resize') || posts[0];
    await inspect(page, sample, base, { width: 1440, height: 1000 });
    fs.mkdirSync(path.join(evidenceDir, 'screenshots'), { recursive: true });
    await page.locator('.article-diagram').first().screenshot({ path: path.join(evidenceDir, 'screenshots', 'diagram-desktop.png') });
    const svg = await page.locator('.article-diagram .mermaid svg').first().evaluate(node => node.outerHTML);
    fs.writeFileSync(path.join(evidenceDir, 'screenshots', 'diagram-complete.svg'), svg);
    // Keep a full-asset preview as well as actual desktop/mobile viewport screenshots.
    const dimensions = await page.locator('.article-diagram .mermaid svg').first().evaluate(node => {
      const box = node.viewBox.baseVal;
      return { width: Math.ceil(box.width) + 32, height: Math.ceil(box.height) + 32 };
    });
    const preview = await browser.newPage({ viewport: dimensions });
    await preview.route('**/*', route => route.abort());
    await preview.setContent('<style>body{margin:16px;background:#07060f}svg{display:block}.label{display:initial;font-weight:400;font-size:16px;line-height:1.4}.nodeLabel p,.edgeLabel p{margin:0;padding:0;font-weight:400;line-height:1.4}</style>' + svg);
    await preview.locator('svg').screenshot({ path: path.join(evidenceDir, 'screenshots', 'diagram-complete.png') });
    await preview.close();
    await inspect(page, sample, base, { width: 390, height: 844 });
    await page.locator('.article-diagram').first().screenshot({ path: path.join(evidenceDir, 'screenshots', 'diagram-mobile.png') });
    assert.deepEqual(errors, [], 'Browser JavaScript errors');
    assert.deepEqual(resourceFailures, [], 'Same-origin resource errors');
    fs.writeFileSync(path.join(evidenceDir, 'browser.json'), JSON.stringify({
      base, smoke, posts: posts.length, diagrams: posts.reduce((n, p) => n + p.count, 0),
      desktopAndMobile: true, pjax: true, errors, resourceFailures,
      blockedExternalDomains: Array.from(blocked), results: rows
    }, null, 2) + '\n');
    console.log('All diagrams passed desktop/mobile controls, complete SVG/PNG exports and PJAX; no remote diagram rendering');
  } finally {
    if (browser) await browser.close();
    if (server) await new Promise(resolve => server.close(resolve));
  }
}

module.exports = { createServer };
if (require.main === module) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
