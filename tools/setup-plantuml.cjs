/* Download only the pinned official release, or install an already downloaded, verified JAR. */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const https = require('node:https');
const { VERSION, JAR_ROUTE, verifyJar } = require('./plantuml-renderer.cjs');
const base = path.resolve(__dirname, '..');
const target = path.join(base, JAR_ROUTE);
const url = `https://github.com/plantuml/plantuml/releases/download/v${VERSION}/plantuml-${VERSION}.jar`;

function download(url, file, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5 || new URL(url).protocol !== 'https:') return reject(new Error('Unsafe PlantUML download redirect'));
    const request = https.get(url, { headers: { 'User-Agent': 'local-renderer-setup', Accept: 'application/octet-stream' } }, response => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        response.resume();
        if (!response.headers.location) return reject(new Error('PlantUML download redirect has no location'));
        return download(new URL(response.headers.location, url).href, file, redirects + 1).then(resolve, reject);
      }
      if (response.statusCode !== 200) { response.resume(); return reject(new Error('PlantUML download returned HTTP ' + response.statusCode)); }
      const output = fs.createWriteStream(file, { flags: 'wx' });
      let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 35 * 1024 * 1024) response.destroy(new Error('PlantUML download exceeds the size limit'));
      });
      response.on('error', error => { output.destroy(); reject(error); });
      output.on('error', error => { response.destroy(); reject(error); });
      output.on('finish', resolve);
      response.pipe(output);
    });
    request.setTimeout(60000, () => request.destroy(new Error('PlantUML download timed out')));
    request.on('error', reject);
  });
}

async function main() {
  if (fs.existsSync(target)) {
    verifyJar(target);
    console.log('PlantUML ' + VERSION + ' is already installed and SHA-256 verified.');
    return;
  }
  const args = process.argv.slice(2);
  if (args.length && (args[0] !== '--from' || args.length !== 2)) throw new Error('Usage: npm run setup:plantuml [-- --from /path/to/plantuml.jar]');
  let temporary;
  try {
    let source;
    if (args[0] === '--from') source = path.resolve(args[1]);
    else {
      // Downloaded files are isolated; no scripts are executed from this directory.
      temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'blog-plantuml-download-'));
      source = path.join(temporary, 'plantuml.jar');
      await download(url, source);
    }
    verifyJar(source);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
    console.log('Installed PlantUML ' + VERSION + ' from the verified official release.');
    console.log('Java 21, Graphviz and Noto Sans CJK fonts are required for rendering.');
  } finally {
    if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
  }
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { download };
