/* Local diagram viewing: no diagram data is sent to an external service. */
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
  const MIN_SCALE = 0.02;
  const MAX_SCALE = 8;
  const BACKGROUND = '#07060f';
  const controllers = new Set();
  const mounted = new WeakMap();
  const waitingImages = new WeakSet();
  let activeModal = null;
  let started = false;
  let sequence = 0;

  function clamp(value, min, max) { return Math.max(min, Math.min(max, value)); }
  function fitCamera(size, viewport, mode = 'fit', padding = 20, focus) {
    const widthScale = Math.max(1, viewport.width - padding * 2) / size.width;
    const heightScale = Math.max(1, viewport.height - padding * 2) / size.height;
    let scale = Math.min(1, widthScale, heightScale);
    if (mode === 'read') scale = Math.min(1, Math.max(viewport.width < 600 ? 1 : 0.875, widthScale));
    if (mode === 'actual') scale = 1;
    scale = clamp(scale, MIN_SCALE, MAX_SCALE);
    const width = size.width * scale;
    const height = size.height * scale;
    const camera = { scale, x: width <= viewport.width - padding * 2 ? (viewport.width - width) / 2 : padding,
      y: height <= viewport.height - padding * 2 ? (viewport.height - height) / 2 : padding };
    if (focus && mode !== 'fit') {
      if (width > viewport.width - padding * 2 + 1) camera.x = viewport.width / 2 - focus.x * scale;
      const focusY = camera.y + focus.y * scale;
      if (height > viewport.height - padding * 2 && (focusY < padding || focusY > viewport.height - padding)) {
        camera.y = viewport.height / 2 - focus.y * scale;
      }
    }
    return camera;
  }
  function zoomAtPoint(camera, scale, point) {
    scale = clamp(scale, MIN_SCALE, MAX_SCALE);
    return { scale, x: point.x - (point.x - camera.x) * scale / camera.scale,
      y: point.y - (point.y - camera.y) * scale / camera.scale };
  }
  function containCamera(camera, size, viewport) {
    const width = size.width * camera.scale;
    const height = size.height * camera.scale;
    const visibleX = Math.min(40, width);
    const visibleY = Math.min(40, height);
    return { scale: camera.scale, x: clamp(camera.x, visibleX - width, viewport.width - visibleX),
      y: clamp(camera.y, visibleY - height, viewport.height - visibleY) };
  }
  function pngDimensions(size) {
    const scale = Math.min(2, 8192 / size.width, 8192 / size.height,
      Math.sqrt(16000000 / (size.width * size.height)));
    return { width: Math.max(1, Math.floor(size.width * scale)), height: Math.max(1, Math.floor(size.height * scale)) };
  }
  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function button(action, text, label) {
    const node = element('button', 'diagram-button', text);
    node.type = 'button'; node.dataset.action = action;
    node.title = label; node.setAttribute('aria-label', label);
    return node;
  }
  function originalURL(image) { return new URL(image.currentSrc || image.src, location.href); }
  function isLocalImage(image) {
    const url = originalURL(image);
    return url.origin === location.origin || url.protocol === 'data:';
  }
  function isSVGImage(image) {
    const url = originalURL(image);
    return /\.svg$/i.test(url.pathname) || /^data:image\/svg\+xml/i.test(url.href);
  }
  function titleFor(figure) {
    return figure.querySelector('figcaption')?.textContent.trim() || '技术图表';
  }

  class Viewport {
    constructor(surface, layer, size, onChange, onFullScreen, camera, focus) {
      this.surface = surface; this.layer = layer; this.size = size; this.onChange = onChange; this.focus = focus;
      this.mode = camera ? 'manual' : 'read'; this.camera = camera || fitCamera(size, this.dimensions(), 'read', 20, focus);
      this.pointers = new Map(); this.gesture = null; this.frame = null; this.ignoreClickUntil = 0;
      this.abort = new AbortController();
      surface.classList.add('is-interactive');
      surface.setAttribute('tabindex', '0');
      surface.setAttribute('role', 'region');
      const listen = (name, handler, options = {}) => surface.addEventListener(name, handler,
        { ...options, signal: this.abort.signal });
      listen('pointerdown', event => {
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        event.preventDefault(); surface.focus({ preventScroll: true });
        this.mode = 'manual'; this.pointers.set(event.pointerId, this.point(event));
        try { surface.setPointerCapture(event.pointerId); } catch (_) { /* Synthetic test pointers have no capture. */ }
        this.beginGesture(); surface.classList.add('is-dragging');
      });
      listen('pointermove', event => {
        if (!this.pointers.has(event.pointerId)) return;
        event.preventDefault(); this.pointers.set(event.pointerId, this.point(event));
        const points = Array.from(this.pointers.values()).slice(0, 2);
        if (!this.gesture || points.length !== this.gesture.points.length) this.beginGesture();
        const start = this.gesture;
        if (points.length === 1) {
          const dx = points[0].x - start.points[0].x, dy = points[0].y - start.points[0].y;
          if (Math.hypot(dx, dy) > 3) this.ignoreClickUntil = performance.now() + 350;
          this.set({ ...start.camera, x: start.camera.x + dx, y: start.camera.y + dy });
        } else if (points.length === 2) {
          const midpoint = { x: (points[0].x + points[1].x) / 2, y: (points[0].y + points[1].y) / 2 };
          const distance = Math.max(1, Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y));
          const camera = zoomAtPoint(start.camera, start.camera.scale * distance / start.distance, start.midpoint);
          camera.x += midpoint.x - start.midpoint.x; camera.y += midpoint.y - start.midpoint.y;
          this.ignoreClickUntil = performance.now() + 350; this.set(camera);
        }
      });
      const release = event => {
        this.pointers.delete(event.pointerId);
        try { if (surface.hasPointerCapture(event.pointerId)) surface.releasePointerCapture(event.pointerId); } catch (_) {}
        this.beginGesture();
        if (!this.pointers.size) surface.classList.remove('is-dragging');
      };
      listen('pointerup', release); listen('pointercancel', release); listen('lostpointercapture', release);
      listen('dragstart', event => event.preventDefault());
      listen('click', event => {
        if (performance.now() < this.ignoreClickUntil) { event.preventDefault(); event.stopPropagation(); }
      }, { capture: true });
      listen('wheel', event => {
        if (!surface.closest('.diagram-dialog') && !event.ctrlKey && !event.metaKey) return;
        event.preventDefault(); this.mode = 'manual';
        const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? surface.clientHeight : 1);
        this.zoom(this.camera.scale * Math.exp(-clamp(delta, -400, 400) * 0.002), this.point(event));
      }, { passive: false });
      listen('dblclick', event => {
        event.preventDefault(); this.mode = 'manual';
        this.zoom(this.camera.scale * (event.shiftKey ? 0.8 : 1.25), this.point(event));
      });
      listen('keydown', event => {
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        const move = event.shiftKey ? 120 : 40;
        const arrows = { ArrowLeft: [move, 0], ArrowRight: [-move, 0], ArrowUp: [0, move], ArrowDown: [0, -move] };
        if (arrows[event.key]) {
          event.preventDefault(); this.mode = 'manual';
          this.set({ ...this.camera, x: this.camera.x + arrows[event.key][0], y: this.camera.y + arrows[event.key][1] });
        } else if (['+', '=', '-', '_'].includes(event.key)) {
          event.preventDefault(); this.mode = 'manual'; this.zoom(this.camera.scale * (['+', '='].includes(event.key) ? 1.25 : 0.8));
        } else if (event.key === '0') { event.preventDefault(); this.reset('actual'); }
        else if (event.key === 'Home') { event.preventDefault(); this.reset('fit'); }
        else if (event.key.toLowerCase() === 'r') { event.preventDefault(); this.reset('read'); }
        else if (event.key.toLowerCase() === 'f' && !surface.closest('.diagram-dialog')) { event.preventDefault(); onFullScreen(); }
      });
      this.previousSize = this.dimensions();
      const resize = () => {
        const next = this.dimensions();
        if (!next.width || !next.height) return;
        if (this.mode === 'manual') {
          this.set({ ...this.camera, x: this.camera.x + (next.width - this.previousSize.width) / 2,
            y: this.camera.y + (next.height - this.previousSize.height) / 2 });
        } else this.reset(this.mode);
        this.previousSize = next;
      };
      if (typeof ResizeObserver === 'function') { this.observer = new ResizeObserver(resize); this.observer.observe(surface); }
      else window.addEventListener('resize', resize, { signal: this.abort.signal });
      this.paint();
    }
    dimensions() { return { width: this.surface.clientWidth, height: this.surface.clientHeight }; }
    point(event) {
      const rect = this.surface.getBoundingClientRect();
      return { x: event.clientX - rect.left - this.surface.clientLeft, y: event.clientY - rect.top - this.surface.clientTop };
    }
    beginGesture() {
      const points = Array.from(this.pointers.values()).slice(0, 2);
      this.gesture = { points, camera: { ...this.camera } };
      if (points.length === 2) {
        this.gesture.midpoint = { x: (points[0].x + points[1].x) / 2, y: (points[0].y + points[1].y) / 2 };
        this.gesture.distance = Math.max(1, Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y));
      }
    }
    set(camera) {
      this.camera = containCamera(camera, this.size, this.dimensions());
      if (this.frame === null) this.frame = requestAnimationFrame(() => { this.frame = null; this.paint(); });
    }
    paint() {
      const { x, y, scale } = this.camera;
      this.layer.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
      this.surface.dataset.scale = scale.toFixed(4);
      this.surface.dataset.panX = x.toFixed(2); this.surface.dataset.panY = y.toFixed(2);
      this.onChange(this.camera);
    }
    zoom(scale, point) {
      const size = this.dimensions(); this.mode = 'manual';
      this.set(zoomAtPoint(this.camera, scale, point || { x: size.width / 2, y: size.height / 2 }));
    }
    reset(mode = 'read') { this.mode = mode; this.set(fitCamera(this.size, this.dimensions(), mode, 20, this.focus)); }
    destroy() {
      this.abort.abort(); this.observer?.disconnect();
      if (this.frame !== null) cancelAnimationFrame(this.frame);
      for (const id of this.pointers.keys()) {
        try { if (this.surface.hasPointerCapture(id)) this.surface.releasePointerCapture(id); } catch (_) {}
      }
      this.pointers.clear(); this.surface.classList.remove('is-dragging');
    }
  }

  function svgText(svg, size) {
    const clone = svg.cloneNode(true);
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    clone.setAttribute('width', String(size.width)); clone.setAttribute('height', String(size.height));
    clone.style.width = size.width + 'px'; clone.style.height = size.height + 'px';
    const box = svg.viewBox.baseVal;
    const background = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    background.setAttribute('x', String(box.x)); background.setAttribute('y', String(box.y));
    background.setAttribute('width', String(size.width)); background.setAttribute('height', String(size.height));
    background.setAttribute('fill', BACKGROUND); clone.insertBefore(background, clone.firstChild);
    return new XMLSerializer().serializeToString(clone);
  }
  function saveBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = element('a'); link.href = url; link.download = filename; link.hidden = true;
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
  function loadImage(url) {
    return new Promise((resolve, reject) => {
      const image = new Image(); image.onload = () => resolve(image); image.onerror = () => reject(new Error('无法生成图表图片'));
      image.src = url;
    });
  }

  class Controller {
    constructor(figure, asset) {
      this.figure = figure; this.asset = asset; this.title = titleFor(figure); this.id = ++sequence;
      this.size = asset.tagName.toLowerCase() === 'svg'
        ? { width: asset.viewBox.baseVal.width || asset.getBoundingClientRect().width,
            height: asset.viewBox.baseVal.height || asset.getBoundingClientRect().height }
        : { width: asset.naturalWidth, height: asset.naturalHeight };
      if (!(this.size.width > 0 && this.size.height > 0)) throw new Error('图表尺寸无效');
      asset.style.width = this.size.width + 'px'; asset.style.height = this.size.height + 'px';
      asset.style.maxWidth = 'none';
      // Keep the first node visible at readable size instead of showing an empty left margin on a phone.
      const firstNode = asset.tagName.toLowerCase() === 'svg' && asset.querySelector('.node, .actor, .entityBox');
      if (firstNode) {
        const svgBox = asset.getBoundingClientRect(), nodeBox = firstNode.getBoundingClientRect();
        if (svgBox.width && svgBox.height && nodeBox.width && nodeBox.height) {
          this.readFocus = { x: (nodeBox.left + nodeBox.width / 2 - svgBox.left) * this.size.width / svgBox.width,
            y: (nodeBox.top + nodeBox.height / 2 - svgBox.top) * this.size.height / svgBox.height };
        }
      }
      this.surface = figure.querySelector('.diagram-viewport');
      this.surface.setAttribute('aria-label', this.title + '，可缩放和拖动；按 F 打开大图');
      this.layer = element('div', 'diagram-layer');
      this.layer.style.width = this.size.width + 'px'; this.layer.style.height = this.size.height + 'px';
      this.layer.appendChild(asset.closest('.mermaid') || asset);
      this.surface.appendChild(this.layer);
      this.toolbar = this.makeToolbar();
      figure.insertBefore(this.toolbar, this.surface);
      this.help = element('p', 'diagram-help', '拖动查看 · Ctrl/⌘+滚轮缩放 · 触屏双指缩放 · 按 F 打开大图');
      if (asset.tagName.toLowerCase() !== 'svg' && !isLocalImage(asset)) {
        this.help.textContent += ' · 跨域图片请打开原图，或先保存到本站再导出';
      }
      this.status = element('p', 'diagram-status'); this.status.setAttribute('role', 'status');
      this.surface.after(this.help, this.status);
      this.inlineView = this.makeView(this.surface, this.toolbar);
      figure.dataset.viewerReady = '1'; figure.dataset.viewerKind = asset.tagName.toLowerCase() === 'svg' ? 'svg' : 'image';
    }
    makeView(surface, toolbar, camera) {
      return new Viewport(surface, this.layer, this.size, state => {
        const percent = Math.round(state.scale * 100) + '%';
        const actual = toolbar.querySelector('[data-action="actual"]');
        actual.textContent = percent; actual.setAttribute('aria-label', '当前缩放 ' + percent + '，点击原始大小 100%');
        toolbar.querySelector('[data-action="zoom-out"]').disabled = state.scale <= MIN_SCALE + 0.0001;
        toolbar.querySelector('[data-action="zoom-in"]').disabled = state.scale >= MAX_SCALE - 0.0001;
      }, () => this.openModal(), camera, this.readFocus);
    }
    currentView() { return this.modal?.view || this.inlineView; }
    announce(text) { (this.modal?.status || this.status).textContent = text; }
    makeToolbar() {
      const toolbar = element('div', 'diagram-toolbar');
      toolbar.setAttribute('role', 'toolbar'); toolbar.setAttribute('aria-label', this.title + '查看工具');
      const zoom = element('div', 'diagram-tool-group');
      zoom.append(button('zoom-out', '−', '缩小图表'), button('actual', '100%', '原始大小 100%'), button('zoom-in', '+', '放大图表'));
      const view = element('div', 'diagram-tool-group');
      view.append(button('fit', '适应', '适应整个画布，查看图表全貌'), button('reset', '重置', '恢复可读大小和初始位置'),
        button('fullscreen', '大图阅读', '打开全窗口图表，可缩放和拖动'));
      const exports = element('details', 'diagram-export-menu');
      exports.appendChild(element('summary', 'diagram-button', '导出'));
      const menu = element('div', 'diagram-export-options');
      const svg = button('export-svg', '下载 SVG', '下载完整 SVG 矢量图');
      const isVector = this.asset.tagName.toLowerCase() === 'svg' || isSVGImage(this.asset);
      svg.disabled = !isVector || this.asset.tagName.toLowerCase() !== 'svg' && !isLocalImage(this.asset);
      const png = button('export-png', '下载 PNG', '下载完整 PNG 图片，超大图自动限制像素而不裁切');
      png.disabled = this.asset.tagName.toLowerCase() !== 'svg' && !isLocalImage(this.asset);
      menu.append(svg, png);
      if (this.asset.tagName.toLowerCase() !== 'svg') menu.append(button('original', '打开原图', '在新标签页打开原始图表文件'));
      exports.appendChild(menu); toolbar.append(zoom, view, exports);
      exports.addEventListener('toggle', () => {
        if (!exports.open) return;
        // A wrapped toolbar may put this menu at the left edge of a new row.
        const anchor = exports.getBoundingClientRect(), bounds = toolbar.getBoundingClientRect();
        const width = menu.getBoundingClientRect().width;
        const left = clamp(anchor.left, Math.max(8, bounds.left), Math.min(innerWidth - 8, bounds.right) - width);
        menu.style.right = 'auto'; menu.style.left = (left - anchor.left) + 'px';
      });
      if (this.figure.querySelector('.diagram-source')) toolbar.append(button('source', '源码', '展开原始图表源码'));
      toolbar.addEventListener('click', event => {
        const target = event.target.closest('button[data-action]');
        if (!target || target.disabled) return;
        const action = target.dataset.action;
        if (action === 'zoom-in') this.currentView().zoom(this.currentView().camera.scale * 1.25);
        else if (action === 'zoom-out') this.currentView().zoom(this.currentView().camera.scale * 0.8);
        else if (action === 'actual') this.currentView().reset('actual');
        else if (action === 'fit') this.currentView().reset('fit');
        else if (action === 'reset') this.currentView().reset('read');
        else if (action === 'fullscreen') this.openModal();
        else if (action === 'source') {
          this.closeModal(); const source = this.figure.querySelector('.diagram-source');
          source.open = true; source.scrollIntoView({ block: 'nearest' });
          source.querySelector('summary')?.focus({ preventScroll: true });
        } else if (action === 'original') window.open(originalURL(this.asset).href, '_blank', 'noopener,noreferrer');
        else if (action === 'export-svg' || action === 'export-png') this.export(action, target);
        exports.open = false;
      });
      return toolbar;
    }
    openModal() {
      if (this.modal) return;
      if (activeModal) activeModal.closeModal();
      const dialog = element('dialog', 'diagram-dialog');
      if (typeof dialog.showModal !== 'function') { this.announce('浏览器不支持大图弹窗，可用缩放工具或下载原图。'); return; }
      const heading = element('div', 'diagram-dialog-heading');
      const title = element('h2', '', this.title); title.id = 'diagram-dialog-title-' + this.id;
      dialog.setAttribute('aria-labelledby', title.id);
      // Escape belongs to the active native dialog, not to background navbar handlers.
      // Do not prevent its default action: the browser must still close the dialog.
      dialog.addEventListener('keydown', event => { if (event.key === 'Escape') event.stopPropagation(); });
      const close = button('close', '关闭 ×', '关闭大图，返回文章');
      close.addEventListener('click', () => this.closeModal()); heading.append(title, close);
      const toolbar = this.makeToolbar(); toolbar.querySelector('[data-action="fullscreen"]').hidden = true;
      const surface = element('div', 'diagram-viewport');
      surface.setAttribute('aria-label', this.title + '大图，方向键平移，加减键缩放，Esc 关闭');
      const help = element('p', 'diagram-help', '滚轮缩放 · 拖动平移 · 双指缩放 · 0 原始大小 · Home 全貌 · Esc 关闭');
      const status = element('p', 'diagram-status'); status.setAttribute('role', 'status');
      dialog.append(heading, toolbar, surface, help, status);
      const camera = { ...this.inlineView.camera };
      const mode = this.inlineView.mode;
      const focus = document.activeElement;
      this.inlineView.destroy();
      const placeholder = element('p', 'diagram-modal-placeholder', '图表正在大图窗口中显示');
      this.surface.appendChild(placeholder); surface.appendChild(this.layer);
      document.body.appendChild(dialog); document.body.classList.add('diagram-modal-open');
      this.modal = { dialog, surface, toolbar, status, camera, mode, focus, placeholder, view: null };
      activeModal = this;
      dialog.addEventListener('close', () => { if (this.modal?.dialog === dialog) this.closeModal(); });
      try {
        dialog.showModal();
        this.modal.view = this.makeView(surface, toolbar);
        close.focus({ preventScroll: true });
      } catch (_) {
        this.closeModal(); this.announce('大图窗口未能打开，图表已恢复，可继续缩放或下载原图。');
      }
    }
    closeModal() {
      if (!this.modal) return;
      const modal = this.modal; this.modal = null;
      modal.view?.destroy(); modal.placeholder.remove();
      if (modal.dialog.open) modal.dialog.close(); modal.dialog.remove();
      if (activeModal === this) { activeModal = null; document.body.classList.remove('diagram-modal-open'); }
      if (this.figure.isConnected) {
        this.surface.appendChild(this.layer);
        this.inlineView = this.makeView(this.surface, this.toolbar, modal.camera);
        this.inlineView.mode = modal.mode;
        if (modal.focus?.isConnected) modal.focus.focus({ preventScroll: true });
      } else this.layer.remove();
    }
    async vectorText() {
      if (this.asset.tagName.toLowerCase() === 'svg') return svgText(this.asset, this.size);
      if (!isLocalImage(this.asset) || !isSVGImage(this.asset)) throw new Error('该图不能从当前页面导出 SVG，可打开原图。');
      const response = await fetch(originalURL(this.asset).href, { credentials: 'same-origin', redirect: 'error' });
      if (!response.ok) throw new Error('原图读取失败');
      const text = await response.text();
      const parsed = new DOMParser().parseFromString(text, 'image/svg+xml');
      if (parsed.documentElement.localName !== 'svg' || parsed.querySelector('parsererror')) {
        throw new Error('原图不是可导出的 SVG');
      }
      return text;
    }
    async export(action, target) {
      if (this.exporting) return;
      this.exporting = true; target.disabled = true;
      this.announce('正在生成完整图表，请稍候。');
      try {
        let blob;
        let dimensions = this.size;
        if (action === 'export-svg') blob = new Blob([await this.vectorText()], { type: 'image/svg+xml;charset=utf-8' });
        else {
          let image;
          if (this.asset.tagName.toLowerCase() === 'svg' || isSVGImage(this.asset)) {
            image = await loadImage('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(await this.vectorText()));
          } else image = this.asset;
          dimensions = pngDimensions(this.size);
          const canvas = document.createElement('canvas'); canvas.width = dimensions.width; canvas.height = dimensions.height;
          const context = canvas.getContext('2d'); context.fillStyle = BACKGROUND;
          context.fillRect(0, 0, canvas.width, canvas.height); context.drawImage(image, 0, 0, canvas.width, canvas.height);
          blob = await new Promise((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('PNG 生成失败')), 'image/png'));
        }
        const name = this.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').slice(0, 70) || 'diagram';
        const extension = action === 'export-svg' ? 'svg' : 'png'; saveBlob(blob, name + '.' + extension);
        this.announce('已生成完整 ' + extension.toUpperCase() + (extension === 'png' ? `（${dimensions.width} × ${dimensions.height}）` : '') + '，未裁切图表。');
      } catch (error) {
        this.announce('导出失败：' + error.message + '。可下载 SVG 或打开原图。');
      } finally { this.exporting = false; target.disabled = false; }
    }
    destroy() {
      this.closeModal(); this.inlineView.destroy(); this.toolbar.remove(); this.help.remove(); this.status.remove();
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
        asset.addEventListener('load', () => {
          waitingImages.delete(asset); figure.querySelector('.diagram-image-error')?.remove();
          if (figure.isConnected) mount(figure);
        }, { once: true });
        const failed = () => {
          waitingImages.delete(asset);
          if (!figure.isConnected) return;
          figure.dataset.viewerReady = 'error';
          if (!figure.querySelector('.diagram-image-error')) {
            const message = element('p', 'diagram-status diagram-image-error', '图表图片未能加载，请检查原图路径；原始图片和说明仍保留。');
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
      const controller = new Controller(figure, asset); mounted.set(figure, controller); controllers.add(controller);
    } catch (error) { figure.dataset.viewerReady = 'error'; console.error('Unable to initialize diagram viewer', error); }
  }
  function scan() {
    cleanup();
    // PJAX may replace columns but retain their container, so refresh its route-specific class.
    const container = document.querySelector('body > .section > .container');
    if (container) {
      const datedPost = /\/\d{4}\/\d{2}\/\d{2}\/[^/]+\/(?:index\.html)?$/.test(location.pathname);
      const diagram = container.querySelector('.column-main .article .content .article-diagram, .column-main .article .content img[data-diagram]');
      container.classList.toggle('article-diagram-layout', datedPost && Boolean(diagram));
    }
    for (const image of document.querySelectorAll('.article .content img[data-diagram]')) {
      image.classList.add('not-gallery-item');
      // Icarus may already have wrapped the image before this deferred script runs.
      // Keep diagram controls out of its lightbox link and avoid duplicate alt captions.
      const gallery = image.parentElement;
      if (gallery.matches('a.gallery-item') && gallery.querySelectorAll('img').length === 1) {
        gallery.before(image);
        for (const caption of gallery.querySelectorAll(':scope > .caption')) {
          if (caption.textContent === image.alt) caption.remove();
        }
        if (!gallery.children.length && !gallery.textContent.trim()) gallery.remove();
      }
      if (image.closest('.article-diagram')) continue;
      const figure = element('figure', 'article-diagram'); figure.dataset.diagramKind = image.dataset.diagram || 'image';
      const caption = element('figcaption', '', image.alt || '本地图表');
      const surface = element('div', 'diagram-viewport'); figure.append(caption, surface);
      const parent = image.parentElement;
      if (parent.tagName === 'P') parent.before(figure); else image.before(figure);
      surface.appendChild(image); if (parent.tagName === 'P' && !parent.textContent.trim() && !parent.children.length) parent.remove();
    }
    for (const figure of document.querySelectorAll('.article-diagram')) mount(figure);
  }
  function start() {
    if (started) return; started = true;
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scan, { once: true }); else scan();
    document.addEventListener('pjax:complete', scan);
    document.addEventListener('pjax:send', () => activeModal?.closeModal());
    const observer = new MutationObserver(cleanup);
    observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
  }
  return { start, scan, mount, fitCamera, zoomAtPoint, containCamera, pngDimensions, MIN_SCALE, MAX_SCALE };
});
