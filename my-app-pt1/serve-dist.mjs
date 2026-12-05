// Production static server for the built frontend (dist/), used by the pm2 "frontend" app
// instead of the Vite dev server, which sends every module unbundled, unminified and
// uncompressed (the landing page alone was ~2 MB, the spreadsheet editor ~19 MB).
//
// - Precompresses every file once at startup (brotli + gzip) and serves whichever the
//   browser accepts.
// - Hashed files under /assets/ are cached by browsers for a year; index.html is never
//   cached, so a new build is picked up on the next page load.
// - Any other path (e.g. /like-excel-list) gets index.html so client-side routes work
//   on refresh / deep links.
// - /mdm and everything under it is passed through to the MDM site
//   (~/DeviceManagerPrj/mdm-web, pm2 app "mdm" on 127.0.0.1:5180; override with MDM_UPSTREAM).
// - /vendor likewise to the MDM vendor / partner portal
//   (~/DeviceManagerPrj/vendor-portal, pm2 app "mdm-vendor" on 127.0.0.1:5181; override with VENDOR_UPSTREAM).
// - /sapedihub/admin/* and /sapedihub/api/* go to the SAP EDI Hub (saphub, HTTPS) on the
//   internal server 10.90.34.240:3000, reached through a reverse SSH tunnel that the
//   internal server opens to 127.0.0.1:3460 here (override with SAPEDIHUB_UPSTREAM).
//   saphub's /api has no login of its own, so every /sapedihub request must carry HTTP
//   Basic credentials matching the "user:password" line in SAPEDIHUB_AUTH_FILE
//   (default ~/.sapedihub-auth). If that file is missing, /sapedihub answers 503.
// - /saphubapi/* goes (prefix stripped) to the SAP Hub API Management sample
//   (~/SAPEDIHub/saphubapi, pm2 app "saphubapi" on 127.0.0.1:3470; override with
//   SAPHUBAPI_UPSTREAM), behind the same Basic credentials as /sapedihub.
// Node built-ins only, no extra dependencies.
//
// Usage: node serve-dist.mjs [--host 0.0.0.0] [--port 5173]
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const HOST = argValue('host', '0.0.0.0');
const PORT = Number(argValue('port', '5173'));
const DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dist');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};
const MDM_UPSTREAM = new URL(process.env.MDM_UPSTREAM || 'http://127.0.0.1:5180');
const VENDOR_UPSTREAM = new URL(process.env.VENDOR_UPSTREAM || 'http://127.0.0.1:5181');
const SAPEDIHUB_UPSTREAM = new URL(process.env.SAPEDIHUB_UPSTREAM || 'https://127.0.0.1:3460');
const SAPHUBAPI_UPSTREAM = new URL(process.env.SAPHUBAPI_UPSTREAM || 'http://127.0.0.1:3470');
const SAPEDIHUB_AUTH_FILE = process.env.SAPEDIHUB_AUTH_FILE || path.join(os.homedir(), '.sapedihub-auth');
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.txt', '.map', '.ttf', '.ico']);

// relative URL path → { type, raw, br, gz }
const files = new Map();

function loadDist(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      loadDist(full);
      continue;
    }
    const ext = path.extname(entry.name).toLowerCase();
    const raw = fs.readFileSync(full);
    const file = { type: MIME[ext] || 'application/octet-stream', raw, br: null, gz: null };
    if (COMPRESSIBLE.has(ext) && raw.length > 1024) {
      file.br = zlib.brotliCompressSync(raw, {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: 9,
          [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
        },
      });
      file.gz = zlib.gzipSync(raw, { level: 9 });
    }
    files.set('/' + path.relative(DIST, full).split(path.sep).join('/'), file);
  }
}

if (!fs.existsSync(path.join(DIST, 'index.html'))) {
  console.error(`❌ ${DIST}/index.html not found — run "npx vite build" first.`);
  process.exit(1);
}
const started = Date.now();
loadDist(DIST);
console.log(`📦 Loaded and precompressed ${files.size} files from dist/ in ${Date.now() - started} ms`);

function proxyTo(target, req, res) {
  const upstream = http.request(
    {
      hostname: target.hostname,
      port: target.port,
      method: req.method,
      path: req.url,
      // Caddy sets X-Forwarded-For to the real client address; keep it and append ours.
      headers: { ...req.headers, 'x-forwarded-for': [req.headers['x-forwarded-for'], req.socket.remoteAddress].filter(Boolean).join(', ') },
    },
    (up) => {
      res.writeHead(up.statusCode, up.headers);
      up.pipe(res);
    },
  );
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(target === VENDOR_UPSTREAM ? 'Vendor portal is unavailable' : 'MDM site is unavailable');
  });
  req.pipe(upstream);
}

// Credentials are re-read (cached by mtime) so rotating the password needs no restart.
let sapAuthCache = { mtimeMs: -1, expected: null };
function sapedihubExpectedAuth() {
  try {
    const st = fs.statSync(SAPEDIHUB_AUTH_FILE);
    if (st.mtimeMs !== sapAuthCache.mtimeMs) {
      const line = fs.readFileSync(SAPEDIHUB_AUTH_FILE, 'utf8').split('\n').map((s) => s.trim()).find(Boolean) || '';
      sapAuthCache = { mtimeMs: st.mtimeMs, expected: line.includes(':') ? Buffer.from(line) : null };
    }
  } catch {
    sapAuthCache = { mtimeMs: -1, expected: null };
  }
  return sapAuthCache.expected;
}

