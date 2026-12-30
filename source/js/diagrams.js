// Loaded on every page so that the first PJAX navigation can also render diagrams.
// The larger Mermaid bundle is imported only when a diagram is present.
(function () {
'use strict';
if (window.__blogDiagramsInitialized) return;
window.__blogDiagramsInitialized = true;
const script = document.currentScript || document.querySelector('script[src$="/js/diagrams.js"]');
const assetURL = new URL('../vendor/mermaid/mermaid.esm.min.mjs', script.src).href;
let library;
let running = false;
let requested = false;

async function getMermaid() {
  if (!library) {
    library = import(assetURL).then(({ default: mermaid }) => {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: 'dark',
        fontFamily: 'system-ui, "Microsoft YaHei", sans-serif',
        htmlLabels: true,
        flowchart: { useMaxWidth: false },
        sequence: { useMaxWidth: false, wrap: true },
        suppressErrorRendering: true
      });
      return mermaid;
    }).catch(error => {
      library = undefined;
      throw error;
    });
  }
  return library;
}

async function renderDiagrams() {
  requested = true;
  if (running) return;
  running = true;
  try {
    while (requested) {
      requested = false;
      const nodes = Array.from(document.querySelectorAll('.article-diagram .mermaid:not([data-processed])'));
      if (!nodes.length) continue;
      // Icarus scales cards during entrance. Measuring labels at scale(0.8)
      // produces undersized SVG label boxes that clip after the card reaches scale(1).
      for (const node of nodes) node.closest('.card')?.classList.add('has-diagram');
      let mermaid;
      try {
        mermaid = await getMermaid();
      } catch (error) {
        for (const node of nodes) {
          if (!node.isConnected) continue;
          node.closest('figure').dataset.renderState = 'error';
        }
        console.error('Unable to load local diagram renderer', error);
        continue;
      }
      for (const node of nodes) {
        if (!node.isConnected) continue;
        const figure = node.closest('figure');
        try {
          await mermaid.run({ nodes: [node] });
          if (!node.isConnected) continue;
          const svg = node.querySelector('svg');
          if (!svg) throw new Error('The renderer did not produce an SVG');
          if (svg) {
            const style = document.createElementNS('http://www.w3.org/2000/svg', 'style');
            const id = svg.id.replace(/[^A-Za-z0-9_-]/g, '');
            style.textContent = `#${id} .label{display:initial;font-weight:400;font-size:16px;line-height:1.4}` +
              `#${id} .nodeLabel p,#${id} .edgeLabel p{margin:0;padding:0;font-weight:400;line-height:1.4}`;
            svg.appendChild(style);
          }
          figure.dataset.renderState = 'ok';
          window.BlogDiagramViewer?.mount(figure);
        } catch (error) {
          figure.dataset.renderState = 'error';
          console.error('Unable to render diagram', error);
        }
      }
    }
  } finally {
    running = false;
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', renderDiagrams, { once: true });
} else {
  renderDiagrams();
}
document.addEventListener('pjax:complete', renderDiagrams);
})();
