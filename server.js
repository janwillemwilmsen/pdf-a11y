import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAuth } from './lib/auth.js';
import { DownloadError, downloadPdf } from './lib/download.js';
import { createLimiter } from './lib/limiter.js';
import { normaliseReport, PROFILES, ReportError } from './lib/report.js';
import { createStore } from './lib/store.js';

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/history': ['history.html', 'text/html; charset=utf-8'],
  '/scan': ['scan.html', 'text/html; charset=utf-8'],
  '/admin': ['admin.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/history.js': ['history.js', 'text/javascript; charset=utf-8'],
  '/scan.js': ['scan.js', 'text/javascript; charset=utf-8'],
  '/shared.js': ['shared.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

// The name travels URL-encoded in a header, which keeps it out of proxy logs.
function headerName(req) {
  try { return decodeURIComponent(req.headers['x-file-name'] ?? ''); } catch { return ''; }
}

function cleanName(name) {
  return name.replace(/\p{Cc}/gu, '').trim().slice(0, 255) || 'Unnamed.pdf';
}

class HttpError extends Error {
  constructor(status, message, realm) {
    super(message);
    this.status = status;
    this.realm = realm;
  }
}

async function readBody(req, maxBytes) {
  const tooLarge = () => new HttpError(413, `This file is larger than ${Math.floor(maxBytes / 1024 / 1024)} MB.`);
  if (Number(req.headers['content-length']) > maxBytes) throw tooLarge();
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function createServer({ verapdfUrl, store, maxFileMb = 100, concurrency = 2, timeoutMs = 280_000, authUser, authPassword, adminUser, adminPassword, download = downloadPdf }) {
  const isUser = createAuth(authUser, authPassword);
  const isAdmin = createAuth(adminUser, adminPassword, 'ADMIN');
  const limit = createLimiter(concurrency);
  const maxBytes = maxFileMb * 1024 * 1024;

  // Each source returns { pdf, name } and, for downloads, sourceUrl.
  async function fromUpload(req) {
    const pdf = await readBody(req, maxBytes);
    if (!pdf.subarray(0, 1024).includes('%PDF-')) throw new HttpError(415, 'This file isn’t a PDF.');
    return { pdf, name: headerName(req) };
  }

  async function fromUrl(req, signal) {
    let address;
    try { address = JSON.parse(await readBody(req, 1024 * 1024)).url; } catch { /* reported below */ }
    if (typeof address !== 'string') throw new HttpError(400, 'Enter a web address.');
    return download(address, { maxBytes, signal });
  }

  async function validate(req, res, url, source) {
    const profile = url.searchParams.get('profile') ?? 'ua1';
    if (!Object.hasOwn(PROFILES, profile)) throw new HttpError(400, 'Unknown standard.');

    const closed = new AbortController();
    res.on('close', () => closed.abort());

    // The file is read inside the slot, so waiting files don't pile up in memory.
    return limit(async () => {
      const { pdf, sourceUrl, ...file } = await source(req, closed.signal);
      const name = cleanName(file.name);

      const form = new FormData();
      form.append('file', new Blob([pdf], { type: 'application/pdf' }), 'upload.pdf');
      const started = Date.now();
      let raw;
      try {
        const response = await fetch(`${verapdfUrl}/api/validate/${profile}`, {
          method: 'POST',
          headers: { Accept: 'application/json' },
          body: form,
          signal: AbortSignal.any([closed.signal, AbortSignal.timeout(timeoutMs)]),
        });
        if (!response.ok) throw new Error(`veraPDF answered HTTP ${response.status}`);
        raw = await response.json();
      } catch (error) {
        if (closed.signal.aborted) throw error;
        console.error('veraPDF request failed:', error.cause ?? error);
        throw error.name === 'TimeoutError'
          ? new HttpError(504, 'The check took too long and was stopped.')
          : new HttpError(502, 'The checker isn’t available. It may still be starting; try again in a moment.');
      }
      const report = { ...normaliseReport(raw, profile), durationMs: Date.now() - started, ...(sourceUrl && { sourceUrl }) };
      try {
        return { ...report, ...store.add(name, pdf.length, report) };
      } catch (error) {
        // A full disk shouldn't cost someone their result.
        console.error('Saving the scan failed:', error);
        return { ...report, id: null, name, size: pdf.length, scannedAt: new Date().toISOString() };
      }
    });
  }

  async function health() {
    try {
      const response = await fetch(`${verapdfUrl}/api/profiles/ids`, { signal: AbortSignal.timeout(3000) });
      await response.body?.cancel();
      if (response.ok) return { ok: true };
    } catch { /* reported below */ }
    throw new HttpError(503, 'veraPDF isn’t reachable.');
  }

  function authorise(req, pathname) {
    const { authorization } = req.headers;
    const needsAdmin = /^\/admin(\/|$)/.test(pathname);
    if (needsAdmin && !isAdmin) throw new HttpError(403, 'The admin page is off. Set ADMIN_USER and ADMIN_PASSWORD to use it.');
    // The admin login also works everywhere else, so an admin signs in only once.
    if (isAdmin?.(authorization)) return;
    if (needsAdmin) throw new HttpError(401, 'Sign in as admin.', 'PDF accessibility checker admin');
    if (isUser && !isUser(authorization)) throw new HttpError(401, 'Sign in to use this tool.', 'PDF accessibility checker');
  }

  // Browsers attach a saved login to requests from other sites too, so refuse changes from there.
  function refuseCrossSite(req) {
    const site = req.headers['sec-fetch-site'];
    if (req.method !== 'GET' && site && site !== 'same-origin') throw new HttpError(403, 'Requests from other sites aren’t allowed.');
  }

  function listScans(url) {
    const before = Number(url.searchParams.get('before') ?? Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(before)) throw new HttpError(400, 'Invalid page.');
    return store.list({ before });
  }

  function found(value) {
    if (!value) throw new HttpError(404, 'This scan doesn’t exist. It may have been deleted.');
    return value;
  }

  return http.createServer(async (req, res) => {
    const send = (status, body, type = 'application/json; charset=utf-8', extra = {}) => {
      if (res.destroyed || res.headersSent) return;
      res.writeHead(status, { ...HEADERS, 'Content-Type': type, ...extra });
      res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    };
    try {
      const url = new URL(req.url, 'http://localhost');
      const route = `${req.method} ${url.pathname}`;
      // The health check stays open for Docker and Coolify; it reveals nothing about files.
      if (route === 'GET /api/health') return send(200, await health());
      authorise(req, url.pathname);
      refuseCrossSite(req);
      if (route === 'POST /api/validate') return send(200, await validate(req, res, url, fromUpload));
      if (route === 'POST /api/validate-url') return send(200, await validate(req, res, url, fromUrl));
      if (route === 'GET /api/scans') return send(200, listScans(url));
      if (route === 'DELETE /admin/api/scans') return send(200, { deleted: store.removeAll() });
      const [, area, id] = /^(\/admin)?\/api\/scans\/([0-9a-f-]{36})$/.exec(url.pathname) ?? [];
      if (id && !area && req.method === 'GET') return send(200, found(store.get(id)));
      if (id && area && req.method === 'DELETE') return send(200, { deleted: found(store.remove(id)) });
      if (route === 'GET /api/config') return send(200, { maxFileMb, concurrency, profiles: PROFILES });
      if (req.method === 'GET' && Object.hasOwn(STATIC, url.pathname)) {
        const [file, type] = STATIC[url.pathname];
        return send(200, await readFile(new URL(`./public/${file}`, import.meta.url)), type);
      }
      throw new HttpError(404, 'Not found.');
    } catch (error) {
      const status = error instanceof HttpError ? error.status : error instanceof ReportError || error instanceof DownloadError ? 422 : 500;
      if (status === 500 && !res.destroyed) console.error(error);
      const message = status === 500 ? 'Something went wrong while checking this file.' : error.message;
      // Close when the upload wasn't fully read, so the rest isn't parsed as a new request.
      send(status, { error: message }, undefined, {
        ...(req.complete ? {} : { Connection: 'close' }),
        ...(error.realm ? { 'WWW-Authenticate': `Basic realm="${error.realm}", charset="UTF-8"` } : {}),
      });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 3000);
  const dataDir = process.env.DATA_DIR ?? fileURLToPath(new URL('./data', import.meta.url));
  const store = createStore(join(dataDir, 'scans.db'));
  const server = createServer({
    store,
    verapdfUrl: process.env.VERAPDF_URL ?? 'http://localhost:8080',
    maxFileMb: Number(process.env.MAX_FILE_MB ?? 100),
    concurrency: Number(process.env.CONCURRENCY ?? 2),
    authUser: process.env.AUTH_USER,
    authPassword: process.env.AUTH_PASSWORD,
    adminUser: process.env.ADMIN_USER,
    adminPassword: process.env.ADMIN_PASSWORD,
  });
  server.listen(port, process.env.HOST ?? '127.0.0.1', () => console.log(`PDF accessibility checker on http://localhost:${port}`));
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      server.close(() => { store.close(); process.exit(0); });
      server.closeAllConnections();
    });
  }
}