// Checks the shared SAP EDI Hub Basic credentials; on failure answers the request and returns false.
function sapedihubAuthorized(req, res) {
  const expected = sapedihubExpectedAuth();
  if (!expected) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end('SAP EDI Hub is not configured on this server');
    return false;
  }
  const [scheme, encoded] = String(req.headers.authorization || '').split(' ');
  const given = scheme === 'Basic' && encoded ? Buffer.from(encoded, 'base64') : Buffer.alloc(0);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', 'WWW-Authenticate': 'Basic realm="SAP EDI Hub Admin", charset="UTF-8"' });
    res.end('Authentication required');
    return false;
  }
  return true;
}

// /saphubapi → SAP Hub API Management sample (~/SAPEDIHub/saphubapi, pm2 "saphubapi"),
// same Basic credentials as /sapedihub, prefix stripped.
function proxySaphubapi(req, res) {
  if (!sapedihubAuthorized(req, res)) return;
  const rest = req.url.slice('/saphubapi'.length);
  if (rest === '' || rest.startsWith('?')) {
    res.writeHead(302, { Location: '/saphubapi/' + rest, 'Cache-Control': 'no-cache' });
    res.end();
    return;
  }
  const upstream = http.request(
    {
      hostname: SAPHUBAPI_UPSTREAM.hostname,
      port: SAPHUBAPI_UPSTREAM.port,
      method: req.method,
      path: rest,
      headers: { ...req.headers, 'x-forwarded-for': [req.headers['x-forwarded-for'], req.socket.remoteAddress].filter(Boolean).join(', '), 'x-forwarded-prefix': '/saphubapi' },
    },
    (up) => {
      res.writeHead(up.statusCode, up.headers);
      up.pipe(res);
    },
  );
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end('SAP Hub API Management is unavailable');
  });
  req.pipe(upstream);
}

function proxySapedihub(req, res) {
  const plain = (code, text, extra = {}) => {
    res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', ...extra });
    res.end(text);
  };
  if (!sapedihubAuthorized(req, res)) return;

  const rest = req.url.slice('/sapedihub'.length) || '/';
  if (rest === '/' || rest.startsWith('/?')) return plain(302, '', { Location: '/sapedihub/admin/' });
  // Only the admin console and the REST API are exposed.
  if (!/^\/(?:admin|api)(?:[/?]|$)/.test(rest)) return plain(404, 'Not found');

  const upstream = https.request(
    {
      hostname: SAPEDIHUB_UPSTREAM.hostname,
      port: SAPEDIHUB_UPSTREAM.port,
      method: req.method,
      path: rest,
      // The tunnel ends on loopback and saphub uses its own (internal) certificate.
      rejectUnauthorized: false,
      headers: {
        ...req.headers,
        host: SAPEDIHUB_UPSTREAM.host,
        'x-forwarded-for': [req.headers['x-forwarded-for'], req.socket.remoteAddress].filter(Boolean).join(', '),
        'x-forwarded-prefix': '/sapedihub',
      },
      timeout: 120000,
    },
    (up) => {
      const headers = { ...up.headers };
      // Keep saphub's absolute redirects inside /sapedihub.
      if (typeof headers.location === 'string' && headers.location.startsWith('/')) headers.location = '/sapedihub' + headers.location;
      res.writeHead(up.statusCode, headers);
      up.pipe(res);
    },
  );
  upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
  upstream.on('error', () => {
    if (!res.headersSent) plain(502, 'SAP EDI Hub is unreachable (is the SSH tunnel from 10.90.34.240 up?)');
    else res.end();
  });
  req.pipe(upstream);
}

const server = http.createServer((req, res) => {
  if (/^\/sapedihub(?:[/?]|$)/.test(req.url)) {
    proxySapedihub(req, res);
    return;
  }
  if (/^\/saphubapi(?:[/?]|$)/.test(req.url)) {
    proxySaphubapi(req, res);
    return;
  }
  if (/^\/mdm(?:[/?]|$)/.test(req.url)) {
    proxyTo(MDM_UPSTREAM, req, res);
    return;
  }
  if (/^\/vendor(?:[/?]|$)/.test(req.url)) {
    proxyTo(VENDOR_UPSTREAM, req, res);
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    res.end();
    return;
  }

  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    res.writeHead(400);
    res.end();
    return;
  }

  let file = files.get(urlPath);
  let isIndex = urlPath === '/index.html';
  if (!file) {
    // Missing hashed asset (e.g. an old tab asking for a file from a previous build):
    // a real 404 rather than index.html, so the browser doesn't try to run HTML as JS.
    if (urlPath.startsWith('/assets/') || path.extname(urlPath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end('Not found');
      return;
    }
    file = files.get('/index.html');
    isIndex = true;
  }

  const accept = String(req.headers['accept-encoding'] || '');
  let body = file.raw;
  let encoding = null;
  if (file.br && /\bbr\b/.test(accept)) {
    body = file.br;
    encoding = 'br';
  } else if (file.gz && /\bgzip\b/.test(accept)) {
    body = file.gz;
    encoding = 'gzip';
  }

  const headers = {
    'Content-Type': file.type,
    'Content-Length': body.length,
    'Cache-Control': urlPath.startsWith('/assets/') && !isIndex
      ? 'public, max-age=31536000, immutable'
      : 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  };
  if (file.br || file.gz) headers['Vary'] = 'Accept-Encoding';
  if (encoding) headers['Content-Encoding'] = encoding;

  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
});

server.listen(PORT, HOST, () => {
  console.log(`🚀 Frontend (production build) at http://${HOST}:${PORT}/`);
});
