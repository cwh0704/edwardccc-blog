'use strict';

function escapeHtml(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Walk fences, rather than matching nested examples with one regular expression.
// Only standalone Mermaid/PlantUML fences become HTML; other code stays byte-for-byte.
function renderDiagramFences(markdown, options = {}) {
  const lines = markdown.split('\n');
  const output = [];
  let index = 0;
  let count = 0;
  let plantumlCount = 0;
  while (index < lines.length) {
    const opening = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(lines[index]);
    if (!opening) {
      output.push(lines[index++]);
      continue;
    }
    const fence = opening[1];
    const start = index++;
    const closing = new RegExp('^ {0,3}' + fence[0] + '{' + fence.length + ',}\\s*$');
    while (index < lines.length && !closing.test(lines[index])) index++;
    const kind = opening[2].trim().toLowerCase();
    const plantuml = kind === 'plantuml' || kind === 'puml';
    if (kind !== 'mermaid' && !plantuml) {
      output.push(...lines.slice(start, Math.min(index + 1, lines.length)));
    } else {
      const name = plantuml ? 'PlantUML' : 'Mermaid';
      if (index === lines.length) throw new Error('Unclosed ' + name + ' fence');
      const source = lines.slice(start + 1, index).join('\n');
      if (!source.trim()) throw new Error('Empty ' + name + ' diagram');
      const title = plantuml
        ? (/^\s*title\s+(.+)$/mi.exec(source) || [])[1] || `PlantUML 图表 ${++plantumlCount}`
        : (/^\s*accTitle:\s*(.+)$/m.exec(source) || [])[1] || `技术图表 ${++count}`;
      // A blank source line must not terminate Marked's enclosing raw HTML block.
      // HTML entities decode back to exact newlines in both the renderer and fallback.
      const escaped = escapeHtml(source).replace(/\n/g, '&#10;');
      let asset;
      if (plantuml) {
        if (typeof options.renderPlantUML !== 'function') throw new Error('PlantUML renderer is not configured');
        const rendered = options.renderPlantUML(source);
        if (!rendered || !/^\//.test(rendered.src) || /^\/\//.test(rendered.src) ||
            !(rendered.width > 0 && rendered.height > 0)) throw new Error('Invalid local PlantUML asset');
        asset = `<img class="plantuml not-gallery-item" data-diagram="plantuml" src="${escapeHtml(rendered.src)}" width="${rendered.width}" height="${rendered.height}" alt="${escapeHtml(title)}">`;
      } else asset = `<pre class="mermaid" aria-label="${escapeHtml(title)}">${escaped}</pre>`;
      output.push(
        plantuml ? '<figure class="article-diagram" data-diagram-kind="plantuml" data-render-state="ok">' : '<figure class="article-diagram">',
        `<figcaption>${escapeHtml(title)}</figcaption>`,
        '<div class="diagram-viewport" tabindex="0" role="group" aria-label="可横向滚动的完整图表">',
        asset,
        '</div>',
        '<details class="diagram-source"><summary>查看图表源码</summary>',
        `<pre><code>${escaped}</code></pre></details>`,
        plantuml ? '<noscript>图表为本地生成的完整 SVG，可展开源码阅读。</noscript>' : '<noscript>图表需要 JavaScript，可展开源码阅读。</noscript>',
        '</figure>'
      );
    }
    index++;
  }
  return output.join('\n');
}

module.exports = { escapeHtml, renderDiagramFences };
