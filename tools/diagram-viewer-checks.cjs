'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pngDimensions } = require('../source/js/diagram-viewer.js');

async function camera(surface) {
  return surface.evaluate(node => ({ scale: Number(node.dataset.scale), x: Number(node.dataset.panX),
    y: Number(node.dataset.panY), width: node.clientWidth, height: node.clientHeight }));
}
async function paint(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}
async function waitReady(page) {
  await page.waitForFunction(() => {
    const figures = [...document.querySelectorAll('.article-diagram')];
    return figures.length && figures.every(figure => figure.dataset.viewerReady === '1' ||
      figure.dataset.viewerReady === 'error' || figure.dataset.renderState === 'error');
  }, null, { timeout: 120000 });
  assert.equal(await page.locator('.article-diagram:not([data-viewer-ready="1"])').count(), 0, 'Diagram viewer failed to initialize');
  await paint(page);
}
async function downloadAsset(page, host, format, destination) {
  await host.locator('.diagram-export-menu > summary').click();
  await paint(page);
  const menuBox = await host.locator('.diagram-export-options').boundingBox();
  assert.ok(menuBox && menuBox.x >= 0 && menuBox.x + menuBox.width <= page.viewportSize().width + 1,
    'Export menu extends outside the viewport: ' + JSON.stringify({ menuBox, viewport: page.viewportSize() }));
  const downloadPromise = page.waitForEvent('download', { timeout: 25000 });
  let download;
  try {
    [download] = await Promise.all([downloadPromise,
      host.locator(`[data-action="export-${format}"]`).click({ timeout: 10000 })]);
  } catch (error) {
    throw new Error(`No ${format.toUpperCase()} download: ${await host.locator('.diagram-status').textContent()} (${error.message})`);
  }
  assert.equal(await download.failure(), null);
  assert.ok(download.suggestedFilename().endsWith('.' + format));
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  await download.saveAs(destination);
  return fs.readFileSync(destination);
}
async function verifyExports(page, host, directory, name) {
  const svg = host.locator('.mermaid svg').first();
  const before = await svg.evaluate(node => ({ viewBox: node.getAttribute('viewBox'),
    width: node.viewBox.baseVal.width, height: node.viewBox.baseVal.height,
    ids: [...node.querySelectorAll('[id]')].map(item => item.id).sort(),
    labels: [...node.querySelectorAll('.nodeLabel,.edgeLabel,text')].map(item => item.textContent) }));
  const text = (await downloadAsset(page, host, 'svg', path.join(directory, name + '.svg'))).toString('utf8');
  const after = await page.evaluate(text => {
    const doc = new DOMParser().parseFromString(text, 'image/svg+xml'), node = doc.documentElement;
    return { error: Boolean(doc.querySelector('parsererror')), tag: node.localName, viewBox: node.getAttribute('viewBox'),
      width: Number(node.getAttribute('width')), height: Number(node.getAttribute('height')),
      ids: [...node.querySelectorAll('[id]')].map(item => item.id).sort(),
      labels: [...node.querySelectorAll('.nodeLabel,.edgeLabel,text')].map(item => item.textContent) };
  }, text);
  assert.equal(after.error, false, 'Exported SVG is not valid XML'); assert.equal(after.tag, 'svg');
  assert.equal(after.viewBox, before.viewBox, 'Export cropped the SVG viewBox');
  assert.equal(after.width, before.width); assert.equal(after.height, before.height);
  assert.deepEqual(after.ids, before.ids, 'Export lost nodes, markers or clip paths');
  assert.deepEqual(after.labels, before.labels, 'Export lost diagram labels');
  const buffer = await downloadAsset(page, host, 'png', path.join(directory, name + '.png'));
  assert.equal(buffer.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const dimensions = { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  assert.deepEqual(dimensions, pngDimensions(before), 'PNG changed the complete diagram aspect ratio');
  const foreground = await page.evaluate(async base64 => {
    const image = new Image();
    await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = reject; image.src = 'data:image/png;base64,' + base64; });
    const canvas = document.createElement('canvas'); canvas.width = 256; canvas.height = 256;
    const context = canvas.getContext('2d'); context.drawImage(image, 0, 0, 256, 256);
    const pixels = context.getImageData(0, 0, 256, 256).data;
    let count = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (Math.abs(pixels[i] - 7) + Math.abs(pixels[i + 1] - 6) + Math.abs(pixels[i + 2] - 15) > 30) count++;
    }
    return count;
  }, buffer.toString('base64'));
  assert.ok(foreground > 40, 'PNG is blank or only contains the background');
  return { svg: { width: before.width, height: before.height, labels: before.labels.length }, png: dimensions, foreground };
}
module.exports = { camera, paint, waitReady, downloadAsset, verifyExports };
