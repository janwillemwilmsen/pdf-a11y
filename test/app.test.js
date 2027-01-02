import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { createServer } from '../server.js';
import { GUIDE } from '../lib/guidance.js';
import { createLimiter } from '../lib/limiter.js';
import { normaliseReport, pageOf, ReportError } from '../lib/report.js';
import { createStore } from '../lib/store.js';
import { CRITERIA } from '../lib/wcag.js';

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url)));
// A store in its own temporary folder, removed when the tests are done.
const folders = [];
function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'pdf-a11y-'));
  const store = createStore(dir);
  folders.push({ dir, store });
  return store;
}
after(() => { for (const { dir, store } of folders) { try { store.close(); } catch { /* a test closed it */ } rmSync(dir, { recursive: true, force: true }); } });
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));

// Starts the app against a stand-in for veraPDF.
async function setup(t, reply, options = {}) {
  const upstream = http.createServer((req, res) => {
    req.resume().on('end', () => reply(req, res));
  });
  const app = createServer({ store: tempStore(), verapdfUrl: await listen(upstream), ...options });
  const base = await listen(app);
  t.after(() => { for (const s of [app, upstream]) { s.close(); s.closeAllConnections(); } });
  return (body, query = '?profile=ua1') => fetch(`${base}/api/validate${query}`, { method: 'POST', body });
}
// Signs in like the home page does and returns the headers for the next requests. `login` is user:password.
async function signIn(base, login) {
  const [user, ...password] = login.split(':');
  const res = await fetch(`${base}/api/login`, { method: 'POST', body: JSON.stringify({ user, password: password.join(':') }) });
  return { Cookie: (res.headers.get('set-cookie') ?? '').split(';')[0] };
}
const json = (data) => (req, res) => res.end(JSON.stringify(data));

test('page numbers are 1-based and absent for document-level contexts', () => {
  assert.equal(pageOf('root/document[0]/pages[149](451 0 obj PDPage)/annots[0]'), 150);
  assert.equal(pageOf('root/document[0]'), null);
});

