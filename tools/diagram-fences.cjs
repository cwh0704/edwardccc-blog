'use strict';

function escapeHtml(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Walk fences, rather than matching nested examples with one regular expression.
// Only a standalone Mermaid fence becomes HTML; other code remains byte-for-byte.
function renderDiagramFences(markdown) {
  const lines = markdown.split('\n');
  const output = [];
  let index = 0;
  let count = 0;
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
    if (opening[2].trim().toLowerCase() !== 'mermaid') {
      output.push(...lines.slice(start, Math.min(index + 1, lines.length)));
    } else {
      if (index === lines.length) throw new Error('Unclosed Mermaid fence');
      const source = lines.slice(start + 1, index).join('\n');
      if (!source.trim()) throw new Error('Empty Mermaid diagram');
      const title = (/^\s*accTitle:\s*(.+)$/m.exec(source) || [])[1] || `技术图表 ${++count}`;
      // A blank source line must not terminate Marked's enclosing raw HTML block.
      // HTML entities decode back to exact newlines in both the renderer and fallback.
      const escaped = escapeHtml(source).replace(/\n/g, '&#10;');
      output.push(
        '<figure class="article-diagram">',
        `<figcaption>${escapeHtml(title)}</figcaption>`,
        '<div class="diagram-viewport" tabindex="0" role="group" aria-label="可横向滚动的完整图表">',
        `<pre class="mermaid" aria-label="${escapeHtml(title)}">${escaped}</pre>`,
        '</div>',
        '<details class="diagram-source"><summary>查看图表源码</summary>',
        `<pre><code>${escaped}</code></pre></details>`,
        '<noscript>图表需要 JavaScript，可展开源码阅读。</noscript>',
        '</figure>'
      );
    }
    index++;
  }
  return output.join('\n');
}

module.exports = { escapeHtml, renderDiagramFences };
