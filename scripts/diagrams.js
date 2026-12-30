/* Self-host Mermaid. No diagram text, cookies or article content leaves the site. */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { renderDiagramFences } = require('../tools/diagram-fences.cjs');

hexo.extend.filter.register('before_post_render', function (data) {
  data.content = renderDiagramFences(data.content);
  return data;
}, 5);

hexo.extend.filter.register('after_render:html', function (html) {
  if (!html || !html.includes('</body>') || html.includes('/js/diagrams.js')) return html;
  const root = (this.config.root || '/').replace(/\/?$/, '/');
  return html.replace('</body>', `<script defer src="${root}js/diagrams.js"></script>\n</body>`);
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
