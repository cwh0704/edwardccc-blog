'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fitCamera, zoomAtPoint, containCamera, pngDimensions, MIN_SCALE, MAX_SCALE } = require('../source/js/diagram-viewer.js');

function near(actual, expected) { assert.ok(Math.abs(actual - expected) < 0.00001, `${actual} != ${expected}`); }

test('fit shows the whole diagram with padding, without upscaling small diagrams', () => {
  const size = { width: 1600, height: 1200 }, viewport = { width: 800, height: 600 };
  const camera = fitCamera(size, viewport);
  assert.ok(size.width * camera.scale <= viewport.width - 40);
  assert.ok(size.height * camera.scale <= viewport.height - 40);
  assert.ok(camera.x >= 20 && camera.y >= 20);
  assert.equal(fitCamera({ width: 100, height: 80 }, viewport).scale, 1);
});

test('readable default preserves at least 14px Mermaid labels on desktop', () => {
  const camera = fitCamera({ width: 4000, height: 2000 }, { width: 900, height: 500 }, 'read');
  assert.equal(camera.scale, 0.875);
  assert.equal(camera.x, 20); assert.equal(camera.y, 20);
});

test('mobile readable default uses native diagram size, not a tiny fit-to-screen', () => {
  assert.equal(fitCamera({ width: 1800, height: 1200 }, { width: 290, height: 450 }, 'read').scale, 1);
});

test('readable mobile camera keeps the entry node visible rather than an empty canvas edge', () => {
  const focus = { x: 315, y: 50 };
  const camera = fitCamera({ width: 1080, height: 930 }, { width: 280, height: 480 }, 'read', 20, focus);
  assert.equal(camera.scale, 1); near(camera.x + focus.x, 140);
  assert.ok(camera.y + focus.y > 20 && camera.y + focus.y < 460);
  const fit = fitCamera({ width: 1080, height: 930 }, { width: 280, height: 480 }, 'fit', 20, focus);
  assert.ok(fit.x >= 20 && fit.y >= 20);
});

test('actual size resets to 100% and centres a diagram that fits', () => {
  const camera = fitCamera({ width: 100, height: 100 }, { width: 800, height: 600 }, 'actual');
  assert.deepEqual(camera, { scale: 1, x: 350, y: 250 });
});

test('zoom preserves the world coordinate under the cursor', () => {
  const old = { scale: 0.875, x: -120, y: 40 }, point = { x: 330, y: 170 };
  const next = zoomAtPoint(old, 2.5, point);
  near((point.x - old.x) / old.scale, (point.x - next.x) / next.scale);
  near((point.y - old.y) / old.scale, (point.y - next.y) / next.scale);
});

test('zoom has finite upper/lower limits and round trips without drift', () => {
  const old = { scale: 1, x: 10, y: 20 }, point = { x: 300, y: 200 };
  assert.equal(zoomAtPoint(old, 100, point).scale, MAX_SCALE);
  assert.equal(zoomAtPoint(old, 0, point).scale, MIN_SCALE);
  const roundTrip = zoomAtPoint(zoomAtPoint(old, 4, point), 1, point);
  near(roundTrip.x, old.x); near(roundTrip.y, old.y);
});

test('panning cannot lose every part of the diagram outside the viewport', () => {
  const size = { width: 1000, height: 800 }, viewport = { width: 500, height: 400 };
  const positive = containCamera({ scale: 1, x: 10000, y: 10000 }, size, viewport);
  const negative = containCamera({ scale: 1, x: -10000, y: -10000 }, size, viewport);
  assert.equal(positive.x, 460); assert.equal(positive.y, 360);
  assert.equal(negative.x, -960); assert.equal(negative.y, -760);
});

test('tiny zoomed diagrams cannot be constrained entirely offscreen', () => {
  const camera = containCamera({ scale: MIN_SCALE, x: -1000, y: 1000 },
    { width: 100, height: 100 }, { width: 300, height: 300 });
  assert.equal(camera.x, 0); assert.equal(camera.y, 298);
});

test('PNG export preserves the entire aspect ratio and caps area and edge length', () => {
  for (const size of [{ width: 1000, height: 800 }, { width: 100000, height: 1500 },
    { width: 10000, height: 10000 }, { width: 1, height: 100000 }]) {
    const result = pngDimensions(size);
    assert.ok(result.width > 0 && result.height > 0);
    assert.ok(result.width <= 8192 && result.height <= 8192);
    assert.ok(result.width * result.height <= 16000000);
    const intended = Math.min(2, 8192 / size.width, 8192 / size.height,
      Math.sqrt(16000000 / (size.width * size.height)));
    assert.ok(Math.abs(result.width - size.width * intended) <= 1);
    assert.ok(Math.abs(result.height - size.height * intended) <= 1);
  }
});
