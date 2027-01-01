import { createReadStream, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

// Darkline, the PDF editor: its ready-made files, compressed in darkline/web (see darkline/update.mjs).
const FOLDER = fileURLToPath(new URL('../darkline/web', import.meta.url));
const BRIDGE = new URL('../darkline/bridge.js', import.meta.url);

const TYPES = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', json: 'application/json', txt: 'text/plain; charset=utf-8',
  wasm: 'application/wasm', svg: 'image/svg+xml', png: 'image/png', ttf: 'font/ttf',
};
const HEADERS = {
  // WebAssembly needs 'wasm-unsafe-eval'. Nothing may be sent to another site.
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

// Only files found here are ever served, so a strange address can't reach anything else.
const files = new Map();
let version = '';
try {
  version = readFileSync(join(FOLDER, 'VERSION'), 'utf8').trim();
  for (const entry of readdirSync(FOLDER, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.gz')) continue;
    const file = join(entry.parentPath, entry.name);
    files.set(relative(FOLDER, file).split(sep).join('/').slice(0, -3), { file, size: statSync(file).size });
  }
} catch { /* without the files there is no editor */ }

export const hasDarkline = files.size > 0;

// False when there is no such file. The browser keeps the files, but asks each time whether they changed.
export async function sendDarkline(path, req, res) {
  if (path === 'pwa.js' && hasDarkline) {
    res.writeHead(200, { ...HEADERS, 'Content-Type': TYPES.js, 'Cache-Control': 'no-store' });
    res.end(readFileSync(BRIDGE));
    return true;
  }
  const found = files.get(path || 'index.html');
  if (!found) return false;
  const headers = { ...HEADERS, 'Cache-Control': 'private, no-cache', ETag: `"${version}"` };
  if (req.headers['if-none-match'] === headers.ETag) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  res.writeHead(200, {
    ...headers, 'Content-Type': TYPES[(path || 'index.html').split('.').at(-1)] ?? 'application/octet-stream', 'Content-Encoding': 'gzip', 'Content-Length': found.size,
  });
  await pipeline(createReadStream(found.file), res).catch(() => res.destroy()); // usually a closed page
  return true;
}
