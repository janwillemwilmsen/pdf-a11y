import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createServer } from '../server.js';
import { createLimiter } from '../lib/limiter.js';
import { normaliseReport, pageOf, ReportError } from '../lib/report.js';
import { createStore } from '../lib/store.js';

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url)));
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));

// Starts the app against a stand-in for veraPDF.
async function setup(t, reply, options = {}) {
  const upstream = http.createServer((req, res) => {
    req.resume().on('end', () => reply(req, res));
  });
  const app = createServer({ store: createStore(':memory:'), verapdfUrl: await listen(upstream), ...options });
  const base = await listen(app);
  t.after(() => { for (const s of [app, upstream]) { s.close(); s.closeAllConnections(); } });
  return (body, query = '?profile=ua1') => fetch(`${base}/api/validate${query}`, { method: 'POST', body });
}
const json = (data) => (req, res) => res.end(JSON.stringify(data));

test('page numbers are 1-based and absent for document-level contexts', () => {
  assert.equal(pageOf('root/document[0]/pages[149](451 0 obj PDPage)/annots[0]'), 150);
  assert.equal(pageOf('root/document[0]'), null);
});

test('a real failing report is normalised', () => {
  const report = normaliseReport(fixture('fail'), 'ua1');
  assert.equal(report.passed, false);
  assert.equal(report.issues.length, 1);
  assert.equal(report.issues[0].id, '7.1-6');
  assert.equal(report.issues[0].count, 2);
  assert.equal(report.issues[0].locations.length, 2);
  assert.equal(report.issues[0].truncated, false);
});

test('an unreadable or encrypted file is an error, never a pass', () => {
  assert.throws(() => normaliseReport(fixture('unreadable'), 'ua1'), ReportError);
  const encrypted = { report: { jobs: [{ taskException: { exceptionMessage: 'The PDF is encrypted' } }] } };
  assert.throws(() => normaliseReport(encrypted, 'ua1'), /password-protected/);
  assert.throws(() => normaliseReport({}, 'ua1'), ReportError);
});

test('the limiter never exceeds its maximum and survives failures', async () => {
  const run = createLimiter(2);
  let active = 0, peak = 0;
  const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => run(async () => {
    peak = Math.max(peak, ++active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    if (i % 3 === 0) throw new Error('x');
  })));
  assert.equal(peak, 2);
  assert.equal(results.length, 8);
});

test('valid upload returns a report', async (t) => {
  const post = await setup(t, json(fixture('fail')));
  const res = await post('%PDF-1.7 test');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).failedChecks, 2);
});

test('bad input is rejected with a clear status', async (t) => {
  const post = await setup(t, json(fixture('fail')), { maxFileMb: 1 });
  assert.equal((await post('hello')).status, 415);
  assert.equal((await post('')).status, 415);
  assert.equal((await post('%PDF-', '?profile=../x')).status, 400);
  assert.equal((await post('%PDF-', '?profile=constructor')).status, 400);
  assert.equal((await post('%PDF-' + 'x'.repeat(1024 * 1024))).status, 413);
});

test('veraPDF problems surface as errors', async (t) => {
  const unreadable = await setup(t, json(fixture('unreadable')));
  assert.equal((await unreadable('%PDF-')).status, 422);
  const broken = await setup(t, (req, res) => { res.statusCode = 500; res.end('no'); });
  assert.equal((await broken('%PDF-')).status, 502);
  const slow = await setup(t, () => {}, { timeoutMs: 50 });
  assert.equal((await slow('%PDF-')).status, 504);
});

test('login protects everything except the health check', async (t) => {
  const upstream = http.createServer((req, res) => req.resume().on('end', () => res.end(JSON.stringify(fixture('fail')))));
  const app = createServer({ store: createStore(':memory:'), verapdfUrl: await listen(upstream), authUser: 'jan', authPassword: 'pä:ss' });
  const base = await listen(app);
  t.after(() => { for (const s of [app, upstream]) { s.close(); s.closeAllConnections(); } });
  const as = (login) => ({ headers: { Authorization: `Basic ${Buffer.from(login).toString('base64')}` } });

  for (const path of ['/', '/app.js', '/api/config']) assert.equal((await fetch(base + path)).status, 401);
  const denied = await fetch(`${base}/api/validate`, { method: 'POST', body: '%PDF-' });
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get('www-authenticate'), /^Basic /);
  for (const login of ['jan:wrong', 'x:pä:ss', '', 'jan:']) assert.equal((await fetch(base, as(login))).status, 401);
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
  assert.equal((await fetch(base, as('jan:pä:ss'))).status, 200);
  assert.equal((await fetch(`${base}/api/validate`, { method: 'POST', body: '%PDF-', ...as('jan:pä:ss') })).status, 200);
});