test('every PDF/UA-1 rule is explained on the help page', () => {
  // The rule numbers of veraPDF 1.30.4; compare again when updating it.
  const rules = readFileSync(new URL('./fixtures/ua1-rules.txt', import.meta.url), 'utf8').trim().split(/\s+/);
  assert.deepEqual(GUIDE.flatMap((c) => c.rules.map((r) => r.rule)).sort(), rules.sort());
  for (const { about, rules: list } of GUIDE) assert.ok(about && list.length && list.every((r) => r.title && r.fix));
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

test('login protects everything except the home page, help and the health check', async (t) => {
  const upstream = http.createServer((req, res) => req.resume().on('end', () => res.end(JSON.stringify(fixture('fail')))));
  const store = tempStore();
  const logins = { authUser: 'jan', authPassword: 'pä:ss', adminUser: 'baas', adminPassword: 'q' };
  const app = createServer({ store, verapdfUrl: await listen(upstream), ...logins });
  const base = await listen(app);
  t.after(() => { for (const s of [app, upstream]) { s.close(); s.closeAllConnections(); } });
  const get = (path, headers = {}) => fetch(base + path, { headers, redirect: 'manual' });
  const login = (body, headers) => fetch(`${base}/api/login`, { method: 'POST', headers, body: JSON.stringify(body) });
  const role = async (headers) => (await (await get('/api/session', headers)).json()).role;

  for (const path of ['/', '/help', '/home.js', '/style.css', '/api/guide', '/api/health']) assert.equal((await get(path)).status, 200, path);
  for (const path of ['/app.js', '/edit.js', '/api/config', '/api/scans', '/admin/api/scans']) assert.equal((await get(path)).status, 401, path);
  for (const [path, next] of [['/check', '%2Fcheck'], ['/history', '%2Fhistory'], ['/scan?id=1', '%2Fscan%3Fid%3D1'], ['/admin', '%2Fadmin']]) {
    const res = await get(path);
    assert.deepEqual([res.status, res.headers.get('location')], [302, `/?next=${next}#login`]);
  }
  const denied = await fetch(`${base}/api/validate`, { method: 'POST', body: '%PDF-' });
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get('www-authenticate'), null); // that would bring back the browser's own popup
  for (const [user, password] of [['jan', 'wrong'], ['x', 'pä:ss'], ['', ''], ['jan', 'q']]) assert.equal((await login({ user, password })).status, 401);
  for (const bad of [null, {}, { user: 'jan' }, { user: 'jan', password: ['pä:ss'] }]) assert.equal((await login(bad)).status, 400);
  assert.equal((await login({ user: 'jan', password: 'pä:ss' }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);

  const res = await login({ user: 'jan', password: 'pä:ss' });
  assert.deepEqual(await res.json(), { role: 'user' });
  assert.match(res.headers.get('set-cookie'), /^session=[\w-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+$/);
  assert.match((await login({ user: 'jan', password: 'pä:ss' }, { 'X-Forwarded-Proto': 'https' })).headers.get('set-cookie'), /; Secure$/);
  const jan = { Cookie: `other=1; ${res.headers.get('set-cookie').split(';')[0]}` };
  assert.equal(await role(jan), 'user');
  assert.equal((await get('/check', jan)).status, 200);
  assert.equal((await fetch(`${base}/api/validate`, { method: 'POST', body: '%PDF-', headers: jan })).status, 200);
  assert.equal((await get('/admin', jan)).status, 302);
  assert.equal((await get('/admin/api/scans', jan)).status, 401);
  assert.equal(await role({ Cookie: `session=${'a'.repeat(43)}` }), null);

  // Sessions survive a restart, but not another password or signing out.
  const later = createServer({ store, verapdfUrl: 'http://x', ...logins });
  const changed = createServer({ store, verapdfUrl: 'http://x', ...logins, authPassword: 'new' });
  t.after(() => { for (const s of [later, changed]) { s.close(); s.closeAllConnections(); } });
  assert.equal((await fetch(`${await listen(later)}/api/scans`, { headers: jan })).status, 200);
  assert.equal((await fetch(`${await listen(changed)}/api/scans`, { headers: jan })).status, 401);
  assert.match((await fetch(`${base}/api/logout`, { method: 'POST', headers: jan })).headers.get('set-cookie'), /^session=; .*Max-Age=0/);
  assert.equal(await role(jan), null);
});

test('guessing passwords is stopped per visitor', async (t) => {
  const app = createServer({ store: tempStore(), verapdfUrl: 'http://x', authUser: 'u', authPassword: 'p' });
  const base = await listen(app);
  t.after(() => { app.close(); app.closeAllConnections(); });
  const login = async (password, from) => (await fetch(`${base}/api/login`, { method: 'POST', headers: { 'X-Forwarded-For': from }, body: JSON.stringify({ user: 'u', password }) })).status;
  for (let i = 0; i < 10; i++) assert.equal(await login('x', `10.0.0.${i}, 1.1.1.1`), 401); // the first address can be made up
  assert.equal(await login('p', '1.1.1.1'), 429);
  assert.equal(await login('p', '2.2.2.2'), 200);
});

test('without a login everything is open, except the admin page', async (t) => {
  const app = createServer({ store: tempStore(), verapdfUrl: 'http://x', adminUser: 'a', adminPassword: 'q' });
  const base = await listen(app);
  t.after(() => { app.close(); app.closeAllConnections(); });
  assert.deepEqual(await (await fetch(`${base}/api/session`)).json(), { role: 'user', logins: { user: false, admin: true } });
  assert.equal((await fetch(`${base}/history`)).status, 200);
  assert.equal((await fetch(`${base}/admin`, { redirect: 'manual' })).status, 302);
  assert.equal((await fetch(`${base}/admin`, { headers: await signIn(base, 'a:q') })).status, 200);
});

test('a half-configured login refuses to start', () => {
  assert.throws(() => createServer({ store: tempStore(), verapdfUrl: 'http://x', authUser: 'jan' }), /both/);
  assert.throws(() => createServer({ store: tempStore(), verapdfUrl: 'http://x', authPassword: 'p' }), /both/);
});

test('scans are saved with their date, listed, opened and deleted by the admin only', async (t) => {
  const upstream = http.createServer((req, res) => req.resume().on('end', () => res.end(JSON.stringify(fixture('fail')))));
  const store = tempStore();
  const app = createServer({ store, verapdfUrl: await listen(upstream), authUser: 'u', authPassword: 'p', adminUser: 'a', adminPassword: 'q' });
  const base = await listen(app);
  t.after(() => { for (const s of [app, upstream]) { s.close(); s.closeAllConnections(); } });
  const sessions = { 'u:p': await signIn(base, 'u:p'), 'a:q': await signIn(base, 'a:q') };
  const call = (path, login, method = 'GET', headers = {}, body) =>
    fetch(base + path, { method, body, redirect: 'manual', headers: { ...headers, ...sessions[login] } });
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
  for (const path of ['/admin/', '/admin/api/scans']) assert.equal((await call(path, 'u:p')).status, 401);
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
  const store = tempStore();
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
  const app = createServer({ store: { ...tempStore(), add() { throw new Error('disk full'); } }, verapdfUrl: await listen(upstream) });
  const base = await listen(app);
  t.after(() => { for (const s of [app, upstream]) { s.close(); s.closeAllConnections(); } });
  const res = await fetch(`${base}/api/validate`, { method: 'POST', body: '%PDF-' });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).id, null);
});

test('the PDF can be opened by users and is deleted with its scan', async (t) => {
  const upstream = http.createServer((req, res) => req.resume().on('end', () => res.end(JSON.stringify(fixture('fail')))));
  const store = tempStore();
  const pdfs = join(folders.at(-1).dir, 'pdfs');
  const app = createServer({ store, verapdfUrl: await listen(upstream), authUser: 'u', authPassword: 'p', adminUser: 'a', adminPassword: 'q' });
  const base = await listen(app);
  t.after(() => { for (const s of [app, upstream]) { s.close(); s.closeAllConnections(); } });
  const sessions = { 'u:p': await signIn(base, 'u:p'), 'a:q': await signIn(base, 'a:q') };
  const call = (path, login, options) => fetch(base + path, { ...options, headers: { 'X-File-Name': 'it%27s%20%C3%A9.pdf', ...sessions[login] } });
  const upload = async (body) => (await call('/api/validate', 'u:p', { method: 'POST', body })).json();

  const scan = await upload('%PDF-1.7 one');
  const other = await upload('%PDF-1.7 two');
  assert.equal(scan.hasPdf, true);
  const path = `/api/scans/${scan.id}/pdf`;
  assert.equal((await call(path)).status, 401);
  const res = await call(path, 'u:p');
  assert.equal(await res.text(), '%PDF-1.7 one');
  assert.equal(res.headers.get('content-type'), 'application/pdf');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('content-security-policy'), "frame-ancestors 'self'");
  assert.equal(res.headers.get('content-disposition'), "inline; filename*=UTF-8''it%27s%20%C3%A9.pdf");

  await call(`/admin/api/scans/${scan.id}`, 'a:q', { method: 'DELETE' });
  assert.equal((await call(path, 'u:p')).status, 404);
  assert.deepEqual(readdirSync(pdfs), [`${other.id}.pdf`]);

  rmSync(join(pdfs, `${other.id}.pdf`)); // like a scan from before PDFs were stored
  assert.equal((await (await call(`/api/scans/${other.id}`, 'u:p')).json()).hasPdf, false);
  assert.equal((await call(`/api/scans/${other.id}/pdf`, 'u:p')).status, 404);

  await upload('%PDF-1.7 three');
  await call('/admin/api/scans', 'a:q', { method: 'DELETE' });
  assert.deepEqual(readdirSync(pdfs), []);
  assert.equal((await upload('%PDF-1.7 four')).hasPdf, true);
});

test('a PDF can be repaired, corrected and scanned again, and the original stays', async (t) => {
  const upstream = http.createServer((req, res) => req.resume().on('end', () => res.end(JSON.stringify(fixture('fail')))));
  let answer, seen;
  const service = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const [options, ...pdf] = Buffer.concat(chunks).toString().split('\n');
    if (req.url === '/about') return res.end(`${JSON.stringify({ version: '1.7', tagged: true, claims: ['ua1'], other: 'x' })}\n`);
    seen = { action: req.url, options: JSON.parse(options), pdf: pdf.join('\n') };
    res.statusCode = answer.error ? 422 : 200;
    res.end(`${JSON.stringify(answer)}\n${answer.error ? '' : '%PDF-1.7\nfixed'}`);
  });
  const store = tempStore();
  const app = createServer({ store, verapdfUrl: await listen(upstream), repairUrl: await listen(service), authUser: 'u', authPassword: 'p' });
  const base = await listen(app);
  t.after(() => { for (const s of [app, upstream, service]) { s.close(); s.closeAllConnections(); } });
  const sessions = { 'u:p': await signIn(base, 'u:p') };
  const call = (path, options, login = 'u:p') => fetch(base + path, { ...options, headers: { ...options?.headers, ...sessions[login] } });
  const post = (path, body) => call(path, { method: 'POST', body: body && JSON.stringify(body) });
  const original = await (await call('/api/validate', { method: 'POST', body: '%PDF-original', headers: { 'X-File-Name': 'Verslag%20%C3%A9.pdf' } })).json();
  const at = `/api/scans/${original.id}`;
  assert.deepEqual((await (await call(at)).json()).about, { version: '1.7', tagged: true, claims: ['ua1'] });

  assert.equal((await call(`${at}/repair`, { method: 'POST' }, 'u:wrong')).status, 401);
  assert.equal((await call(`${at}/repair`, { method: 'POST', headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  answer = { error: 'This PDF is protected.' };
  const refused = await post(`${at}/repair`);
  assert.deepEqual([refused.status, await refused.json()], [422, answer]);
  assert.equal(store.list().total, 1);

  answer = { method: 'fix', title: { value: 'Verslag é', suggested: true, changed: true }, lang: { value: 'nl', suggested: true, changed: true }, changes: ['A'], warnings: ['B'], imagesWithout: 3, outlineMade: true, sameLook: true };
  const repaired = await (await post(`${at}/repair`)).json();
  assert.deepEqual(seen, { action: '/repair', options: { name: 'Verslag é.pdf' }, pdf: '%PDF-original' });
  assert.equal(repaired.name, 'Verslag é.pdf');
  assert.deepEqual(repaired.original, { id: original.id, name: 'Verslag é.pdf', hasPdf: true });
  assert.deepEqual(repaired.repair.before, { profile: 'ua1', failedRules: original.failedRules, failedChecks: 2 });
  const download = await call(`/api/scans/${repaired.id}/pdf?download`);
  assert.match(download.headers.get('content-disposition'), /^attachment;/);
  assert.equal(await download.text(), '%PDF-1.7\nfixed');
  assert.equal(await (await call(`${at}/pdf`)).text(), '%PDF-original');
  assert.deepEqual((await (await call(at)).json()).file.versions.map((v) => v.id), [repaired.id, at.split('/')[3]]);
  assert.deepEqual((await (await call(at)).json()).file.versions.map((v) => v.made), ['auto', null]);
  const old = await call(`/review?id=${original.id}`, { redirect: 'manual' });
  assert.equal(old.headers.get('location'), `/edit?file=${original.file.id}`);

  const review = await (await call(`/api/scans/${repaired.id}/review`)).json();
  assert.deepEqual([seen.action, seen.pdf, review.scan.id, review.items.changes], ['/inspect', '%PDF-1.7\nfixed', repaired.id, ['A']]);
  const picture = await call(`/api/scans/${repaired.id}/pages/2`);
  assert.deepEqual([picture.status, picture.headers.get('content-type'), seen.options], [200, 'image/jpeg', { page: 2 }]);
  assert.equal((await call(`/api/scans/${repaired.id}/pages/2`, {}, 'u:wrong')).status, 401);
  assert.equal((await call(`/api/scans/${repaired.id}/pages/x`)).status, 404);

  const page = `/api/scans/${repaired.id}`;
  const colours = [{ to: '#333333', texts: { p0: [1] } }];
  const preview = await post(`${page}/pages/2`, { colours });
  assert.deepEqual([preview.headers.get('content-type'), seen.action, seen.options], ['image/jpeg', '/page', { page: 2, colours }]);
  assert.equal((await post(`${page}/pages/2`, {})).status, 400);
  answer.found = [{ text: 'x' }];
  assert.deepEqual(await (await post(`${page}/find`, { page: 1, text: 'x', other: 1 })).json(), { found: [{ text: 'x' }] });
  assert.deepEqual([seen.action, seen.options], ['/find', { page: 1, text: 'x' }]);
  for (const bad of [{ page: 1, text: ' ' }, { page: '1', text: 'x' }, undefined]) assert.equal((await post(`${page}/find`, bad)).status, 400);
  assert.deepEqual((await (await call(`${page}/measure`)).json()).found, answer.found);
  const put = (path, body) => call(path, { method: 'PUT', body: JSON.stringify(body) });
  const checklist = { '1.4.1': { result: 'fail', note: 'Rood' } };
  assert.deepEqual(await (await put(`${page}/checklist`, { ...checklist, '1.1.1': { result: 'x', note: ' ' }, '9.9.9': { result: 'pass' } })).json(), { checklist });
  assert.equal((await put(`${page}/checklist`, ['x'])).status, 400);

  const details = `/api/scans/${repaired.id}/edits`;
  for (const bad of [{ title: ' ', lang: 'nl' }, { title: 'x', lang: '' }, { title: 'x', lang: 'nl"' }, { title: 5 }, null]) assert.equal((await post(details, bad)).status, 400);
  answer = { ...answer, title: { value: 'Beter', suggested: false, changed: true }, lang: { value: 'nl', suggested: false, changed: false }, changes: ['C'], warnings: ['D'], imagesWithout: 0, outlineMade: false, sameLook: false };
  const images = { 4: { alt: 'Regel 1\nRegel 2' } };
  const corrected = await (await post(details, { title: ' Beter ', lang: 'nl', images, outline: true, other: 'x' })).json();
  assert.deepEqual([seen.action, seen.options], ['/edit', { title: 'Beter', lang: 'nl', images, outline: true }]);
  assert.deepEqual([corrected.repair.imagesWithout, corrected.repair.outlineMade, corrected.repair.sameLook], [0, true, false]);
  assert.equal(corrected.repair.title.value, 'Beter');
  assert.deepEqual([corrected.checklist, original.checklist], [checklist, {}]); // new versions take it along
  assert.deepEqual(corrected.repair.lang, { value: 'nl', suggested: false, changed: true });
  assert.deepEqual([corrected.repair.changes, corrected.repair.warnings, corrected.original.id], [['A', 'C'], ['D', 'B'], original.id]);

  // A PDF can be corrected without the automatic fixes, and an older version can come back.
  const direct = await (await post(`${at}/edits`, { headings: { 1: 'H2' } })).json();
  assert.deepEqual([seen.pdf, seen.options, direct.repair.changes, direct.original.id], ['%PDF-original', { headings: { 1: 'H2' } }, ['C'], original.id]);
  assert.equal((await post(`${at}/rescan`)).status, 409); // not the current version
  const back = await (await post(`${at}/restore`)).json();
  assert.deepEqual([back.file.current, back.repair, back.failedChecks, await (await call(`/api/scans/${back.id}/pdf`)).text()], [back.id, undefined, original.failedChecks, '%PDF-original']);
  for (const scan of [direct, back]) store.remove(scan.id);

  // Corrections next to Darkline: those of one visit replace each other.
  const session = randomUUID();
  assert.equal((await post(details, { title: 'x', lang: 'nl', session: 'x' })).status, 400);
  const visit = async (from) => (await post(`/api/scans/${from}/edits`, { title: 'Beter', lang: 'nl', session })).json();
  const one = await visit(corrected.id);
  const two = await visit(one.id);
  const kept = two.file.versions.map((version) => version.id);
  assert.deepEqual([kept.includes(one.id), kept.includes(corrected.id), two.file.current], [false, true, two.id]);
  store.remove(two.id);

  const again = await (await post(`/api/scans/${corrected.id}/rescan?profile=ua2`)).json();
  assert.equal(again.profile, 'ua2');
  assert.deepEqual(again.checklist, checklist);
  assert.deepEqual(again.repair, corrected.repair);
  assert.equal((await post(`/api/scans/${again.id}/rescan?profile=x`)).status, 400);
  assert.equal((await (await post(`/api/scans/${again.id}/rescan`)).json()).profile, 'ua2');
  store.remove(original.id);
  assert.equal((await (await call(`/api/scans/${again.id}`)).json()).original, null);
  assert.equal((await post(`${at}/repair`)).status, 404);
});

test('the checklist and the issues lead to existing places, and colours and links are judged by the WCAG rules', async () => {
  const { PLACES, solvedIn } = await import('../public/tagging.js');
  const places = Object.values(PLACES).flat();
  for (const { tab } of CRITERIA) assert.ok(!tab || places.includes(tab), tab);
  const where = (id, profile = 'ua1') => solvedIn({ id }, profile);
  assert.deepEqual(['7.1-3', '7.3-1', '7.4.2-1', '7.5-1', '7.1-9', '7.18.5-2', '7.21.4.1-1', '5-1'].map((id) => where(id)), ['This page', 'Images', 'Headings', 'Tables', 'Title and language', 'Links', undefined, undefined]);
  assert.deepEqual(['8.2.5.26-5', '8.2.5.28.2-1', '5-1'].map((id) => where(id, 'ua2')), ['Tables', 'Images', undefined]);
  const { nearestPass, linkProblem, completeAddress } = await import('../public/wcag.js');
  const { contrast } = await import('../public/contrast.js');
  assert.equal(contrast('#000000', '#ffffff'), 21);
  assert.equal(nearestPass('#a6a6a6', '#ffffff', 4.5), '#767676');
  for (const [colour, back, needed, alpha] of [['#73a6d9', '#1a5999', 4.5], ['#ff0000', '#000000', 7], ['#808080', '#808080', 4.5], ['#999999', '#ffffff', 4.5, .8]]) {
    const found = nearestPass(colour, back, needed, alpha);
    assert.ok(found && contrast(found, back) >= needed);
  }
  for (const vague of ['', 'Lees meer >', 'click here', 'https://x.nl', 'Link in this document']) assert.ok(linkProblem({ description: vague }), vague);
  for (const clear of ['Lees meer over de workshops', 'Contact']) assert.equal(linkProblem({ description: clear }), '');
  assert.deepEqual(['example.com/a', 'a@b.nl', 'http://x.nl', 'example', 'mailto:a@b.nl'].map(completeAddress), ['https://example.com/a', 'mailto:a@b.nl', 'http://x.nl', 'example', 'mailto:a@b.nl']);
});

test('checking works without the repair service', async (t) => {
  const upstream = http.createServer((req, res) => req.resume().on('end', () => res.end(JSON.stringify(fixture('fail')))));
  const verapdfUrl = await listen(upstream);
  const off = createServer({ store: tempStore(), verapdfUrl });
  const down = createServer({ store: tempStore(), verapdfUrl, repairUrl: 'http://127.0.0.1:1' });
  t.after(() => { for (const s of [off, down, upstream]) { s.close(); s.closeAllConnections(); } });
  for (const [app, status, repair] of [[off, 503, false], [down, 422, true]]) {
    const base = await listen(app);
    assert.equal((await (await fetch(`${base}/api/config`)).json()).repair, repair);
    const scan = await (await fetch(`${base}/api/validate`, { method: 'POST', body: '%PDF-' })).json();
    assert.deepEqual([scan.failedChecks, scan.about], [2, undefined]);
    assert.equal((await fetch(`${base}/api/scans/${scan.id}/repair`, { method: 'POST' })).status, status);
  }
});

test('a history from before repairs existed still opens', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pdf-a11y-'));
  const db = new DatabaseSync(join(dir, 'scans.db'));
  db.exec(`CREATE TABLE scans (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, size INTEGER NOT NULL,
    scanned_at TEXT NOT NULL, profile_label TEXT NOT NULL, passed INTEGER NOT NULL, failed_rules INTEGER NOT NULL, failed_checks INTEGER NOT NULL, report BLOB NOT NULL) STRICT;`);
  db.prepare("INSERT INTO scans VALUES (1, 'old', 'old.pdf', 5, '2026-12-01', 'x', 0, 1, 1, ?)").run(gzipSync('{"passed":false}'));
  db.close();
  const store = createStore(dir);
  folders.push({ dir, store });
  assert.equal(store.get('old').original, null);
  const added = await store.add('new.pdf', Buffer.from('%PDF-'), { profileLabel: 'x', passed: false, failedRules: 1, failedChecks: 1 }, 'old');
  assert.equal(added.original.name, 'old.pdf');
  assert.deepEqual(store.get('old').checklist, {});
  assert.equal(store.list().total, 2);
});

test('Darkline is there for signed-in people, and its saves become one version per visit', async (t) => {
  const upstream = http.createServer((req, res) => req.resume().on('end', () => res.end(JSON.stringify(fixture('fail')))));
  const app = createServer({ store: tempStore(), verapdfUrl: await listen(upstream), authUser: 'u', authPassword: 'p' });
  const base = await listen(app);
  t.after(() => { for (const s of [app, upstream]) { s.close(); s.closeAllConnections(); } });
  const user = await signIn(base, 'u:p');
  const call = (path, options) => fetch(base + path, { ...options, headers: { ...user, ...options?.headers } });

  assert.equal((await fetch(`${base}/darkline/`)).status, 401);
  const page = await call('/darkline/');
  const html = await page.text();
  assert.match(html, /<title>Darkline<\/title>/);
  assert.match(page.headers.get('content-security-policy'), /connect-src 'self';.*frame-ancestors 'self'/);
  assert.equal((await call('/darkline/', { headers: { 'If-None-Match': page.headers.get('etag') } })).status, 304);
  // Every file that the page asks for is there, with the size it expects for the largest.
  for (const [, path] of html.matchAll(/(?:href|src)="\.\/([^"]+\.(?:js|wasm|data|png|svg))"/g)) assert.equal((await call(`/darkline/${path}`, { method: 'GET' }).then(async (r) => { await r.body.cancel(); return r.status; })), 200, path);
  const wasm = await call(`/darkline/${/name="wasm-path" content="\.\/([^"]+)"/.exec(html)[1]}`);
  assert.equal(wasm.headers.get('content-type'), 'application/wasm');
  assert.equal((await wasm.arrayBuffer()).byteLength, Number(/name="wasm-bytes" content="(\d+)"/.exec(html)[1]));
  assert.match(await (await call('/darkline/pwa.js')).text(), /showSaveFilePicker/); // our bridge
  for (const path of ['VERSION', '..%2f..%2fserver.js', 'nope.js', 'drive.js']) assert.equal((await call(`/darkline/${path}`)).status, 404);
  assert.equal((await (await call('/api/config')).json()).darkline, true);

  const scan = await (await call('/api/validate', { method: 'POST', body: '%PDF-1', headers: { 'X-File-Name': 'a.pdf' } })).json();
  const open = async () => (await call(`/api/files/${scan.file.id}`)).json();
  assert.deepEqual([(await open()).name, (await open()).scanId], ['a.pdf', scan.id]);
  const save = (from, session, body = '%PDF-2') => call(`/api/files/${scan.file.id}/pdf?base=${from}&session=${session}`, { method: 'PUT', body });
  const visit = randomUUID();
  assert.equal((await save(randomUUID(), visit)).status, 404);
  assert.equal((await save(scan.id, 'x')).status, 400);
  assert.equal((await save(scan.id, visit, 'no pdf')).status, 415);
  const first = await (await save(scan.id, visit)).json();
  const second = await (await save(first.id, visit, '%PDF-3')).json();
  assert.deepEqual(second.file.versions.map((v) => v.id), [second.id, scan.id]);
  assert.equal(second.file.current, second.id);
  assert.equal(await (await call(`/api/scans/${scan.id}/pdf`)).text(), '%PDF-1');
  assert.equal(await (await call(`/api/scans/${second.id}/pdf`)).text(), '%PDF-3');
  const third = await (await save(second.id, randomUUID(), '%PDF-4')).json(); // another visit
  assert.equal(third.file.versions.length, 3);
});

test('the places of an issue are looked up in the PDF', async (t) => {
  const upstream = http.createServer((req, res) => req.resume().on('end', () => res.end(JSON.stringify(fixture('fail')))));
  const asked = [];
  const repair = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const [head] = String(Buffer.concat(chunks)).split('\n');
    asked.push([req.url, JSON.parse(head)]);
    res.end(`${JSON.stringify(req.url === '/locate' ? { places: [{ page: 2, box: [0, 0, 1, 1] }] } : {})}\n`);
  });
  const verapdfUrl = await listen(upstream);
  const app = createServer({ store: tempStore(), verapdfUrl, repairUrl: await listen(repair) });
  const plain = createServer({ store: tempStore(), verapdfUrl });
  t.after(() => { for (const s of [app, plain, upstream, repair]) { s.close(); s.closeAllConnections(); } });
  for (const server of [app, plain]) {
    const base = await listen(server);
    const scan = await (await fetch(`${base}/api/validate`, { method: 'POST', body: '%PDF-1', headers: { 'X-File-Name': 'a.pdf' } })).json();
    const [issue] = scan.issues;
    const answer = (await (await fetch(`${base}/api/scans/${scan.id}/places`)).json()).places;
    const places = answer[issue.id];
    assert.deepEqual(Object.keys(answer), scan.issues.map((one) => one.id));
    if (server === app) {
      assert.deepEqual(places[0], { page: 2, box: [0, 0, 1, 1] });
      assert.equal(places.length, issue.locations.length);
      assert.deepEqual(asked.at(-1), ['/locate', { routes: scan.issues.flatMap((one) => one.locations.slice(0, 50).map((l) => l.context)) }]);
    } else assert.equal(places.length, Math.min(50, issue.locations.length));
  }
});

