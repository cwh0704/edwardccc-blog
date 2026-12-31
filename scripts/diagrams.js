/* Self-host Mermaid and render PlantUML offline. Diagram source never leaves the site. */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { renderDiagramFences } = require('../tools/diagram-fences.cjs');
const { createRenderer, registerAssets } = require('../tools/plantuml-renderer.cjs');
let renderPlantUML;

hexo.extend.filter.register('before_post_render', function (data) {
  if (!renderPlantUML) renderPlantUML = createRenderer(this.base_dir, { ...this.config.plantuml, root: this.config.root });
  try { data.content = renderDiagramFences(data.content, { renderPlantUML }); }
  catch (error) { throw new Error((data.source || data.full_source || 'article') + ': ' + error.message, { cause: error }); }
  return data;
}, 5);

hexo.extend.filter.register('after_generate', function () {
  return registerAssets(this);
}, 5);

hexo.extend.filter.register('after_render:html', function (html) {
  if (!html || !html.includes('</body>')) return html;
  const root = (this.config.root || '/').replace(/\/?$/, '/');
  const viewer = `<script defer src="${root}js/diagram-viewer.js"></script>`;
  // Also handle HTML which already contains the bootstrap: the viewer must load first.
  if (!html.includes('/js/diagram-viewer.js') && html.includes('/js/diagrams.js')) {
    html = html.replace(/<script\b[^>]*src=["'][^"']*\/js\/diagrams\.js["'][^>]*>\s*<\/script>/i,
      viewer + '\n$&');
  }
  const scripts = [];
  if (!html.includes('/js/diagram-viewer.js')) scripts.push(viewer);
  if (!html.includes('/js/diagrams.js')) scripts.push(`<script defer src="${root}js/diagrams.js"></script>`);
  return html.replace('</body>', scripts.join('\n') + '\n</body>');
});

hexo.extend.filter.register('after_generate', function () {
  const dist = path.join(this.base_dir, 'node_modules', 'mermaid', 'dist');
  const files = [path.join(dist, 'mermaid.esm.min.mjs')];
  const chunks = path.join(dist, 'chunks', 'mermaid.esm.min');
  function collect(dir) {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, item.name);
      if (item.isDirectory()) collect(absolute);
      else if (item.name.endsWith('.mjs')) files.push(absolute);
    }
  }
  collect(chunks);
  for (const absolute of files) {
    const relative = path.relative(dist, absolute).split(path.sep).join('/');
    this.route.set('vendor/mermaid/' + relative, fs.readFileSync(absolute));
  }
  this.log.info('diagrams: registered %d local Mermaid modules', files.length);
}, 5);
