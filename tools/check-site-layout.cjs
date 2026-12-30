'use strict';
// Check actual viewport widths; requests stay on the selected site origin.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { createServer } = require('./check-diagrams.cjs');

const root = path.resolve(__dirname, '..');
const configuredBase = process.env.BLOG_VERIFY_BASE_URL || '';
const evidence = path.resolve(root, process.env.SITE_LAYOUT_EVIDENCE_DIR || 'tools/online-verification/single-row-layout');
const viewports = [
  { width: 1600, height: 900 }, { width: 1024, height: 768 },
  { width: 1009, height: 680 }, { width: 768, height: 1024 },
  { width: 390, height: 844 }, { width: 320, height: 720 }
];
const routes = ['/', '/about/', '/2026/12/15/kubernetes-inplace-pod-resize/'];

async function measure(page) {
  return page.evaluate(() => {
    const box = node => {
      const rect = node.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height,
        centerY: rect.y + rect.height / 2 };
    };
    const nav = document.querySelector('.navbar-main');
    const controls = Array.from(nav.querySelectorAll('.navbar-logo, .navbar-start > .navbar-item, .navbar-end > .navbar-item, .navbar-toggle'))
      .filter(node => node.getBoundingClientRect().width > 0 && node.getBoundingClientRect().height > 0)
      .map(node => ({ label: node.getAttribute('aria-label') || node.textContent.trim() || 'logo', ...box(node) }));
    const logo = document.querySelector('.footer-logo');
    const copyright = document.querySelector('.footer .level-start > p.is-size-7:last-of-type');
    const range = document.createRange();
    range.selectNodeContents(copyright);
    return {
      width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth,
      header: { ...box(nav), controls, containerDisplay: getComputedStyle(nav.querySelector('.navbar-container')).display,
        collapsed: nav.classList.contains('is-collapsed'), open: nav.classList.contains('is-open'),
        measuredHeight: document.documentElement.style.getPropertyValue('--navbar-height') },
      footer: { logo: box(logo), copyright: box(copyright), text: copyright.textContent.trim(),
        textLines: Array.from(range.getClientRects()).filter(rect => rect.width > 0).length,
        scrollWidth: copyright.scrollWidth, clientWidth: copyright.clientWidth }
    };
  });
}

function failuresFor(row) {
  const errors = [];
  const centers = row.header.controls.map(node => node.centerY);
  if (centers.length < 2 || Math.max(...centers) - Math.min(...centers) > 3) errors.push('header controls are on different rows');
  if (row.header.height > Math.max(...row.header.controls.map(node => node.height)) + 8) errors.push('header has extra row height');
  if (Math.abs(row.footer.logo.centerY - row.footer.copyright.centerY) > 2) errors.push('footer logo and copyright are on different rows');
  if (row.footer.textLines !== 1 || !row.footer.text) errors.push('footer copyright is not a complete single line');
  if (row.footer.scrollWidth > row.footer.clientWidth + 2) errors.push('footer copyright is clipped');
  if (row.scrollWidth > row.width + 2) errors.push('page has horizontal overflow');
  return errors;
}

async function ready(page, javaScript = true) {
  if (javaScript) {
    await page.waitForFunction(() => document.querySelector('.navbar-main')?.classList.contains('is-scripted'));
    await page.evaluate(() => document.fonts.ready);
    await page.waitForFunction(() => {
      const nav = document.querySelector('.navbar-main');
      const height = parseFloat(document.documentElement.style.getPropertyValue('--navbar-height'));
      return Math.abs(nav.getBoundingClientRect().height - height) < 2 && nav.getBoundingClientRect().top >= -0.5;
    }, null, { timeout: 15000 });
    if (await page.locator('.article-diagram').count()) {
      await page.waitForFunction(() => Array.from(document.querySelectorAll('.article-diagram'))
        .every(node => ['ok', 'error'].includes(node.dataset.renderState)), null, { timeout: 60000 });
      assert.equal(await page.locator('.article-diagram[data-render-state="error"]').count(), 0, 'Diagram regression');
    }
  }
}

