'use strict';
// Exercise generated navbar keyboard, hover and PJAX events on the selected origin.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { createServer } = require('./check-diagrams.cjs');

const root = path.resolve(__dirname, '..');
const configuredBase = process.env.BLOG_VERIFY_BASE_URL || '';
const evidence = path.resolve(root, process.env.NAVBAR_EVIDENCE_DIR || 'tools/online-verification/navbar-escape');
assert.ok(evidence.startsWith(root + path.sep), 'Evidence must stay inside this checkout');
const errors = [], resourceErrors = [], results = [];
const desktop = { width: 1600, height: 900 };
const mobile = { width: 320, height: 720 };

async function paint(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function load(page, base, viewport = desktop, route = '/about/') {
  await page.setViewportSize(viewport);
  const response = await page.goto(base + route, { waitUntil: 'load', timeout: 120000 });
  assert.equal(response.status(), 200, route + ': page missing');
  await page.waitForFunction(() => document.querySelector('.navbar-main')?.classList.contains('is-scripted'));
  await page.evaluate(() => document.fonts.ready);
  await page.waitForFunction(() => {
    const nav = document.querySelector('.navbar-main');
    const height = parseFloat(document.documentElement.style.getPropertyValue('--navbar-height'));
    return nav.getBoundingClientRect().top >= -0.5 && Number(getComputedStyle(nav).opacity) >= 0.99
      && Math.abs(nav.getBoundingClientRect().height - height) < 2;
  });
  await paint(page);
}

async function escape(page) {
  await page.keyboard.press('Escape');
  await paint(page);
  assert.deepEqual(errors, [], 'Escape must not raise a browser pageerror');
}

async function addDropdowns(page) {
  await page.evaluate(() => {
    for (const id of ['first', 'second']) {
      document.querySelector('.navbar-start').insertAdjacentHTML('beforeend',
        `<div class="navbar-item has-dropdown" id="navbar-test-${id}">` +
        `<button type="button" class="navbar-link" aria-expanded="false" aria-controls="navbar-test-${id}-menu">${id}</button>` +
        `<div class="navbar-dropdown" id="navbar-test-${id}-menu">` +
        `<a class="navbar-item" id="navbar-test-${id}-item" href="#navbar-test">Menu item</a></div></div>`);
    }
    window.IcarusNavbar.refresh();
  });
  await paint(page);
  assert.equal(await page.locator('.navbar-main').evaluate(node => node.classList.contains('is-collapsed')), false);
}

async function addOutsideFocus(page) {
  await page.evaluate(() => {
    const button = document.createElement('button');
    button.id = 'navbar-test-outside';
    button.textContent = 'Outside navbar';
    document.querySelector('body > .section').appendChild(button);
    button.focus();
  });
}

async function foldedMenu(page, key = 'Enter', outsideFocus = false) {
  await page.evaluate(() => {
    const nav = document.querySelector('.navbar-main');
    // Routes have different controls; force real overflow if this route still fits.
    if (!nav.classList.contains('is-collapsed')) {
      nav.querySelector('.navbar-start > a').textContent = 'Navigation menu overflow regression fixture';
      window.IcarusNavbar.refresh();
    }
  });
  await paint(page);
  const toggle = page.locator('.navbar-toggle');
  assert.equal(await page.locator('.navbar-main').evaluate(node => node.classList.contains('is-collapsed')), true);
  await toggle.focus();
  await page.keyboard.press(key);
  await paint(page);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true', 'Keyboard did not open the folded menu');
  assert.equal(await page.locator('.navbar-main').evaluate(node => node.classList.contains('is-open')), true);
  if (outsideFocus) await addOutsideFocus(page);
  else {
    await page.keyboard.press('Tab');
    const focus = await page.evaluate(() => ({ withinMenu: Boolean(document.activeElement.closest('.navbar-start')),
      active: document.activeElement.tagName + '.' + document.activeElement.className }));
    assert.equal(focus.withinMenu, true, 'Tab did not enter the open menu: ' + focus.active);
  }
  await escape(page);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('.navbar-main').evaluate(node => node.classList.contains('is-open')), false);
  assert.equal(await page.evaluate(outside => outside
    ? document.activeElement.id === 'navbar-test-outside'
    : document.activeElement === document.querySelector('.navbar-toggle'), outsideFocus), true, 'Escape changed focus incorrectly');
}

