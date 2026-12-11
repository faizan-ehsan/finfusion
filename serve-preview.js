/**
 * Serves the mobile *preview* build on :8091.
 *
 * Separate port and separate directory from `serve-mobile.js` (:8090) on
 * purpose. The preview renders the real screens against captured API fixtures
 * and never talks to a service; the two builds sitting on one port would make it
 * possible to review the wrong one and not notice, which is precisely the class
 * of mistake this whole harness exists to prevent.
 *
 *   node serve-preview.js   ->  http://localhost:8091
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, 'apps', 'mobile', 'build', 'preview');
const PORT = 8091;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff2': 'font/woff2',
};

http
  .createServer((req, res) => {
    const url = decodeURIComponent(req.url.split('?')[0]);
    // `..` is stripped rather than rejected: this only ever serves a build
    // directory, but a path-traversal hole in a dev server is still a hole.
    const safe = path.normalize(url).replace(/^(\.\.[/\\])+/, '');
    let file = path.join(ROOT, safe);

    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      file = path.join(ROOT, 'index.html');
    }
    if (!file.startsWith(ROOT)) {
      res.writeHead(403).end('Forbidden');
      return;
    }

    fs.readFile(file, (err, buf) => {
      if (err) {
        res.writeHead(404).end('Not found');
        return;
      }
      res.writeHead(200, {
        'content-type': TYPES[path.extname(file)] || 'application/octet-stream',
        // Flutter's bootstrap caches aggressively; a stale main.dart.js after a
        // rebuild is the single most common way to review code that is no
        // longer what is on disk.
        'cache-control': 'no-store',
      });
      res.end(buf);
    });
  })
  .listen(PORT, () => console.log(`mobile preview (fixtures) on http://localhost:${PORT}`));