test('scans from before the explorer become files with versions', async () => {
  const store = tempStore();
  const { dir } = folders.at(-1);
  const report = { profileLabel: 'x', passed: false, failedRules: 1, failedChecks: 1 };
  const first = await store.add('a.pdf', Buffer.from('%PDF-1'), report);
  await store.add('a.pdf', Buffer.from('%PDF-1'), report);          // the same PDF again
  const other = await store.add('a.pdf', Buffer.from('%PDF-2'), report); // another PDF with the same name and size
  await store.add('a-repaired.pdf', Buffer.from('%PDF-3'), report, first.id);
  await store.add('b.pdf', Buffer.from('%PDF-4'), report, 'deleted');
  store.close();
  const db = new DatabaseSync(join(dir, 'scans.db'));
  db.exec("UPDATE scans SET file_id = NULL; DELETE FROM files; UPDATE scans SET name = 'a.pdf' WHERE original_id IS NULL");
  db.close();
  const again = createStore(dir);
  const { files } = again.files.list(null);
  assert.deepEqual(files.map((f) => [f.name, f.scans]).sort(), [['a (2).pdf', 1], ['a.pdf', 3], ['b.pdf', 1]]);
  assert.equal(again.get(other.id).file.name, 'a (2).pdf');
  assert.deepEqual(again.list().scans.map((scan) => scan.name).sort(), ['a (2).pdf', 'a.pdf', 'a.pdf', 'a.pdf', 'b.pdf']); // no “-repaired” anymore
  again.close();
  const unchanged = createStore(dir); // starting again changes nothing
  folders.at(-1).store = unchanged; // closed and removed after the tests
  assert.equal(unchanged.files.list(null).files.length, 3);
});