test('a half-configured login refuses to start', () => {
  assert.throws(() => createServer({ store: createStore(':memory:'), verapdfUrl: 'http://x', authUser: 'jan' }), /both/);
  assert.throws(() => createServer({ store: createStore(':memory:'), verapdfUrl: 'http://x', authPassword: 'p' }), /both/);
});

test('scans are saved with their date, listed, opened and deleted by the admin only', async (t) => {
  const upstream = http.createServer((req, res) => req.resume().on('end', () => res.end(JSON.stringify(fixture('fail')))));
  const store = createStore(':memory:');
  const app = createServer({ store, verapdfUrl: await listen(upstream), authUser: 'u', authPassword: 'p', adminUser: 'a', adminPassword: 'q' });
  const base = await listen(app);
  t.after(() => { for (const s of [app, upstream]) { s.close(); s.closeAllConnections(); } });
  const call = (path, login, method = 'GET', headers = {}, body) =>
    fetch(base + path, { method, body, headers: { ...headers, ...(login && { Authorization: `Basic ${btoa(login)}` }) } });
  const upload = (name) => call('/api/validate', 'u:p', 'POST', { 'X-File-Name': name }, '%PDF-').then((r) => r.json());

  const first = await upload(encodeURIComponent('Jaarverslag é\n.pdf'));
  const second = await upload('%E0%A4%A');
  assert.equal(first.name, 'Jaarverslag é.pdf');
  assert.equal(second.name, 'Unnamed.pdf');

  const list = await (await call('/api/scans', 'u:p')).json();
  assert.equal(list.total, 2);
  assert.deepEqual(list.scans.map((s) => s.id), [second.id, first.id]);
  assert.ok(Math.abs(Date.now() - Date.parse(list.scans[0].scannedAt)) < 10_000);
  const older = await (await call(`/api/scans?before=${list.scans[0].seq}`, 'u:p')).json();
  assert.deepEqual(older.scans.map((s) => s.id), [first.id]);
  assert.deepEqual(await (await call(`/api/scans/${first.id}`, 'u:p')).json(), first);

  const target = `/admin/api/scans/${first.id}`;
  assert.equal((await call('/api/scans')).status, 401);
  for (const path of ['/admin', '/admin/', '/admin/api/scans']) assert.equal((await call(path, 'u:p')).status, 401);
  assert.equal((await call(target, 'u:p', 'DELETE')).status, 401);
  assert.equal((await call(target, 'a:q', 'DELETE', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal(store.list().total, 2);

  assert.equal((await call('/admin', 'a:q')).status, 200);
  assert.equal((await call('/history', 'a:q')).status, 200);
  assert.equal((await call(target, 'a:q', 'DELETE')).status, 200);
  assert.equal((await call(target, 'a:q', 'DELETE')).status, 404);
  assert.equal((await call(`/api/scans/${first.id}`, 'u:p')).status, 404);
  assert.equal((await call('/admin/api/scans', 'a:q', 'DELETE')).status, 200);
  assert.equal(store.list().total, 0);
});

test('the admin page is off without an admin password, and failed checks are not saved', async (t) => {
  const upstream = http.createServer((req, res) => req.resume().on('end', () => res.end(JSON.stringify(fixture('unreadable')))));
  const store = createStore(':memory:');
  const app = createServer({ store, verapdfUrl: await listen(upstream) });
  const base = await listen(app);
  t.after(() => { for (const s of [app, upstream]) { s.close(); s.closeAllConnections(); } });
  assert.equal((await fetch(`${base}/admin`)).status, 403);
  assert.equal((await fetch(`${base}/admin/api/scans`, { method: 'DELETE' })).status, 403);
  assert.equal((await fetch(`${base}/api/validate`, { method: 'POST', body: '%PDF-' })).status, 422);
  assert.equal(store.list().total, 0);
});

test('a result still arrives when it cannot be saved', async (t) => {
  const upstream = http.createServer((req, res) => req.resume().on('end', () => res.end(JSON.stringify(fixture('fail')))));
  const app = createServer({ store: { add() { throw new Error('disk full'); } }, verapdfUrl: await listen(upstream) });
  const base = await listen(app);
  t.after(() => { for (const s of [app, upstream]) { s.close(); s.closeAllConnections(); } });
  const res = await fetch(`${base}/api/validate`, { method: 'POST', body: '%PDF-' });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).id, null);
});