async function main() {
  assert.ok(evidence.startsWith(root + path.sep), 'Keep evidence inside the checkout');
  fs.mkdirSync(evidence, { recursive: true });
  const server = configuredBase ? null : createServer();
  let base;
  if (server) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = 'http://127.0.0.1:' + server.address().port;
  } else {
    const url = new URL(configuredBase);
    assert.equal(url.protocol, 'https:', 'Online layout verification requires HTTPS');
    assert.ok(!url.username && !url.password && url.pathname === '/' && !url.search && !url.hash,
      'Use a site origin without credentials, path or query');
    base = url.origin;
  }
  let browser;
  const rows = [];
  const errors = [];
  const resourceErrors = [];
  async function newPage(javaScript = true) {
    const page = await browser.newPage({ javaScriptEnabled: javaScript });
    page.on('pageerror', error => errors.push(error.message));
    page.on('response', response => {
      if (response.status() >= 400 && new URL(response.url()).origin === base) resourceErrors.push(response.url());
    });
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      return url.origin === base || ['data:', 'blob:'].includes(url.protocol) ? route.continue() : route.abort();
    });
    return page;
  }
  async function record(page, route, viewport, mode = 'page') {
    const row = { route, viewport, mode, ...await measure(page) };
    row.failures = failuresFor(row);
    rows.push(row);
    console.log(row.failures.length ? 'FAIL' : 'PASS', viewport.width, route, mode, row.failures.join('; '));
    return row;
  }
  try {
    browser = await chromium.launch({ args: ['--no-sandbox'],
      ...(process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {}) });
    const page = await newPage();
    for (const viewport of viewports) {
      for (const route of routes) {
        await page.setViewportSize(viewport);
        const response = await page.goto(base + route, { waitUntil: 'domcontentloaded', timeout: 60000 });
        assert.equal(response.status(), 200);
        await ready(page);
        const row = await record(page, route, viewport);
        if (route === '/' && [1600, 1024, 390].includes(viewport.width)) {
          await page.locator('.navbar-main').screenshot({ path: path.join(evidence, `header-${viewport.width}.png`) });
          await page.locator('.footer').screenshot({ path: path.join(evidence, `footer-${viewport.width}.png`) });
        }
        if (row.header.collapsed) {
          await page.evaluate(() => document.querySelector('.navbar-toggle').click());
          await page.waitForFunction(() => document.querySelector('.navbar-main').classList.contains('is-open'));
          assert.ok(await page.evaluate(() => Array.from(document.querySelectorAll('.navbar-start > .navbar-item'))
            .every(node => node.getBoundingClientRect().height > 0)), 'Folded links are inaccessible');
          await page.evaluate(() => document.querySelector('.navbar-toggle').click());
          await page.waitForFunction(() => !document.querySelector('.navbar-main').classList.contains('is-open'));
        }
      }
    }
    await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
    for (const viewport of [viewports[1], viewports[4], viewports[0]]) {
      await page.setViewportSize(viewport);
      await ready(page);
      await record(page, '/', viewport, 'resize-without-reload');
    }
    await page.setViewportSize(viewports[5]);
    await page.evaluate(() => document.querySelectorAll('.navbar-start > a').forEach(node => {
      node.textContent = '较长导航名称用于验证窄屏折叠';
    }));
    await page.waitForFunction(() => document.querySelector('.navbar-main').classList.contains('is-collapsed'));
    await ready(page);
    await record(page, '/', viewports[5], 'long-label-menu');
    await page.evaluate(() => document.querySelector('.navbar-toggle').click());
    await page.waitForFunction(() => document.querySelector('.navbar-main').classList.contains('is-open'));
    await page.evaluate(() => document.querySelector('.navbar-toggle').click());
    await page.waitForFunction(() => !document.querySelector('.navbar-main').classList.contains('is-open'));
    const fallback = await newPage(false);
    await fallback.setViewportSize(viewports[5]);
    // Without deferred scripts, DOMContentLoaded can precede stylesheet loading.
    await fallback.goto(base + '/', { waitUntil: 'load' });
    await fallback.evaluate(() => document.fonts.ready);
    await record(fallback, '/', viewports[5], 'no-javascript');
    await fallback.close();
    const failures = rows.filter(row => row.failures.length);
    const report = { base, checkedCases: rows.length, viewports, routes, errors, resourceErrors, failures, results: rows };
    fs.writeFileSync(path.join(evidence, 'layout.json'), JSON.stringify(report, null, 2) + '\n');
    assert.deepEqual(errors, [], 'JavaScript errors');
    assert.deepEqual(resourceErrors, [], 'Resource errors');
    assert.equal(failures.length, 0, 'Header/footer layout failed; see layout.json');
    console.log('All single-row layout, resize, folded-menu and no-JavaScript checks passed');
  } finally {
    if (browser) await browser.close();
    if (server) await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