test('folders and files can be made, renamed, moved and found, and only the admin deletes', async (t) => {
  const upstream = http.createServer((req, res) => req.resume().on('end', () => res.end(JSON.stringify(fixture('fail')))));
  const app = createServer({ store: tempStore(), verapdfUrl: await listen(upstream), authUser: 'u', authPassword: 'p', adminUser: 'a', adminPassword: 'q' });
  const base = await listen(app);
  t.after(() => { for (const s of [app, upstream]) { s.close(); s.closeAllConnections(); } });
  const user = await signIn(base, 'u:p'), admin = await signIn(base, 'a:q');
  const call = async (method, path, body, headers = user) => {
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    return { status: res.status, ...await res.json() };
  };
  const upload = (name, folder) => call('POST', `/api/validate${folder ? `?folder=${folder}` : ''}`, '%PDF-', { ...user, 'X-File-Name': encodeURIComponent(name) });
  const names = async (path) => (await call('GET', path)).files.map((f) => f.name).sort();

  assert.equal((await call('GET', '/api/files', undefined, {})).status, 401);
  const reports = await call('POST', '/api/folders', { name: ' Reports ' });
  const year = await call('POST', '/api/folders', { name: '2026', parent: reports.id });
  assert.equal(reports.name, 'Reports');
  for (const name of ['', '   ', 5, undefined, 'x'.repeat(201)]) assert.equal((await call('POST', '/api/folders', { name })).status, 400);
  assert.equal((await call('POST', '/api/folders', { name: 'REPORTS' })).status, 409);
  assert.equal((await call('POST', '/api/folders', { name: 'x', parent: 'nope' })).status, 404);

  const one = await upload('plan.pdf', year.id);
  const two = await upload('Plan.PDF', year.id);
  assert.deepEqual([one.file.folder, one.name, two.name], ['2026', 'plan.pdf', 'Plan (2).pdf']);
  assert.equal((await upload('x.pdf', randomUUID())).status, 404);
  const listed = await call('GET', `/api/files?folder=${year.id}`);
  assert.deepEqual(listed.path.map((p) => p.name), ['Files', 'Reports', '2026']);
  assert.deepEqual((await call('GET', '/api/files')).folders, [{ id: reports.id, name: 'Reports', files: 0, folders: 1 }]);
  assert.equal((await call('GET', '/api/files?folder=nope')).status, 404);

  // A new name also goes to the versions; the same name twice in a folder isn't possible.
  const file = `/api/files/${one.file.id}`;
  assert.equal((await call('PATCH', file, { name: 'PLAN (2)' })).status, 409);
  assert.equal((await call('PATCH', file, { name: '.pdf' })).status, 400);
  assert.equal((await call('PATCH', file, { name: 'Budget' })).name, 'Budget.pdf');
  assert.equal((await call('GET', `/api/scans/${one.id}`)).name, 'Budget.pdf');
  const rescan = await call('POST', `/api/scans/${one.id}/rescan`);
  assert.deepEqual([rescan.name, rescan.file.id, rescan.file.versions.length], ['Budget.pdf', one.file.id, 2]);

  assert.equal((await call('PATCH', file, { folder: null })).status, 200);
  assert.deepEqual([await names('/api/files'), await names(`/api/files?folder=${year.id}`)], [['Budget.pdf'], ['Plan (2).pdf']]);
  assert.deepEqual((await call('GET', '/api/files?q=plan%20pdf')).files[0].path.map((p) => p.name), ['Files', 'Reports', '2026']);
  for (const parent of [reports.id, year.id]) assert.equal((await call('PATCH', `/api/folders/${reports.id}`, { parent })).status, 409);
  assert.equal((await call('PATCH', `/api/folders/${year.id}`, { parent: null, name: 'Year' })).name, 'Year');
  assert.equal((await call('PATCH', file, { folder: year.id }, { ...user, 'Sec-Fetch-Site': 'cross-site' })).status, 403);

  const remove = (path, who) => call('DELETE', `/admin/api/${path}`, undefined, who);
  assert.equal((await remove(`files/${one.file.id}`, user)).status, 401);
  assert.equal((await call('DELETE', file)).status, 404);
  assert.equal((await remove(`folders/${year.id}`, admin)).status, 409); // not empty
  assert.equal((await remove(`files/${one.file.id}`, admin)).deleted, 2);
  assert.equal((await remove(`files/${one.file.id}`, admin)).status, 404);
  assert.equal((await call('GET', `/api/scans/${one.id}`)).status, 404);
  assert.equal((await remove(`scans/${two.id}`, admin)).status, 200); // the last version takes its file along
  assert.equal((await remove(`folders/${year.id}`, admin)).deleted, 1);
});
