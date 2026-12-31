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

const localPlantUML = { renderPlantUML: () => ({ src: '/img/diagrams/plantuml/test.svg', width: 600, height: 300 }) };

test('renders PlantUML and puml fences as complete images with exact source fallback', () => {
  for (const language of ['plantuml', 'puml', 'PlantUML']) {
    const source = '@startuml\ntitle 请求与返回\nAlice -> Bob: <请求>\n\nBob --> Alice: 完整响应\n@enduml';
    let received;
    const html = renderDiagramFences('~~~' + language + '\n' + source + '\n~~~', { renderPlantUML: input => { received = input; return localPlantUML.renderPlantUML(); } });
    assert.equal(received, source);
    assert.match(html, /data-diagram-kind="plantuml"/);
    assert.match(html, /<img class="plantuml not-gallery-item"/);
    assert.match(html, /width="600" height="300"/);
    assert.match(html, /<figcaption>请求与返回<\/figcaption>/);
    assert.match(html, /&lt;请求&gt;&#10;&#10;/);
    assert.ok(!html.includes('<svg'));
    assert.match(html, /<details class="diagram-source">/);
  }
});

test('does not transform PlantUML examples inside other or longer fences', () => {
  for (const text of ['````markdown\n```plantuml\n@startuml\n@enduml\n```\n````', '```text\n@startuml\n@enduml\n```', '```plantuml example\n@startuml\n@enduml\n```']) {
    assert.equal(renderDiagramFences(text, localPlantUML), text);
  }
});

test('keeps Mermaid output unchanged when the PlantUML renderer is present', () => {
  const text = '```mermaid\nflowchart TD\naccTitle: 原有图表\nA --> B\n```';
  assert.equal(renderDiagramFences(text, localPlantUML), renderDiagramFences(text));
});

test('rejects incomplete PlantUML, absent renderers and non-local image URLs', () => {
  assert.throws(() => renderDiagramFences('```plantuml\n```', localPlantUML), /Empty/);
  assert.throws(() => renderDiagramFences('```puml\n@startuml', localPlantUML), /Unclosed/);
  const text = '```plantuml\n@startuml\n@enduml\n```';
  assert.throws(() => renderDiagramFences(text), /not configured/);
  for (const src of ['javascript:alert(1)', '//remote.invalid/a.svg', 'https://remote.invalid/a.svg']) {
    assert.throws(() => renderDiagramFences(text, { renderPlantUML: () => ({ src, width: 1, height: 1 }) }), /Invalid local/);
  }
});
