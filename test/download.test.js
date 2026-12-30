import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../server.js';
import { DownloadError, downloadPdf, isPublicAddress } from '../lib/download.js';
import { createStore } from '../lib/store.js';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const maxBytes = 1024 * 1024;

async function site(t, handler) {
  const server = http.createServer(handler);
  const port = await listen(server);
  t.after(() => { server.close(); server.closeAllConnections(); });
  return `http://127.0.0.1:${port}`;
}
const local = { maxBytes, allowAddress: () => true, anyPort: true };

test('only public addresses are allowed', () => {
  for (const ip of ['8.8.8.8', '93.184.216.34', '2606:4700::1111']) assert.equal(isPublicAddress(ip), true, ip);
  for (const ip of ['127.0.0.1', '10.0.0.5', '172.17.0.2', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1',
    '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1', 'nonsense']) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
});

test('internal addresses are refused in every notation, by name, and after a redirect', async (t) => {
  let hits = 0;
  const base = await site(t, (req, res) => { hits++; res.end('%PDF-'); });
  const port = new URL(base).port;
  for (const host of ['127.0.0.1', '2130706433', '0x7f.1', '[::1]', '[::ffff:127.0.0.1]', 'localhost']) {
    await assert.rejects(downloadPdf(`http://${host}:${port}/`, { maxBytes, anyPort: true }), /public internet/, host);
  }
  assert.equal(hits, 0);
  const redirect = await site(t, (req, res) => res.writeHead(302, { Location: `http://localhost:${port}/x.pdf` }).end());
  let calls = 0;
  await assert.rejects(downloadPdf(redirect, { maxBytes, anyPort: true, allowAddress: () => calls++ === 0 }), /public internet/);
  assert.equal(hits, 0);
});

test('unsupported addresses are refused', async () => {
  for (const url of ['nope', 'file:///etc/passwd', 'ftp://example.com/a.pdf', 'http://u:p@example.com/a.pdf', 'http://example.com:8080/a.pdf']) {
    await assert.rejects(downloadPdf(url, { maxBytes }), DownloadError, url);
  }
});

test('a PDF is downloaded through a redirect, without keeping the query string', async (t) => {
  const base = await site(t, (req, res) => (req.url.startsWith('/files/')
    ? res.writeHead(302, { Location: '/real' }).end() : res.end('%PDF-1.7 hello')));
  const result = await downloadPdf(`${base}/files/caf%C3%A9.pdf?token=secret`, local);
  assert.deepEqual(result, { pdf: Buffer.from('%PDF-1.7 hello'), name: 'café.pdf', sourceUrl: `${base}/files/caf%C3%A9.pdf` });
});

test('download problems give a clear message', async (t) => {
  const base = await site(t, (req, res) => {
    if (req.url === '/404') return res.writeHead(404).end();
    if (req.url === '/403') return res.writeHead(403).end();
    if (req.url === '/loop') return res.writeHead(302, { Location: '/loop' }).end();
    if (req.url === '/page') return res.write('<html>'.repeat(500)); // never ends: must stop early
    if (req.url === '/big') { res.write('%PDF-'); return res.end(Buffer.alloc(maxBytes)); }
    return undefined; // /slow never answers
  });
  const cases = { '/404': /404/, '/403': /refused/, '/loop': /too many/, '/page': /doesn’t lead to a PDF/, '/big': /larger than 1 MB/ };
  for (const [path, message] of Object.entries(cases)) await assert.rejects(downloadPdf(base + path, local), message);
  await assert.rejects(downloadPdf(`${base}/slow`, { ...local, timeoutMs: 50 }), /too long/);
});

test('checking a URL saves the scan with its source; login and input are checked', async (t) => {
  const fixture = readFileSync(new URL('./fixtures/fail.json', import.meta.url));
  const verapdfUrl = await site(t, (req, res) => req.resume().on('end', () => res.end(fixture)));
  const files = await site(t, (req, res) => res.end('%PDF-1.7'));
  const dir = mkdtempSync(join(tmpdir(), 'pdf-a11y-'));
  const store = createStore(dir);
  const app = createServer({ store, verapdfUrl, authUser: 'u', authPassword: 'p', download: (url, options) => downloadPdf(url, { ...options, ...local }) });
  const base = `http://127.0.0.1:${await listen(app)}`;
  t.after(() => { app.close(); app.closeAllConnections(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const login = await fetch(`${base}/api/login`, { method: 'POST', body: JSON.stringify({ user: 'u', password: 'p' }) });
  const post = (body, headers = { Cookie: login.headers.get('set-cookie').split(';')[0] }) => fetch(`${base}/api/validate-url?profile=ua1`, { method: 'POST', headers, body });

  assert.equal((await post(JSON.stringify({ url: files }), {})).status, 401);
  assert.equal((await post('not json')).status, 400);
  assert.equal((await post('null')).status, 400);
  assert.equal((await post(JSON.stringify({ url: 'ftp://x/y' }))).status, 422);
  assert.equal(store.list().total, 0);
  const report = await (await post(JSON.stringify({ url: `${files}/report.pdf` }))).json();
  assert.equal(report.name, 'report.pdf');
  assert.equal(store.get(report.id).sourceUrl, `${files}/report.pdf`);
});