async function dropdownMenu(page, outsideFocus = false) {
  const group = page.locator('#navbar-test-first');
  const button = group.locator('.navbar-link');
  if (outsideFocus) {
    await addOutsideFocus(page);
    // Open without moving focus; focusing outside an already open group closes it by design.
    await button.evaluate(node => node.click());
  } else {
    await button.focus();
    await page.keyboard.press('Enter');
  }
  await paint(page);
  assert.equal(await button.getAttribute('aria-expanded'), 'true');
  assert.equal(await group.locator('.navbar-dropdown').isVisible(), true);
  if (!outsideFocus) {
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'navbar-test-first-item');
  }
  await escape(page);
  assert.equal(await button.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('.navbar-main').evaluate(node => node.classList.contains('is-dropdown-open')), false);
  assert.equal(await group.evaluate(node => node.classList.contains('is-hover-closed')), true);
  assert.equal(await group.locator('.navbar-dropdown').isVisible(), false);
  assert.equal(await page.evaluate(outside => outside
    ? document.activeElement.id === 'navbar-test-outside'
    : document.activeElement === document.querySelector('#navbar-test-first .navbar-link'), outsideFocus), true,
  'Dropdown Escape changed focus incorrectly');
}

async function main() {
  assert.ok(fs.existsSync(path.join(root, 'public', 'about', 'index.html')), 'Run npm run build first');
  fs.mkdirSync(evidence, { recursive: true });
  const server = configuredBase ? null : createServer();
  let base;
  if (server) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = 'http://127.0.0.1:' + server.address().port;
  } else {
    const url = new URL(configuredBase);
    assert.equal(url.protocol, 'https:', 'Live verification requires HTTPS');
    assert.ok(!url.username && !url.password && url.pathname === '/' && !url.search && !url.hash,
      'Use an origin without credentials, path or query');
    base = url.origin;
  }
  let browser, checked = 0, failure = null;
  async function check(label, run) {
    await run();
    assert.deepEqual(errors, [], label + ': browser errors');
    results.push({ label, passed: true });
    console.log('PASS', label);
    checked++;
  }
  try {
    browser = await chromium.launch({ args: ['--no-sandbox'],
      ...(process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {}) });
    const page = await browser.newPage();
    page.on('pageerror', error => { errors.push(error.message); console.error('PAGEERROR', error.message); });
    page.on('response', response => {
      if (new URL(response.url()).origin === base && response.status() >= 400) resourceErrors.push(response.url());
    });
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      return url.origin === base || ['data:', 'blob:'].includes(url.protocol) ? route.continue() : route.abort();
    });

    await check('about: Escape without dropdowns or dialogs', async () => {
      await load(page, base);
      assert.equal(await page.locator('.navbar-main .has-dropdown').count(), 0);
      assert.equal(await page.locator('dialog[open]').count(), 0);
      await escape(page);
    });
    await check('folded menu: Enter, Tab, Escape and toggle focus', async () => {
      await load(page, base, mobile);
      await foldedMenu(page);
    });
    await check('folded menu: Space and no outside-focus stealing', async () => {
      await load(page, base, mobile);
      await foldedMenu(page, 'Space', true);
    });
    await check('dropdown: keyboard close and trigger focus', async () => {
      await load(page, base);
      await addDropdowns(page);
      await dropdownMenu(page);
    });
    await check('dropdown: close without stealing outside focus', async () => {
      await load(page, base);
      await addDropdowns(page);
      await dropdownMenu(page, true);
    });
    await check('hover: close only hovered group, leave and re-enter', async () => {
      await load(page, base);
      await addDropdowns(page);
      const group = page.locator('#navbar-test-first');
      const dropdown = group.locator('.navbar-dropdown');
      await group.hover();
      assert.equal(await group.evaluate(node => node.matches(':hover')), true);
      assert.equal(await dropdown.isVisible(), true);
      await page.locator('.navbar-main').screenshot({ path: path.join(evidence, 'dropdown-hover-1600.png') });
      await escape(page);
      assert.equal(await group.evaluate(node => node.classList.contains('is-hover-closed')), true);
      assert.equal(await page.locator('#navbar-test-second').evaluate(node => node.classList.contains('is-hover-closed')), false);
      assert.equal(await dropdown.isVisible(), false);
      await page.mouse.move(0, desktop.height - 1);
      await paint(page);
      assert.equal(await group.evaluate(node => node.classList.contains('is-hover-closed')), false);
      await group.hover();
      assert.equal(await dropdown.isVisible(), true);
    });
    await check('PJAX: three round trips and repeated completion events', async () => {
      await load(page, base, mobile);
      await page.evaluate(() => { window.__navbarPjaxToken = 'alive'; });
      for (let cycle = 0; cycle < 3; cycle++) {
        for (const route of ['/archives/', '/about/']) {
          await page.evaluate(route => {
            window.__navbarPjaxComplete = false;
            document.addEventListener('pjax:complete', () => { window.__navbarPjaxComplete = true; }, { once: true });
            const link = document.querySelector('.navbar-start > a');
            link.href = route;
            link.click();
          }, route);
          await page.waitForFunction(route => location.pathname === route && window.__navbarPjaxComplete
            && document.querySelector('.navbar-main.is-scripted'), route);
          await page.evaluate(() => document.fonts.ready);
          await paint(page);
          assert.equal(await page.evaluate(() => window.__navbarPjaxToken), 'alive', 'A full reload masked PJAX failure');
          assert.equal(await page.locator('.navbar-main .has-dropdown').count(), 0);
          await escape(page);
          await page.evaluate(() => { for (let i = 0; i < 3; i++) document.dispatchEvent(new Event('pjax:complete')); });
          await paint(page);
          await foldedMenu(page);
          await page.setViewportSize(desktop);
          await paint(page);
          await addDropdowns(page);
          await dropdownMenu(page);
          await page.setViewportSize(mobile);
          await paint(page);
        }
      }
    });

    if (process.argv.includes('--diagram-viewer')) {
      await check('native diagram dialog: Escape closes only the dialog', async () => {
        await load(page, base, mobile, '/2026/12/15/kubernetes-inplace-pod-resize/');
        const fullscreen = page.locator('.article-diagram [data-action="fullscreen"]').first();
        await fullscreen.click();
        await page.locator('.diagram-dialog').waitFor({ state: 'visible' });
        await page.evaluate(() => {
          window.__navbarDialogCancel = 0;
          window.__navbarDocumentEscape = 0;
          document.querySelector('.diagram-dialog').addEventListener('cancel', () => window.__navbarDialogCancel++);
          document.addEventListener('keydown', event => { if (event.key === 'Escape') window.__navbarDocumentEscape++; });
          // Seed an open background menu while the native dialog makes it inert.
          document.querySelector('.navbar-toggle').click();
        });
        assert.equal(await page.locator('.navbar-toggle').getAttribute('aria-expanded'), 'true');
        await escape(page);
        await page.waitForFunction(() => !document.querySelector('.diagram-dialog'));
        assert.equal(await page.evaluate(() => window.__navbarDialogCancel), 1, 'Native Escape cancel was prevented');
        assert.equal(await page.evaluate(() => window.__navbarDocumentEscape), 0, 'Dialog Escape leaked to the navbar');
        assert.equal(await page.locator('.navbar-toggle').getAttribute('aria-expanded'), 'true', 'Dialog Escape closed the background menu');
        assert.equal(await page.locator('.navbar-main').evaluate(node => node.classList.contains('is-open')), true);
        assert.equal(await fullscreen.evaluate(node => node === document.activeElement), true);
        await escape(page);
        assert.equal(await page.locator('.navbar-toggle').getAttribute('aria-expanded'), 'false');
        assert.equal(await fullscreen.evaluate(node => node === document.activeElement), true);
      });
    }

    const upstream = fs.readFileSync(path.join(path.dirname(require.resolve('hexo-theme-icarus/package.json')), 'source', 'js', 'navbar.js'), 'utf8');
    const original = "$navbar.find('.has-dropdown').filter(':hover').addClass('is-hover-closed');";
    const fixed = "$navbar.find('.has-dropdown').filter(function() { return this.matches(':hover'); }).addClass('is-hover-closed');";
    assert.equal(fs.readFileSync(path.join(root, 'public', 'js', 'navbar.js'), 'utf8'), upstream.replace(original, fixed),
      'Generated navbar must differ from the theme only in the hover filter');
    assert.ok(!fs.existsSync(path.join(root, 'public', 'scripts', '_navbar.cjs')), 'Build-only override leaked into public/');
    assert.deepEqual(resourceErrors, [], 'Selected-origin resource errors');
    console.log(`All ${checked} navbar checks passed; no browser errors or external requests`);
  } catch (error) {
    failure = error.message;
    throw error;
  } finally {
    fs.writeFileSync(path.join(evidence, 'navbar.json'), JSON.stringify({ base, checkedCases: checked,
      diagramViewer: process.argv.includes('--diagram-viewer'), results, errors, resourceErrors, failure }, null, 2) + '\n');
    if (browser) await browser.close();
    if (server) await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
