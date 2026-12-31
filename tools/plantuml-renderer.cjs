/* Offline, pinned PlantUML rendering. Generated SVGs stay images, never page markup. */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const parse5 = require('parse5');

const VERSION = '1.2026.10';
const SHA256 = 'e9bc9e6b2eb715e8c0c929f3dcb5fc1923be13f37599b09c293c66d354e88686';
const JAR_ROUTE = `.cache/plantuml/runtime-${VERSION}/plantuml-${VERSION}.jar`;
const CACHE_ROUTE = '.cache/plantuml/svg';
const ASSET_ROUTE = 'img/diagrams/plantuml/';
const MAX_SOURCE = 64 * 1024;
const MAX_SVG = 8 * 1024 * 1024;
const TIMEOUT = 30000;
const SKIN = ['defaultFontName=Noto Sans CJK SC', 'defaultFontSize=16', 'shadowing=false'];

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function verifyJar(file) {
  if (!fs.existsSync(file)) throw new Error('PlantUML runtime is missing; run npm run setup:plantuml (Java 21 and Graphviz are also required).');
  if (sha256(fs.readFileSync(file)) !== SHA256) throw new Error('PlantUML runtime SHA-256 does not match the pinned release; refusing to execute it.');
}

function validateSource(source) {
  if (typeof source !== 'string' || !source.trim()) throw new Error('Empty PlantUML diagram');
  if (Buffer.byteLength(source) > MAX_SOURCE) throw new Error('PlantUML source exceeds the 64 KiB limit');
  const starts = [...source.matchAll(/^\s*@start([a-z]+)(?:[^\n]*)$/gmi)];
  const ends = [...source.matchAll(/^\s*@end([a-z]+)\s*$/gmi)];
  if (starts.length !== 1 || ends.length !== 1 || starts[0][1].toLowerCase() !== ends[0][1].toLowerCase() ||
      !/^\s*@start[a-z]+\b/i.test(source) || !/@end[a-z]+\s*$/i.test(source)) {
    throw new Error('PlantUML requires one complete, matching @start… / @end… diagram');
  }
  // SANDBOX is the enforcement boundary. Reject file/network/environment directives early,
  // too, so an unavailable include can never be mistaken for a successful error image.
  if (/^\s*!\s*(?:include\w*|import|theme)\b/im.test(source) ||
      /%\s*(?:getenv|file_exists|load_json|load_yaml|read_file|filename|dirpath)\s*\(/i.test(source)) {
    throw new Error('PlantUML file, URL, environment and external-theme access is disabled');
  }
}

function unsafeStyle(value) {
  return /@import/i.test(value) || [...value.matchAll(/url\(\s*([^)]*)\)/gi)]
    .some(match => !/^#/.test(match[1].trim().replace(/^['"]|['"]$/g, '')));
}

function validateSVG(svg) {
  if (typeof svg !== 'string' || Buffer.byteLength(svg) > MAX_SVG || !/<svg\b/.test(svg) || !/<\/svg>\s*$/.test(svg)) {
    throw new Error('PlantUML did not return a complete SVG');
  }
  if (/<!DOCTYPE|<!ENTITY|<\?(?!xml\s|plantuml\s+[\d.]+\?>)/i.test(svg)) {
    throw new Error('PlantUML returned an invalid or unsafe SVG');
  }
  const fragment = parse5.parseFragment(svg);
  const root = fragment.childNodes.find(node => node.tagName === 'svg');
  if (!root || fragment.childNodes.some(node => node.tagName && node !== root)) throw new Error('Invalid PlantUML SVG root');
  const attr = (node, name) => node.attrs?.find(item => item.name === name)?.value;
  if (attr(root, 'xmlns') !== 'http://www.w3.org/2000/svg') throw new Error('Invalid PlantUML SVG namespace');
  const box = (attr(root, 'viewBox') || '').trim().split(/[\s,]+/).map(Number);
  if (box.length !== 4 || !box.every(Number.isFinite) || !(box[2] > 0 && box[3] > 0) ||
      box[2] > 16384 || box[3] > 16384 || box[2] * box[3] > 64000000) {
    throw new Error('Invalid or oversized PlantUML SVG viewBox');
  }
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (node.tagName && /^(?:script|foreignObject|iframe|object|embed|a|animate|animateMotion|animateTransform|set)$/i.test(node.tagName)) {
      throw new Error('Active content is not allowed in PlantUML SVG');
    }
    for (const item of node.attrs || []) {
      if (/^on/i.test(item.name)) throw new Error('SVG event handlers are not allowed');
      if (item.name === 'href' && !/^#/.test(item.value) && !/^data:image\/(?:png|jpeg|gif);base64,[a-z0-9+/=\s]+$/i.test(item.value)) {
        throw new Error('External SVG references are not allowed');
      }
      if (unsafeStyle(item.value)) throw new Error('External SVG styles are not allowed');
    }
    if (node.tagName === 'style' && (node.childNodes || []).some(child => unsafeStyle(child.value || ''))) {
      throw new Error('External SVG styles are not allowed');
    }
    stack.push(...(node.childNodes || []));
  }
  return { width: box[2], height: box[3] };
}

