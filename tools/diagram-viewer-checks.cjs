'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

async function paint(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}
async function waitReady(page) {
  await page.waitForFunction(() => {
    const figures = [...document.querySelectorAll('.article-diagram')];
    return figures.length && figures.every(figure => ['1', 'error'].includes(figure.dataset.viewerReady) || figure.dataset.renderState === 'error');
  }, null, { timeout: 120000 });
  assert.equal(await page.locator('.article-diagram:not([data-viewer-ready="1"])').count(), 0, 'Diagram gallery adapter failed');
  assert.equal(await page.locator('.diagram-button,.diagram-toolbar,.diagram-dialog').count(), 0, 'Custom viewer UI must not return');
  await paint(page);
}
async function openGallery(page, host) {
  await host.locator('.diagram-gallery-link').click();
  await page.waitForFunction(() => {
    const image = document.querySelector('.lg-show .lg-current .lg-image');
    return image && image.complete && image.naturalWidth > 0;
  }, null, { timeout: 30000 });
  const gallery = page.locator('.lg-container.lg-show');
  assert.equal(await gallery.count(), 1, 'More than one native gallery opened');
  return gallery;
}
async function closeGallery(page) {
  await page.locator('.lg-container.lg-show .lg-close').click();
  await page.waitForFunction(() => !document.querySelector('.lg-container.lg-show') && !document.body.classList.contains('lg-on'));
}
async function downloadOriginal(page, gallery, destination) {
  const promise = page.waitForEvent('download', { timeout: 25000 });
  const [download] = await Promise.all([promise, gallery.locator('[id^="lg-download-"]').click()]);
  assert.equal(await download.failure(), null);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  await download.saveAs(destination);
  return { buffer: fs.readFileSync(destination), filename: download.suggestedFilename() };
}
async function verifyExports(page, host, directory, name) {
  const before = await host.locator('.mermaid svg').evaluate(node => ({ viewBox: node.getAttribute('viewBox'),
    width: node.viewBox.baseVal.width, height: node.viewBox.baseVal.height,
    ids: [...node.querySelectorAll('[id]')].map(item => item.id).sort(),
    labels: [...node.querySelectorAll('.nodeLabel,.edgeLabel,text')].map(item => item.textContent) }));
  const gallery = await openGallery(page, host);
  const download = await downloadOriginal(page, gallery, path.join(directory, name + '.svg'));
  assert.ok(download.filename.endsWith('.svg'));
  const after = await page.evaluate(text => {
    const doc = new DOMParser().parseFromString(text, 'image/svg+xml'), node = doc.documentElement;
    return { error: Boolean(doc.querySelector('parsererror')), tag: node.localName, viewBox: node.getAttribute('viewBox'),
      width: Number(node.getAttribute('width')), height: Number(node.getAttribute('height')),
      ids: [...node.querySelectorAll('[id]')].map(item => item.id).sort(),
      labels: [...node.querySelectorAll('.nodeLabel,.edgeLabel,text')].map(item => item.textContent) };
  }, download.buffer.toString('utf8'));
  assert.equal(after.error, false, 'Original SVG download is invalid XML'); assert.equal(after.tag, 'svg');
  assert.equal(after.viewBox, before.viewBox, 'Original download cropped the SVG viewBox');
  assert.equal(after.width, before.width); assert.equal(after.height, before.height);
  assert.deepEqual(after.ids, before.ids, 'Original download lost nodes, markers or clip paths');
  assert.deepEqual(after.labels, before.labels, 'Original download lost labels');
  await closeGallery(page);
  return { width: before.width, height: before.height, labels: before.labels.length, completeOriginalSVG: true };
}
async function zoomState(gallery) {
  return gallery.locator('.lg-current .lg-image').evaluate(image => {
    const matrix = new DOMMatrixReadOnly(image.style.transform || getComputedStyle(image).transform);
    const wrap = image.closest('.lg-img-wrap');
    return { scale: matrix.a, imageTransform: image.style.transform, pan: wrap.style.transform,
      naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight };
  });
}
module.exports = { paint, waitReady, openGallery, closeGallery, downloadOriginal, verifyExports, zoomState };
