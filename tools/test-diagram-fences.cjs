'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { renderDiagramFences } = require('./diagram-fences.cjs');

test('keeps ordinary fences and prose unchanged', () => {
  const text = '正文\n\n```java\nString s = "-->";\n```\n\n后文\n';
  assert.equal(renderDiagramFences(text), text);
});

test('renders and escapes a complete Mermaid source, with a readable fallback', () => {
  const text = '```mermaid\nflowchart TD\naccTitle: A 与 B\nA["<script>alert(1)</script>"] --> B["结束"]\n```';
  const html = renderDiagramFences(text);
  assert.ok(html.includes('<pre class="mermaid"'));
  assert.ok(html.includes('<figcaption>A 与 B</figcaption>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('<details class="diagram-source">'));
});

test('does not transform a Mermaid example inside a longer outer fence', () => {
  const text = '````markdown\n```mermaid\nflowchart TD\nA --> B\n```\n````';
  assert.equal(renderDiagramFences(text), text);
});

test('encodes blank diagram lines without losing them in the DOM', () => {
  const html = renderDiagramFences('```mermaid\nflowchart TD\nA --> B\n\nB --> C\n```');
  assert.ok(html.includes('A --&gt; B&#10;&#10;B --&gt; C'));
  assert.ok(!html.includes('A --&gt; B\n\nB --&gt; C'));
});

test('accepts tilde fences and multiple independent diagrams', () => {
  const html = renderDiagramFences('~~~mermaid\nflowchart TD\nA --> B\n~~~\n\n```mermaid\nsequenceDiagram\nA->>B: hello\n```');
  assert.equal((html.match(/class="article-diagram"/g) || []).length, 2);
});

test('rejects empty or unclosed Mermaid fences', () => {
  assert.throws(() => renderDiagramFences('```mermaid\n```'), /Empty/);
  assert.throws(() => renderDiagramFences('```mermaid\nA --> B'), /Unclosed/);
});