function createRenderer(baseDir, config = {}) {
  const jar = path.resolve(baseDir, process.env.PLANTUML_JAR || config.jar || JAR_ROUTE);
  const cache = path.resolve(baseDir, CACHE_ROUTE);
  const root = (config.root || '/').replace(/\/?$/, '/');
  let verified = false;
  return function renderPlantUML(source) {
    validateSource(source);
    if (!verified) { verifyJar(jar); verified = true; }
    const normalized = source.replace(/\r\n/g, '\n');
    const key = sha256(JSON.stringify({ source: normalized, jar: SHA256, skin: SKIN, profile: 'SANDBOX', format: 'svg', revision: 1 }));
    const route = ASSET_ROUTE + key + '.svg';
    const file = path.join(cache, key + '.svg');
    let svg;
    if (fs.existsSync(file)) {
      if (fs.statSync(file).size > MAX_SVG) throw new Error('Oversized cached PlantUML SVG');
      svg = fs.readFileSync(file, 'utf8');
    } else {
      const args = ['-Xmx256m', '-Djava.awt.headless=true', '-DPLANTUML_SECURITY_PROFILE=SANDBOX', '-jar', jar,
        '--charset', 'UTF-8', '--svg', '--pipe', '--dark-mode', '--disable-metadata', '--no-error-image',
        '--stop-on-error', '--ignore-startuml-filename', '--graphviz-timeout', '15',
        ...SKIN.flatMap(value => ['--skinparam', value])];
      const result = spawnSync('java', args, { input: normalized, encoding: 'utf8', timeout: TIMEOUT,
        killSignal: 'SIGKILL', maxBuffer: MAX_SVG, detached: process.platform !== 'win32',
        // Do not expose build credentials or JVM injection variables to diagram code.
        env: { PATH: process.env.PATH, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', PLANTUML_SECURITY_PROFILE: 'SANDBOX' } });
      if (result.error && result.pid && process.platform !== 'win32') {
        // Kill the process group as well: terminating Java must not orphan Graphviz.
        try { process.kill(-result.pid, 'SIGKILL'); } catch (_) { /* The group may already have exited. */ }
      }
      if (result.error || result.status !== 0) {
        const detail = (result.error?.message || result.stderr || 'renderer exited with status ' + result.status).trim().slice(0, 500);
        throw new Error('PlantUML render failed: ' + detail);
      }
      svg = result.stdout;
      validateSVG(svg);
      fs.mkdirSync(cache, { recursive: true });
      fs.writeFileSync(file, svg, { flag: 'wx' });
    }
    const size = validateSVG(svg);
    return { src: root + route, route, file, svg, ...size };
  };
}

async function registerAssets(hexo) {
  // Cached Hexo posts can bypass before_post_render on incremental builds. Discover assets
  // in generated HTML instead of relying on an in-memory list from that filter.
  const assets = new Set();
  for (const route of hexo.route.list().filter(name => name.endsWith('.html'))) {
    const chunks = [];
    for await (const chunk of hexo.route.get(route)) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    const html = Buffer.concat(chunks).toString('utf8');
    if (!html.includes(ASSET_ROUTE)) continue;
    const stack = [parse5.parse(html)];
    while (stack.length) {
      const node = stack.pop();
      if (node.tagName === 'img') {
        const source = node.attrs?.find(item => item.name === 'src')?.value || '';
        const match = /\/img\/diagrams\/plantuml\/([a-f0-9]{64})\.svg$/.exec(source);
        if (/^\/(?!\/)/.test(source) && match) assets.add(match[1]);
      }
      stack.push(...(node.childNodes || []));
    }
  }
  for (const key of assets) {
    const file = path.join(hexo.base_dir, CACHE_ROUTE, key + '.svg');
    if (!fs.existsSync(file)) throw new Error('Cached PlantUML SVG is missing; run npm run clean and rebuild after npm run setup:plantuml.');
    if (fs.statSync(file).size > MAX_SVG) throw new Error('Oversized cached PlantUML SVG');
    const svg = fs.readFileSync(file, 'utf8');
    validateSVG(svg);
    hexo.route.set(ASSET_ROUTE + key + '.svg', svg);
  }
  hexo.log.info('diagrams: registered %d complete local PlantUML SVG assets', assets.size);
}

module.exports = { VERSION, SHA256, JAR_ROUTE, CACHE_ROUTE, ASSET_ROUTE, sha256, verifyJar, validateSource, validateSVG, createRenderer, registerAssets };
