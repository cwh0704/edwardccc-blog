/* Adapt complete local diagrams to the theme's lightGallery; no custom viewing UI. */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && root.document && !root.BlogDiagramViewer) {
    root.BlogDiagramViewer = api;
    api.start();
  }
})(typeof window === 'undefined' ? null : window, function () {
  'use strict';
  const controllers = new Set();
  const mounted = new WeakMap();
  const waitingImages = new WeakSet();
  let active = null;
  let started = false;

  function escapeHtml(value) {
    return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function downloadName(title, extension) {
    const name = String(title).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').trim().slice(0, 70) || 'diagram';
    return name + '.' + extension;
  }
  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function svgText(svg, size) {
    const clone = svg.cloneNode(true);
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    clone.setAttribute('width', String(size.width)); clone.setAttribute('height', String(size.height));
    clone.style.width = size.width + 'px'; clone.style.height = size.height + 'px';
    clone.style.maxWidth = 'none';
    const box = svg.viewBox.baseVal;
    const background = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    background.setAttribute('x', String(box.x)); background.setAttribute('y', String(box.y));
    background.setAttribute('width', String(size.width)); background.setAttribute('height', String(size.height));
    background.setAttribute('fill', '#07060f'); clone.insertBefore(background, clone.firstChild);
    return new XMLSerializer().serializeToString(clone);
  }
  function imageURL(image) {
    const url = new URL(image.currentSrc || image.src, location.href);
    if (!['http:', 'https:', 'blob:'].includes(url.protocol) && !/^data:image\//i.test(url.href)) {
      throw new Error('Unsupported diagram image URL');
    }
    return url;
  }

  class Controller {
    constructor(figure, asset) {
      this.figure = figure;
      this.title = figure.querySelector('figcaption')?.textContent.trim() || asset.alt || '技术图表';
      const isSVG = asset.tagName.toLowerCase() === 'svg';
      this.size = isSVG ? { width: asset.viewBox.baseVal.width, height: asset.viewBox.baseVal.height }
        : { width: asset.naturalWidth, height: asset.naturalHeight };
      if (!(this.size.width > 0 && this.size.height > 0)) throw new Error('Invalid diagram dimensions');
      if (isSVG) {
        this.url = URL.createObjectURL(new Blob([svgText(asset, this.size)], { type: 'image/svg+xml' }));
        this.ownedURL = true;
        this.filename = downloadName(this.title, 'svg');
        this.downloadURL = this.url;
        asset.style.width = this.size.width + 'px'; asset.style.height = 'auto';
      } else {
        const url = imageURL(asset);
        this.url = url.href;
        this.downloadURL = url.origin === location.origin || ['data:', 'blob:'].includes(url.protocol) ? this.url : false;
        const extension = /\.svg$/i.test(url.pathname) || /^data:image\/svg\+xml/i.test(url.href) ? 'svg' :
          /\.(png|jpe?g|webp|gif)$/i.exec(url.pathname)?.[1] || 'png';
        this.filename = downloadName(this.title, extension);
        asset.classList.add('not-gallery-item');
      }
      const surface = figure.querySelector('.diagram-viewport');
      this.link = element('a', 'diagram-gallery-link');
      this.link.href = this.url; this.link.target = '_blank'; this.link.rel = 'noopener noreferrer';
      this.link.setAttribute('aria-label', this.title + '，点击查看大图');
      this.link.title = '点击查看大图';
      this.link.appendChild(asset.closest('.mermaid') || asset);
      surface.appendChild(this.link); surface.removeAttribute('tabindex');
      surface.setAttribute('aria-label', this.title + '，完整图表');
      const caption = figure.querySelector('figcaption');
      if (caption) caption.appendChild(element('span', 'diagram-view-hint', '点击查看大图'));
      this.abort = new AbortController();
      // Capture at the link so PJAX and the theme's ordinary-image gallery do not own this click.
      this.link.addEventListener('click', event => {
        if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        if (![window.lightGallery, window.lgZoom, window.lgFullscreen].every(item => typeof item === 'function')) {
          this.announce('查看插件未能加载，可在新标签页查看完整原图。');
          return;
        }
        event.preventDefault(); event.stopPropagation();
        try { this.open(); }
        catch (error) { this.announce('大图未能打开，可右键打开或保存完整原图。'); console.error('Unable to open diagram gallery', error); }
      }, { capture: true, signal: this.abort.signal });
      figure.addEventListener('lgBeforeOpen', () => { if (active && active !== this) active.gallery.closeGallery(); active = this; },
        { signal: this.abort.signal });
      figure.addEventListener('lgAfterClose', () => { if (active === this) active = null; }, { signal: this.abort.signal });
      figure.dataset.viewerReady = '1'; figure.dataset.viewerKind = 'lightgallery';
    }
    announce(message) {
      let status = this.figure.querySelector('.diagram-status');
      if (!status) { status = element('p', 'diagram-status'); status.setAttribute('role', 'status'); this.figure.appendChild(status); }
      status.textContent = message;
    }
    open() {
      if (!this.gallery) this.gallery = window.lightGallery(this.figure, {
        dynamic: true,
        dynamicEl: [{ src: this.url, downloadUrl: this.downloadURL, download: this.filename,
          width: this.size.width, height: this.size.height, lgSize: this.size.width + '-' + this.size.height,
          subHtml: '<span>' + escapeHtml(this.title) + '</span>' }],
        plugins: [window.lgZoom, window.lgFullscreen],
        showZoomInOutIcons: true,
        actualSize: true,
        controls: false,
        download: this.downloadURL !== false,
        counter: false,
        closeOnTap: false,
        hideScrollbar: true,
        zoomFromOrigin: false,
        mobileSettings: { controls: false, showCloseIcon: true, download: this.downloadURL !== false, showGestureButtons: true }
      });
      this.gallery.openGallery(0, this.link);
    }
    destroy() {
      this.abort.abort();
      if (active === this) active = null;
      this.gallery?.destroy();
      if (this.ownedURL) URL.revokeObjectURL(this.url);
      controllers.delete(this); mounted.delete(this.figure);
    }
  }

  function cleanup() {
    for (const controller of controllers) if (!controller.figure.isConnected) controller.destroy();
  }
  function mount(figure) {
    if (!figure || !figure.isConnected || mounted.has(figure)) return;
    const asset = figure.querySelector('.mermaid svg') || figure.querySelector('.diagram-viewport img');
    if (!asset) return;
    if (asset.tagName.toLowerCase() === 'img' && (!asset.complete || !asset.naturalWidth)) {
      if (!waitingImages.has(asset)) {
        waitingImages.add(asset);
        asset.addEventListener('load', () => { if (figure.isConnected) mount(figure); }, { once: true });
        const failed = () => {
          if (!figure.isConnected) return;
          figure.dataset.viewerReady = 'error';
          if (!figure.querySelector('.diagram-status')) {
            const message = element('p', 'diagram-status', '图表图片未能加载，请检查原图路径。');
            message.setAttribute('role', 'status'); figure.appendChild(message);
          }
        };
        asset.addEventListener('error', failed, { once: true });
        if (asset.complete) failed();
      }
      return;
    }
    try {
      figure.closest('.card')?.classList.add('has-diagram');
      const controller = new Controller(figure, asset);
      mounted.set(figure, controller); controllers.add(controller);
      if (asset.tagName.toLowerCase() === 'img') figure.dataset.renderState = 'ok';
    } catch (error) { figure.dataset.viewerReady = 'error'; console.error('Unable to adapt diagram to gallery', error); }
  }
  function scan() {
    cleanup();
    for (const image of document.querySelectorAll('.article .content img[data-diagram]')) {
      image.classList.add('not-gallery-item');
      const gallery = image.parentElement;
      if (gallery.matches('a.gallery-item') && gallery.querySelectorAll('img').length === 1) {
        gallery.before(image);
        for (const caption of gallery.querySelectorAll(':scope > .caption')) if (caption.textContent === image.alt) caption.remove();
        if (!gallery.children.length && !gallery.textContent.trim()) gallery.remove();
      }
      if (image.closest('.article-diagram')) continue;
      const figure = element('figure', 'article-diagram');
      figure.dataset.diagramKind = image.dataset.diagram || 'image';
      const surface = element('div', 'diagram-viewport');
      figure.append(element('figcaption', '', image.alt || '本地图表'), surface);
      const parent = image.parentElement;
      if (parent.tagName === 'P') parent.before(figure); else image.before(figure);
      surface.appendChild(image);
      if (parent.tagName === 'P' && !parent.textContent.trim() && !parent.children.length) parent.remove();
    }
    for (const figure of document.querySelectorAll('.article-diagram')) mount(figure);
  }
  function start() {
    if (started) return; started = true;
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scan, { once: true }); else scan();
    document.addEventListener('pjax:complete', scan);
    document.addEventListener('pjax:send', () => active?.gallery.closeGallery());
    // Let lightGallery close itself via its public API, without closing the background navbar too.
    window.addEventListener('keydown', event => {
      if (event.key === 'Escape' && active?.gallery.lgOpened) {
        event.preventDefault(); event.stopImmediatePropagation(); active.gallery.closeGallery();
      }
    }, { capture: true });
    const observer = new MutationObserver(cleanup);
    observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
  }
  return { start, scan, mount, escapeHtml, downloadName };
});
