/* Generate isolated real Hexo pages, then exercise the same Icarus/lightGallery UI. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Hexo = require('hexo');
const { chromium } = require('playwright');
const { createServer } = require('./check-diagrams.cjs');
const { createRenderer, validateSVG } = require('./plantuml-renderer.cjs');
const { KATEX_ROUTE } = require('./markdown-extensions.cjs');
const { openGallery, closeGallery, downloadOriginal, paint, zoomState } = require('./diagram-viewer-checks.cjs');
const root = path.resolve(__dirname, '..');
const evidence = path.join(root, 'tools/online-verification/markdown-extensions');
const site = path.join(evidence, 'site');
const routes = { a: '/rendering-fixture/a/', b: '/rendering-fixture/b/', combined: '/rendering-fixture/combined/', excerpts: '/rendering-fixture/excerpts/' };
const errors = [], failures = [], blocked = new Set(), results = [];
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

function postHashes() {
  const dir = path.join(root, 'source/_posts');
  return Object.fromEntries(fs.readdirSync(dir).filter(name => name.endsWith('.md')).sort().map(name => [name, digest(fs.readFileSync(path.join(dir, name)))]));
}

async function generateFixtures() {
  const hexo = new Hexo(root, { silent: true });
  try {
    await hexo.init();
    // Never write fixture pages to the deployable public directory.
    hexo.public_dir = site + path.sep;
    hexo.config.public_dir = path.relative(root, site) + '/';
    const pages = [];
    for (const [key, title] of [['a', '渲染扩展本地夹具 A'], ['b', '渲染扩展本地夹具 B']]) {
      const file = path.join(root, 'tools/fixtures/markdown-extensions/page-' + key + '.md');
      const source = fs.readFileSync(file, 'utf8').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
      const data = await hexo.post.render(file, { source: path.relative(root, file), full_source: file, path: routes[key].slice(1) + 'index.html', content: source, title, layout: 'page' });
      pages.push({ path: routes[key].slice(1) + 'index.html', layout: ['page'], data });
    }
    pages.push({ path: routes.combined.slice(1) + 'index.html', layout: ['page'], data: {
      title: '多个文章片段的脚注隔离', layout: 'page',
      content: pages.map((page, index) => `<section data-fixture-document="${index}">${page.data.content}</section>`).join('\n')
    } });
    pages.push({ path: routes.excerpts.slice(1) + 'index.html', layout: ['page'], data: {
      title: '首页摘要的脚注跳转', layout: 'page', content: pages.slice(0, 2).map((page, index) => {
        const paragraph = /<p>[\s\S]*?<\/p>/.exec(page.data.content)[0];
        const route = index === 0 ? routes.a : routes.b;
        return `<article class="article" data-fixture-excerpt="${index}"><h1 class="title"><a href="${route}">${page.data.title}</a></h1><div class="content">${paragraph}</div><a class="article-more" href="${route}#more">阅读全文</a></article>`;
      }).join('\n')
    } });
    hexo.extend.generator.register('markdown-extension-fixtures', () => pages);
    await hexo.call('generate', {});
    // A second generation reuses the post database/cache and must still emit SVG assets.
    await hexo.call('generate', {});
    for (const route of Object.values(routes)) assert.ok(fs.existsSync(path.join(site, route.slice(1), 'index.html')), 'Fixture page was not generated: ' + route);
    results.push({ actualHexoBuild: true, isolatedPublicDirectory: true, incrementalBuild: true });
  } finally { await hexo.exit(); }
}

function inspectArchive() {
  let formulas = 0, diagrams = 0, posts = 0;
  for (const name of Object.keys(postHashes())) {
    const markdown = fs.readFileSync(path.join(root, 'source/_posts', name), 'utf8');
    const date = /^date:\s*(\d{4})-(\d{2})-(\d{2})/m.exec(markdown);
    assert.ok(date, name + ': date missing');
    const html = fs.readFileSync(path.join(root, 'public', date.slice(1).join('/'), name.slice(0, -3), 'index.html'), 'utf8');
    const count = (html.match(/class="katex"/g) || []).length;
    assert.equal(count, name === 'graphrag-knowledge-graph.md' ? 11 : 0, name + ': code dollars were parsed as math, or prose math was lost');
    formulas += count;
    diagrams += (html.match(/class="article-diagram"/g) || []).length;
    posts++;
  }
  assert.equal(posts, 204); assert.equal(formulas, 11); assert.equal(diagrams, 29);
  const graph = fs.readFileSync(path.join(root, 'public/2026/03/19/graphrag-knowledge-graph/index.html'), 'utf8');
  assert.ok(graph.includes('Map 批次数 N') && graph.includes('Reduce 输入 Token'), 'GraphRAG text-fenced calculations were lost');
  results.push({ originalPosts: posts, renderedExistingFormulas: formulas, unchangedMermaidDiagrams: diagrams, codeDollarExclusions: true });
}

async function configure(page, base) {
  page.on('pageerror', error => errors.push({ url: page.url(), message: error.message }));
  page.on('response', response => {
    if (new URL(response.url()).origin === base && response.status() >= 400) failures.push(response.url());
  });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === base || ['data:', 'blob:'].includes(url.protocol)) return route.continue();
    blocked.add(url.origin); return route.abort();
  });
}

async function ready(page) {
  await page.waitForFunction(() => {
    const figures = [...document.querySelectorAll('.article-diagram')];
    return figures.length === 3 && figures.every(node => node.dataset.renderState === 'ok' && node.dataset.viewerReady === '1');
  }, null, { timeout: 60000 });
  await page.evaluate(async () => { await document.fonts.ready; });
  await paint(page);
}

async function inspect(page, base, width) {
  await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
  await page.goto(base + routes.a, { waitUntil: 'load' }); await ready(page);
  assert.equal(await page.locator('.article .content .katex').count(), 6, 'KaTeX formulas or nested TeX braces were lost');
  assert.equal(await page.locator('.katex-display').count(), 2);
  assert.equal(await page.locator('[data-footnote-ref]').count(), 3);
  assert.equal(await page.locator('[data-footnote-backref]').count(), 3);
  assert.equal(await page.locator(`link[href="/${KATEX_ROUTE}katex.min.css"]`).count(), 1);
  assert.equal(await page.locator('.diagram-button,.diagram-toolbar,.diagram-layer,.article-diagram-layout').count(), 0);
  const ids = await page.locator('.article .content [id]').evaluateAll(nodes => nodes.map(node => node.id));
  assert.equal(new Set(ids).size, ids.length, 'Duplicate IDs in a rendered document');
  const targets = await page.locator('[data-footnote-ref],[data-footnote-backref]').evaluateAll(nodes => nodes.map(node => ({
    id: node.getAttribute('href').slice(1), exists: Boolean(document.getElementById(node.getAttribute('href').slice(1)))
  })));
  assert.ok(targets.every(target => target.exists));
  const code = await page.locator('.article .content pre, .article .content code').allTextContents();
  for (const value of ['$pk$', '$$EnhancerBySpringCGLIB', 'lab:bucket:$bucket', "SELECT $1, $2, '$x$';", 'Map 批次数 N', '$x$ [^shared]']) {
    assert.ok(code.some(text => text.includes(value)), 'Code changed: ' + value);
  }
  assert.ok((await page.locator('.article .content').innerText()).includes('价格 $5 和 $10'));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Math or diagrams widened the page');
  const plantuml = page.locator('.article-diagram[data-diagram-kind="plantuml"]');
  assert.equal(await plantuml.count(), 2);
  for (let index = 0; index < 2; index++) {
    const host = plantuml.nth(index), image = host.locator('img.plantuml');
    const info = await image.evaluate(node => ({ src: node.getAttribute('src'), width: node.naturalWidth, height: node.naturalHeight,
      visible: node.getBoundingClientRect().width, canvas: node.closest('.diagram-viewport').clientWidth,
      ratio: node.getBoundingClientRect().width / node.getBoundingClientRect().height }));
    assert.ok(info.width > 0 && info.height > 0 && info.visible <= info.canvas + 2);
    assert.ok(Math.abs(info.ratio - info.width / info.height) < 0.01, 'PlantUML SVG was cropped');
    const svg = fs.readFileSync(path.join(site, info.src.slice(1)), 'utf8');
    const size = validateSVG(svg); assert.equal(size.width, info.width); assert.equal(size.height, info.height);
    const labels = index === 0 ? ['客户端', '缓存', '数据库', '查询缓存', '返回缓存结果', '完整结果', '返回响应']
      : ['入口服务', '缓存服务', '主数据库', '读取缓存', '回源查询', '返回完整结果'];
    for (const label of labels) assert.ok(svg.includes(label), 'Incomplete PlantUML label: ' + label);
    assert.equal(await host.locator('svg').count(), 0, 'PlantUML was injected as active inline SVG');
    await host.screenshot({ path: path.join(evidence, `plantuml-${index}-${width}.png`) });
    if (width >= 1000) {
      const gallery = await openGallery(page, host);
      await page.waitForFunction(() => Boolean(document.querySelector('.lg-show .lg-current.lg-zoomable')));
      assert.equal(await gallery.locator('.lg-current svg').count(), 0);
      for (const id of ['lg-zoom-in', 'lg-zoom-out', 'lg-actual-size', 'lg-download']) assert.equal(await gallery.locator(`[id^="${id}-"]`).count(), 1);
      const initial = await zoomState(gallery);
      await gallery.locator('[id^="lg-zoom-in-"]').click(); await paint(page);
      assert.ok((await zoomState(gallery)).scale > initial.scale, 'Native PlantUML zoom did not zoom');
      const file = await downloadOriginal(page, gallery, path.join(evidence, `plantuml-${index}.svg`));
      assert.equal(file.buffer.toString('utf8'), svg, 'Plugin download was not the complete original SVG');
      await gallery.locator('.lg-outer').screenshot({ path: path.join(evidence, `plantuml-gallery-${index}.png`) });
      await closeGallery(page);
      assert.equal(await host.locator('.diagram-gallery-link').evaluate(node => node === document.activeElement), true);
    }
  }
  await page.locator('.article .content .footnotes').screenshot({ path: path.join(evidence, `footnotes-${width}.png`) });
  await page.locator('.article .content > p').first().screenshot({ path: path.join(evidence, `math-inline-${width}.png`) });
  await page.locator('.katex-display').first().screenshot({ path: path.join(evidence, `math-display-${width}.png`) });
  const reference = page.locator('[data-footnote-ref]').nth(1);
  const target = await reference.getAttribute('href'); await reference.click();
  await page.waitForFunction(hash => location.hash === hash, target);
  const backlink = page.locator(target).locator('[data-footnote-backref]').nth(1);
  const back = await backlink.getAttribute('href'); await backlink.click();
  await page.waitForFunction(hash => location.hash === hash, back);
  results.push({ viewport: width, math: 6, footnoteReferences: 3, repeatedBacklinks: true, plantuml: 2,
    mermaid: 1, originalSVGDownloads: width >= 1000, nativeZoom: width >= 1000, noCustomUI: true, noPageOverflow: true });
}

async function pjax(page, base) {
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto(base + '/about/', { waitUntil: 'load' });
  assert.equal(await page.locator(`link[href="/${KATEX_ROUTE}katex.min.css"]`).count(), 1);
  await page.evaluate(() => { window.__markdownPjaxToken = 'alive'; });
  const click = async route => {
    await page.evaluate(route => { const link = document.querySelector('.navbar-start a'); link.href = route; link.click(); }, route);
    await page.waitForFunction(route => location.pathname === route, route, { timeout: 30000 });
  };
  for (let cycle = 0; cycle < 3; cycle++) {
    await click(routes.a); await ready(page);
    assert.equal(await page.evaluate(() => window.__markdownPjaxToken), 'alive');
    assert.equal(await page.locator('.katex').count(), 6);
    assert.equal(await page.locator('[data-footnote-ref]').count(), 3);
    const first = await page.locator('[data-footnote-ref]').first().getAttribute('id');
    await page.evaluate(() => { for (let i = 0; i < 3; i++) document.dispatchEvent(new Event('pjax:complete')); });
    assert.equal(await page.locator('.diagram-gallery-link').count(), 3);
    await openGallery(page, page.locator('.article-diagram').first());
    await click(routes.b);
    await page.waitForFunction(() => !document.querySelector('.lg-container'), null, { timeout: 5000 });
    assert.equal(await page.locator('.katex').count(), 1);
    assert.equal(await page.locator('[data-footnote-ref]').count(), 1);
    assert.notEqual(await page.locator('[data-footnote-ref]').getAttribute('id'), first, 'Footnote namespaces leaked across articles');
    assert.equal(await page.locator('[data-footnote-ref]').innerText(), '[1]');
    await click('/about/'); assert.equal(await page.locator('.footnotes,.article-diagram').count(), 0);
  }
  await page.goto(base + routes.combined, { waitUntil: 'load' }); await ready(page);
  const ids = await page.locator('.article .content [id]').evaluateAll(nodes => nodes.map(node => node.id));
  assert.equal(new Set(ids).size, ids.length, 'Two article fragments collided on one page');
  assert.equal(await page.locator('.footnotes').count(), 2);
  assert.equal(await page.locator('[data-footnote-ref]').count(), 4);
  await page.goto(base + routes.excerpts, { waitUntil: 'load' });
  const firstExcerpt = page.locator('[data-fixture-excerpt="0"] [data-footnote-ref]');
  const secondExcerpt = page.locator('[data-fixture-excerpt="1"] [data-footnote-ref]');
  assert.equal(await firstExcerpt.count(), 3); assert.equal(await secondExcerpt.count(), 1);
  for (const href of await firstExcerpt.evaluateAll(nodes => nodes.map(node => node.getAttribute('href')))) assert.ok(href.startsWith(routes.a + '#fn-'));
  assert.ok((await secondExcerpt.getAttribute('href')).startsWith(routes.b + '#fn-'));
  const destination = await firstExcerpt.first().getAttribute('href');
  await firstExcerpt.first().click();
  await page.waitForFunction(destination => location.pathname + location.hash === destination, destination);
  assert.equal(await page.locator(destination.slice(destination.indexOf('#'))).count(), 1);
  results.push({ pjaxCycles: 3, firstEntryFromNonMathPage: true, noRepeatedRendering: true, galleryCleanup: true,
    independentFootnotesOnOnePage: true, excerptFootnotesLinkToFullArticle: true });
}

async function noJavaScript(browser, base) {
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 390, height: 844 } });
  const page = await context.newPage(); await configure(page, base);
  try {
    await page.goto(base + routes.a, { waitUntil: 'load' });
    assert.equal(await page.locator('.katex').count(), 6);
    assert.equal(await page.locator('[data-footnote-ref]').count(), 3);
    const images = await page.locator('img.plantuml').evaluateAll(nodes => nodes.map(node => node.complete && node.naturalWidth > 0));
    assert.deepEqual(images, [true, true]);
    assert.equal(await page.locator('.diagram-source').count(), 3);
    await page.locator('.article-diagram').first().screenshot({ path: path.join(evidence, 'no-javascript-plantuml.png') });
    results.push({ noJavaScript: true, plantumlVisible: true, mathVisible: true, footnotesVisible: true, sourceFallbacks: 3 });
  } finally { await context.close(); }
}

async function main() {
  assert.ok(fs.existsSync(path.join(root, 'public/about/index.html')), 'Run npm run build first');
  fs.mkdirSync(evidence, { recursive: true });
  const before = postHashes(), publicHash = digest(fs.readFileSync(path.join(root, 'public/about/index.html')));
  inspectArchive();
  const render = createRenderer(root);
  assert.throws(() => render('@startuml\nthis is invalid ?!?\n@enduml'), /render failed/);
  await generateFixtures();
  assert.equal(digest(fs.readFileSync(path.join(root, 'public/about/index.html'))), publicHash, 'Fixture build changed deployable public output');
  const server = createServer(site); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    browser = await chromium.launch({ args: ['--no-sandbox'] });
    const page = await browser.newPage(); await configure(page, base);
    for (const width of [1366, 390, 320]) { await inspect(page, base, width); console.log('PASS rendering extensions at width', width); }
    await pjax(page, base); await noJavaScript(browser, base);
    // Verify the real GraphRAG page, not only a synthetic formula fragment.
    await page.goto(base + '/2026/03/19/graphrag-knowledge-graph/', { waitUntil: 'load' });
    assert.equal(await page.locator('.article .content .katex').count(), 11);
    await page.waitForFunction(() => [...document.querySelectorAll('.column-main > .card, .column-left > .card')]
      .filter(node => node.offsetWidth > 0 && node.offsetHeight > 0).every(node => {
        const style = getComputedStyle(node), matrix = new DOMMatrixReadOnly(style.transform);
        return Number(style.opacity) > 0.99 && Math.abs(matrix.a - 1) < 0.00001 && Math.abs(matrix.d - 1) < 0.00001;
      }));
    await page.locator('.article .content p').filter({ has: page.locator('.katex') }).first().screenshot({ path: path.join(evidence, 'graphrag-existing-math.png') });
    assert.deepEqual(postHashes(), before, 'An original article source changed');
    assert.deepEqual(errors, []); assert.deepEqual(failures, []); assert.equal(blocked.size, 0);
    fs.writeFileSync(path.join(evidence, 'results.json'), JSON.stringify({ ok: true, results, errors, failures, blocked: [...blocked], articleHashesUnchanged: 204 }, null, 2) + '\n');
    console.log('PASS original 204 posts, 29 Mermaid diagrams, 11 existing formulas; actual PlantUML SVG, native gallery, footnotes, PJAX and no-JS checks');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => {
  fs.mkdirSync(evidence, { recursive: true });
  fs.writeFileSync(path.join(evidence, 'results.json'), JSON.stringify({ ok: false, error: error.stack, results, errors, failures, blocked: [...blocked] }, null, 2) + '\n');
  console.error(error); process.exitCode = 1;
});
