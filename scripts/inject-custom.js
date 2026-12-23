/* Inject the custom stylesheet, the local search script, and a canonical link
 * for generated index pages that Icarus leaves without one.
 * Icarus has no custom CSS option, so this is done in an after-render hook.
 */
'use strict';

hexo.extend.filter.register('after_render:html', function (html, data) {
  if (!html || html.indexOf('</head>') === -1) return html;

  const root = (this.config.root || '/').replace(/\/?$/, '/');
  const css = `<link rel="stylesheet" href="${root}css/custom.css">`;
  const js = `<script defer src="${root}js/local-search.js"></script>`;
  const tocJs = `<script defer src="${root}js/floating-toc.js"></script>`;

  if (html.indexOf('/css/custom.css') === -1) {
    html = html.replace('</head>', css + '\n</head>');
  }

  // Remove Icarus' hard-coded "Powered by Hexo & Icarus" footer line.
  html = html.replace(/<p class="is-size-7"><span>&copy;[\s\S]*?<\/p>/, '');

  if (!/rel="canonical"/.test(html) && data && data.path) {
    const siteUrl = (this.config.url || '').replace(/\/$/, '');
    const path = String(data.path).replace(/^\/+/, '').replace(/index\.html$/, '');
    const canonical = siteUrl + '/' + path;
    html = html.replace('</head>', `<link rel="canonical" href="${canonical}">\n</head>`);
  }

  if (html.indexOf('/js/local-search.js') === -1) {
    html = html.replace('</body>', js + '\n</body>');
  }
  if (html.indexOf('/js/floating-toc.js') === -1) {
    html = html.replace('</body>', tocJs + '\n</body>');
  }
  return html;
});
