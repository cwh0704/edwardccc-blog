'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { validateSource, validateSVG, verifyJar, registerAssets, ASSET_ROUTE, CACHE_ROUTE } = require('./plantuml-renderer.cjs');
const { Readable } = require('node:stream');
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100" viewBox="0 0 200 100"><text x="10" y="20">完整 SVG</text></svg>';

test('accepts one complete PlantUML diagram, including non-UML syntax', () => {
  validateSource('@startuml\nAlice -> Bob: 本地请求\n@enduml');
  validateSource('@startmindmap\n* 请求\n** 处理\n@endmindmap');
});

test('rejects incomplete, multiple, mismatched and oversized PlantUML sources', () => {
  for (const source of ['', 'Alice -> Bob', '@startuml\n@endmindmap', '@startuml\n@enduml\n@startuml\n@enduml', '@startuml\n' + 'x'.repeat(65536) + '\n@enduml']) {
    assert.throws(() => validateSource(source));
  }
});

test('rejects file/network/environment access before renderer execution', () => {
  for (const line of ['!include /etc/passwd', '!includeurl https://invalid.example/diagram.puml', '!include <C4/C4>', '!import local.zip', '!theme dark from https://invalid.example', '%getenv("HOME")', '%load_json("/etc/passwd")', '%file_exists("/etc/passwd")']) {
    assert.throws(() => validateSource('@startuml\n' + line + '\n@enduml'), /disabled/);
  }
});

test('requires the pinned JAR hash and never executes a missing/corrupt runtime', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plantuml-hash-test-'));
  try {
    assert.throws(() => verifyJar(path.join(dir, 'missing.jar')), /setup:plantuml/);
    const file = path.join(dir, 'invalid.jar'); fs.writeFileSync(file, 'not an executable');
    assert.throws(() => verifyJar(file), /SHA-256/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('requires complete bounded SVG dimensions', () => {
  assert.deepEqual(validateSVG(svg), { width: 200, height: 100 });
  assert.deepEqual(validateSVG(svg.replace('</svg>', '<?plantuml 1.2026.10?></svg>')), { width: 200, height: 100 });
  assert.deepEqual(validateSVG(svg.replace('</svg>', '<rect style="fill:url(\'\u0023gradient\')"/></svg>')), { width: 200, height: 100 });
  assert.throws(() => validateSVG('<?xml-stylesheet href="https://invalid.example/style.css"?>' + svg), /unsafe/);
  for (const bad of [svg.replace('</svg>', ''), svg.replace('0 0 200 100', '0 0 0 100'), svg.replace('0 0 200 100', '0 0 20000 100'), svg.replace('viewBox=', 'invalid='), '<svg>Syntax Error</svg>']) {
    assert.throws(() => validateSVG(bad));
  }
});

test('rejects active content and external references even in cached SVGs', () => {
  for (const content of ['<script>alert(1)</script>', '<foreignObject><div>HTML</div></foreignObject>', '<a href="javascript:alert(1)">link</a>', '<image href="https://invalid.example/a.svg"/>', '<image href="file:///etc/passwd"/>', '<rect onload="alert(1)"/>', '<style>@import "https://invalid.example/style.css";</style>', '<rect style="fill:url(https://invalid.example/a.svg)"/>']) {
    assert.throws(() => validateSVG(svg.replace('</svg>', content + '</svg>')), /not allowed/);
  }
  assert.throws(() => validateSVG('<!DOCTYPE svg SYSTEM "file:///etc/passwd">' + svg), /unsafe/);
});

test('registers referenced cached assets on incremental builds, not stale unrelated images', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plantuml-routes-test-'));
  const key = 'a'.repeat(64), unused = 'b'.repeat(64), saved = new Map();
  try {
    fs.mkdirSync(path.join(dir, CACHE_ROUTE), { recursive: true });
    fs.writeFileSync(path.join(dir, CACHE_ROUTE, key + '.svg'), svg);
    fs.writeFileSync(path.join(dir, CACHE_ROUTE, unused + '.svg'), svg);
    const hexo = { base_dir: dir, route: { list: () => ['post/index.html'], get: () => Readable.from(['<img src="/blog/' + ASSET_ROUTE + key + '.svg"><pre><code>示例路径 /' + ASSET_ROUTE + unused + '.svg</code></pre>']), set: (name, value) => saved.set(name, value) }, log: { info() {} } };
    await registerAssets(hexo);
    assert.deepEqual([...saved.keys()], [ASSET_ROUTE + key + '.svg']);
    assert.equal(saved.get(ASSET_ROUTE + key + '.svg'), svg);
    fs.unlinkSync(path.join(dir, CACHE_ROUTE, key + '.svg'));
    await assert.rejects(registerAssets(hexo), /missing/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
