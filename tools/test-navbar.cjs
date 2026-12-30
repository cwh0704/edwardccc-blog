'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { patchNavbar, overrideNavbar } = require('../source/scripts/_navbar.cjs');

const theme = path.dirname(require.resolve('hexo-theme-icarus/package.json'));
const source = fs.readFileSync(path.join(theme, 'source', 'js', 'navbar.js'), 'utf8');
const broken = "$navbar.find('.has-dropdown').filter(':hover').addClass('is-hover-closed');";
const fixed = "$navbar.find('.has-dropdown').filter(function() { return this.matches(':hover'); }).addClass('is-hover-closed');";

test('changes only the unsupported hover selector in the actual theme script', () => {
  assert.equal(source.split(broken).length, 2, 'Theme changed: review the override');
  assert.equal(patchNavbar(source), source.replace(broken, fixed));
});

test('an already patched route is unchanged', () => {
  const patched = patchNavbar(source);
  assert.equal(patchNavbar(patched), patched);
});

test('missing or duplicated targets fail rather than silently changing other code', () => {
  for (const changed of ['', source.replace(broken, ''), source + broken]) {
    assert.throws(() => patchNavbar(changed), /expected one Icarus hover filter/);
  }
});

test('after_generate consumes the route stream and overrides only js/navbar.js', async () => {
  const writes = [];
  await overrideNavbar.call({ route: {
    get(route) {
      assert.equal(route, 'js/navbar.js');
      return Readable.from([Buffer.from(source.slice(0, 100)), Buffer.from(source.slice(100))]);
    },
    set(route, content) { writes.push({ route, content }); }
  } });
  assert.deepEqual(writes, [{ route: 'js/navbar.js', content: source.replace(broken, fixed) }]);
});

test('repeated generation never applies the patch twice', async () => {
  let content = source;
  const context = { route: {
    get() { return Readable.from([content]); },
    set(route, patched) { assert.equal(route, 'js/navbar.js'); content = patched; }
  } };
  for (let cycle = 0; cycle < 3; cycle++) await overrideNavbar.call(context);
  assert.equal(content, source.replace(broken, fixed));
});

test('missing assets and stream errors fail the build', async () => {
  const set = () => assert.fail('A failed read must not overwrite the route');
  await assert.rejects(overrideNavbar.call({ route: { get: () => null, set } }), /js\/navbar.js is missing/);
  await assert.rejects(overrideNavbar.call({ route: {
    get: () => new Readable({ read() { this.destroy(new Error('Test stream failure')); } }), set
  } }), /Test stream failure/);
});
