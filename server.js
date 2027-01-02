import http from 'node:http';
import { open, readFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAuth } from './lib/auth.js';
import { DownloadError, downloadPdf } from './lib/download.js';
import { AUTOMATIC, GUIDE } from './lib/guidance.js';
import { FileError } from './lib/files.js';
import { createLimiter } from './lib/limiter.js';
import { callRepair, RepairError } from './lib/repair.js';
import { normaliseReport, PROFILES, ReportError } from './lib/report.js';
import { hasDarkline, sendDarkline } from './lib/darkline.js';
import { createStore } from './lib/store.js';
import { cleanChecklist, CRITERIA } from './lib/wcag.js';

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/check': ['check.html', 'text/html; charset=utf-8'],
  '/files': ['files.html', 'text/html; charset=utf-8'],
  '/files.js': ['files.js', 'text/javascript; charset=utf-8'],
  '/edit': ['edit.html', 'text/html; charset=utf-8'],
  '/content.js': ['content.js', 'text/javascript; charset=utf-8'],
  '/cells.js': ['cells.js', 'text/javascript; charset=utf-8'],
  '/issues.js': ['issues.js', 'text/javascript; charset=utf-8'],
  '/model.js': ['model.js', 'text/javascript; charset=utf-8'],
  '/tagging.js': ['tagging.js', 'text/javascript; charset=utf-8'],
  '/edit.js': ['edit.js', 'text/javascript; charset=utf-8'],
  '/history': ['history.html', 'text/html; charset=utf-8'],
  '/scan': ['scan.html', 'text/html; charset=utf-8'],
  '/help': ['help.html', 'text/html; charset=utf-8'],
  '/admin': ['admin.html', 'text/html; charset=utf-8'],
  '/home.js': ['home.js', 'text/javascript; charset=utf-8'],
  '/home.css': ['home.css', 'text/css; charset=utf-8'],
  '/nav.js': ['nav.js', 'text/javascript; charset=utf-8'],
  '/contrast.js': ['contrast.js', 'text/javascript; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/history.js': ['history.js', 'text/javascript; charset=utf-8'],
  '/help.js': ['help.js', 'text/javascript; charset=utf-8'],
  '/wcag.js': ['wcag.js', 'text/javascript; charset=utf-8'],
  '/scan.js': ['scan.js', 'text/javascript; charset=utf-8'],
  '/shared.js': ['shared.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

// What visitors can open without signing in: the home page with the login, and the help page.
const PUBLIC = new Set(['/', '/help', '/home.js', '/home.css', '/nav.js', '/contrast.js', '/help.js', '/shared.js', '/style.css',
  '/api/guide', '/api/session', '/api/login', '/api/logout']);

const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

// The name travels URL-encoded in a header, which keeps it out of proxy logs.
function headerName(req) {
  try { return decodeURIComponent(req.headers['x-file-name'] ?? ''); } catch { return ''; }
}

function cleanName(name) {
  return name.replace(/\p{Cc}/gu, '').trim().replace(/\.pdf$/i, '').slice(0, 200).concat('.pdf').replace(/^\.pdf$/, 'Unnamed.pdf');
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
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

export function createServer({ verapdfUrl, repairUrl, store, maxFileMb = 100, concurrency = 2, timeoutMs = 280_000, authUser, authPassword, adminUser, adminPassword, download = downloadPdf }) {
  const auth = createAuth({ store, authUser, authPassword, adminUser, adminPassword });
  const limit = createLimiter(concurrency);
  const limitRepairs = createLimiter(1); // needs a lot of memory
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

  function profileFrom(url, fallback = 'ua1') {
    const profile = url.searchParams.get('profile') ?? fallback;
    if (!Object.hasOwn(PROFILES, profile)) throw new HttpError(400, 'Unknown standard.');
    return profile;
  }

  // What the PDF says about itself. Only extra information, so a result never has to wait long for it or fail without it.
  async function aboutPdf(pdf) {
    if (!repairUrl) return {};
    try {
      const { version, tagged, claims } = await callRepair(repairUrl, 'about', pdf, {}, 30_000);
      return { about: { version, tagged, claims } };
    } catch {
      return {};
    }
  }

  async function check(pdf, profile, signal) {
    const about = aboutPdf(pdf);
    const form = new FormData();
    form.append('file', new Blob([pdf], { type: 'application/pdf' }), 'upload.pdf');
    const started = Date.now();
    let raw;
    try {
      const response = await fetch(`${verapdfUrl}/api/validate/${profile}`, {
        method: 'POST',
        headers: { Accept: 'application/json' },
        body: form,
        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
      });
      if (!response.ok) throw new Error(`veraPDF answered HTTP ${response.status}`);
      raw = await response.json();
    } catch (error) {
      if (signal?.aborted) throw error;
      console.error('veraPDF request failed:', error.cause ?? error);
      throw error.name === 'TimeoutError'
        ? new HttpError(504, 'The check took too long and was stopped.')
        : new HttpError(502, 'The checker isn’t available. It may still be starting; try again in a moment.');
    }
    return { ...normaliseReport(raw, profile), durationMs: Date.now() - started, ...await about };
  }

  async function validate(req, res, url, source) {
    const profile = profileFrom(url);
    const { id: folderId } = store.files.needFolder(url.searchParams.get('folder'));

    const closed = new AbortController();
    res.on('close', () => closed.abort());

    // The file is read inside the slot, so waiting files don't pile up in memory.
    return limit(async () => {
      const { pdf, sourceUrl, ...file } = await source(req, closed.signal);
      const name = cleanName(file.name);

      const report = { ...await check(pdf, profile, closed.signal), ...(sourceUrl && { sourceUrl }) };
      try {
        return { ...report, ...await store.add(name, pdf, report, null, {}, { folderId }) };
      } catch (error) {
        // A full disk shouldn't cost someone their result.
        console.error('Saving the scan failed:', error);
        return { ...report, id: null, hasPdf: false, name, size: pdf.length, scannedAt: new Date().toISOString() };
      }
    });
  }

  function storedPdf(id) {
    return store.readPdf(id).then((pdf) => {
      if (!pdf) throw new HttpError(404, 'The PDF of this scan isn’t stored.');
      return pdf;
    });
  }

  function needRepair() {
    if (!repairUrl) throw new HttpError(503, 'Repairing is switched off on this server.');
  }

  // The actions below finish even when the visitor leaves; the result is then in the history.
  async function rescan(id, url) {
    const scan = found(store.get(id));
    if (scan.file.current !== id) throw new HttpError(409, 'This is an older version. Make it the current one first, then scan it again.');
    const profile = profileFrom(url, scan.profile);
    return limit(async () => {
      const pdf = await storedPdf(id);
      const report = await check(pdf, profile);
      const { repair, sourceUrl } = scan;
      return store.add(scan.name, pdf, { ...report, made: 'scan', ...(repair && { repair }), ...(sourceUrl && { sourceUrl }) }, scan.originalId, scan.checklist, { fileId: scan.file.id });
    });
  }

  async function saveRepair(scan, action, options, merge) {
    needRepair();
    return limitRepairs(async () => {
      const { file: pdf, ...result } = await callRepair(repairUrl, action, await storedPdf(scan.id), options);
      const report = await limit(() => check(pdf, scan.profile));
      return merge(pdf, report, result);
    });
  }

  // Every change is a new version of the same file. `originalId` leads to the PDF as it was uploaded.
  const addVersion = (scan, pdf, report) => store.add(scan.name, pdf, { ...report, ...(scan.sourceUrl && { sourceUrl: scan.sourceUrl }) },
    scan.originalId ?? scan.id, store.get(scan.id)?.checklist ?? scan.checklist, { fileId: scan.file.id });

  // What was changed in this version and the ones before it, by the automatic fixes and by hand.
  // `confirmed` holds the title and language if a person gave them.
  function addChanges(scan, result, confirmed = {}) {
    const before = scan.repair ?? { changes: [], warnings: [], sameLook: true, before: { profile: scan.profile, failedRules: scan.failedRules, failedChecks: scan.failedChecks } };
    const field = (name) => ({ ...result[name], changed: Boolean(before[name]?.changed || result[name].changed),
      suggested: result[name].suggested || Boolean(confirmed[name] === undefined && before[name]?.suggested && before[name].value === result[name].value) });
    return {
      ...before,
      ...(result.method && { method: result.method }),
      changes: [...before.changes, ...result.changes],
      warnings: [...new Set([...result.warnings, ...before.warnings])],
      imagesWithout: result.imagesWithout,
      outlineMade: Boolean(before.outlineMade || result.outlineMade),
      sameLook: before.sameLook && result.sameLook,
      title: field('title'),
      lang: field('lang'),
    };
  }

  // The automatic fixes. Only ever when a person asks for them, and always a version of their own.
  function repair(id) {
    const scan = found(store.get(id));
    return saveRepair(scan, 'repair', { name: scan.name }, (pdf, report, result) => addVersion(scan, pdf, { ...report, made: 'auto', repair: addChanges(scan, result) }));
  }

  // An older version becomes the current one again, as a copy, so nothing is lost.
  async function restore(id) {
    const { id: _, name, size, scannedAt, checklist, hasPdf, original, originalId, file, editSession, ...report } = found(store.get(id));
    return addVersion({ ...report, id, name, checklist, originalId, file }, await storedPdf(id), { ...report, made: 'restored' });
  }

  // A save from Darkline (darkline/bridge.js). `base` is the version it was made from, `session` the visit:
  // its saves replace each other, so saving often doesn't fill the history.
  async function saveEdited(fileId, url, req) {
    const session = url.searchParams.get('session') ?? '';
    const base = store.get(url.searchParams.get('base') ?? '');
    if (!base || base.file.id !== fileId) throw new HttpError(404, 'The version you’re editing was deleted. Save a copy to your computer instead.');
    if (!isSession(session)) throw new HttpError(400, 'Invalid session.');
    return limit(async () => {
      const { pdf } = await fromUpload(req);
      const report = await check(pdf, base.profile);
      const { repair } = base;
      const changes = repair && await afterEditing(repair, pdf);
      return replaceInSession(base, session, addVersion(base, pdf, { ...report, made: 'edit', editSession: session, ...(changes && { repair: changes }) }));
    });
  }

  const isSession = (value) => typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value);

  async function replaceInSession(base, session, adding) {
    const made = await adding;
    if (!session || base.editSession !== session) return made;
    store.remove(base.id);
    return store.get(made.id);
  }

  // The title and language may have changed in the editor; the forms must not put the old ones back.
  async function afterEditing(repair, pdf) {
    const note = 'Edited by hand in Darkline';
    const next = { ...repair, sameLook: false, changes: repair.changes.includes(note) ? repair.changes : [...repair.changes, note] };
    try {
      const { title, lang } = await callRepair(repairUrl, 'inspect', pdf);
      if (title) next.title = { ...repair.title, value: title, suggested: false };
      if (lang) next.lang = { ...repair.lang, value: lang, suggested: false };
    } catch { /* the earlier values stay */ }
    return next;
  }

  // Where on the pages the issues are: { issue: places in the order of its locations }, at most 50 each.
  // Without the repair service only the page numbers are known.
  async function placesOf(id) {
    const { issues } = found(store.get(id));
    const wanted = issues.flatMap((issue) => issue.locations.slice(0, 50).map((location) => ({ issue: issue.id, ...location })));
    let places = wanted.map(({ page }) => (page ? { page, box: null } : null));
    if (repairUrl && wanted.length) ({ places } = await callRepair(repairUrl, 'locate', await storedPdf(id), { routes: wanted.map(({ context }) => context) }, 120_000));
    const byIssue = Object.fromEntries(issues.map((issue) => [issue.id, []]));
    wanted.forEach(({ issue }, i) => byIssue[issue].push(places[i]));
    return { places: byIssue };
  }

  // What a person can correct in a PDF.
  async function inspect(id) {
    needRepair();
    const scan = found(store.get(id));
    const { file, ...items } = await callRepair(repairUrl, 'inspect', await storedPdf(id));
    return { scan, items };
  }

  // Slower than `inspect`, so the review screen asks for it separately.
  async function measure(id) {
    needRepair();
    found(store.get(id));
    const { file, ...measured } = await callRepair(repairUrl, 'measure', await storedPdf(id));
    return measured;
  }

  async function findWords(id, req) {
    needRepair();
    found(store.get(id));
    const { page, text } = await readJson(req) ?? {};
    if (!Number.isSafeInteger(page) || typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'Enter the words to look for.');
    const { found: words } = await callRepair(repairUrl, 'find', await storedPdf(id), { page, text });
    return { found: words };
  }

  async function saveChecklist(id, req) {
    found(store.get(id));
    const checklist = cleanChecklist(await readJson(req));
    if (!checklist) throw new HttpError(400, 'This isn’t a checklist.');
    store.saveChecklist(id, checklist);
    return { checklist };
  }

  // With `req`, the page is shown with other colours for some texts, before they are saved.
  async function sendPage(send, id, page, req) {
    needRepair();
    found(store.get(id));
    if (req) {
      const { colours } = await readJson(req) ?? {};
      if (!Array.isArray(colours)) throw new HttpError(400, 'Choose a colour.');
      return send(200, (await callRepair(repairUrl, 'page', await storedPdf(id), { page, colours })).file, 'image/jpeg');
    }
    const { file } = await callRepair(repairUrl, 'page', await storedPdf(id), { page });
    // Stored PDFs never change, and this makes going back to a page instant.
    send(200, file, 'image/jpeg', { 'Cache-Control': 'private, max-age=600' });
  }

  async function readJson(req) {
    try { return JSON.parse(await readBody(req, 4 * 1024 * 1024)); } catch (error) {
      if (error instanceof HttpError) throw error;
      return undefined;
    }
  }

  // Saves corrections by a person as a new version. The repair service checks everything but the title and language.
  async function correct(id, req) {
    const scan = found(store.get(id));
    const input = await readJson(req);
    if (!input || typeof input !== 'object') throw new HttpError(400, 'There is nothing to save.');
    // Without a title or language, those of the PDF stay as they are.
    const title = input.title === undefined ? undefined : typeof input.title === 'string' ? input.title.replace(/\p{Cc}/gu, ' ').trim() : '';
    if (title !== undefined && (!title || title.length > 500)) throw new HttpError(400, 'Enter a title of at most 500 characters.');
    // Corrections belong to a visit, like the saves in Darkline: see `saveEdited`.
    const session = input.session ?? null;
    if (session !== null && !isSession(session)) throw new HttpError(400, 'Invalid session.');
    if (input.lang !== undefined && (typeof input.lang !== 'string' || !/^[a-z]{2,3}(-[a-z\d]{2,8})*$/i.test(input.lang))) throw new HttpError(400, 'Choose a language.');
    const { images, links, newLinks, headings, lists, tables, moves, untagged, outline, colours, langs, phrases } = input;
    return saveRepair(scan, 'edit', { title, lang: input.lang, images, links, newLinks, headings, lists, tables, moves, untagged, outline, colours, langs, phrases }, (pdf, report, result) => replaceInSession(scan, session,
      addVersion(scan, pdf, { ...report, made: 'edit', repair: addChanges(scan, result, { title, lang: input.lang }), ...(session && { editSession: session }) })));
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
    const needsAdmin = /^\/admin(\/|$)/.test(pathname);
    if (needsAdmin && !auth.logins.admin) throw new HttpError(403, 'The admin page is off. Set ADMIN_USER and ADMIN_PASSWORD to use it.');
    const role = auth.role(req);
    if (needsAdmin ? role !== 'admin' : !role && !PUBLIC.has(pathname)) {
      throw new HttpError(401, needsAdmin ? 'Sign in as admin.' : 'You’re signed out. Open the home page in another tab, sign in, and try again here.');
    }
  }

  async function signIn(req) {
    let input;
    try { input = JSON.parse(await readBody(req, 16 * 1024)); } catch { /* reported below */ }
    if (typeof input?.user !== 'string' || typeof input.password !== 'string') throw new HttpError(400, 'Enter your user name and password.');
    const session = auth.signIn(req, input.user, input.password);
    if (session?.wait) throw new HttpError(429, 'Too many wrong passwords. Wait 15 minutes and try again.');
    if (!session) throw new HttpError(401, 'This user name or password isn’t right.');
    return session;
  }

  // The session cookie can come along with requests from other sites, so refuse changes from there.
  function refuseCrossSite(req) {
    const site = req.headers['sec-fetch-site'];
    if (req.method !== 'GET' && site && site !== 'same-origin') throw new HttpError(403, 'Requests from other sites aren’t allowed.');
  }

  function listScans(url) {
    const before = Number(url.searchParams.get('before') ?? Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(before)) throw new HttpError(400, 'Invalid page.');
    return store.list({ before });
  }

  function listFiles(url) {
    const words = url.searchParams.get('q');
    return words === null ? store.files.list(url.searchParams.get('folder')) : store.files.search(words);
  }

  // New names and places for files and folders. Deleting them is for the admin.
  async function changeFiles(kind, id, req) {
    const input = await readJson(req);
    if (!input || typeof input !== 'object') throw new HttpError(400, 'Enter a name.');
    if (!id) return store.files.addFolder(input.name, input.parent);
    return kind === 'folders' ? store.files.changeFolder(id, input) : store.files.changeFile(id, input);
  }

  function found(value) {
    if (!value) throw new HttpError(404, 'This scan doesn’t exist. It may have been deleted.');
    return value;
  }

  async function sendPdf(res, id, asDownload) {
    const pdf = store.pdf(id);
    if (!pdf) throw new HttpError(404, 'The PDF of this scan isn’t stored.');
    const file = await open(pdf.path);
    try {
      const { size } = await file.stat();
      res.writeHead(200, {
        ...HEADERS,
        // The browser's PDF viewer needs a looser policy; only this site may embed the file.
        'Content-Security-Policy': "frame-ancestors 'self'",
        'Content-Type': 'application/pdf',
        'Content-Length': size,
        'Content-Disposition': `${asDownload ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(pdf.name.toWellFormed()).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
      });
      await pipeline(file.createReadStream(), res);
    } catch (error) {
      if (!res.headersSent) throw error;
      res.destroy(); // usually a closed viewer
    } finally {
      await file.close();
    }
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
      try {
        authorise(req, url.pathname);
      } catch (error) {
        // A page leads to the login, and from there back to that page.
        const isPage = req.method === 'GET' && STATIC[url.pathname]?.[0].endsWith('.html');
        if (error.status !== 401 || !isPage) throw error;
        return send(302, '', undefined, { Location: `/?next=${encodeURIComponent(url.pathname + url.search)}#login` });
      }
      refuseCrossSite(req);
      if (route === 'GET /api/session') return send(200, { role: auth.role(req), logins: auth.logins });
      if (route === 'POST /api/login') {
        const { role, cookie } = await signIn(req);
        return send(200, { role }, undefined, { 'Set-Cookie': cookie });
      }
      if (route === 'POST /api/logout') return send(200, {}, undefined, { 'Set-Cookie': auth.signOut(req) });
      if (route === 'POST /api/validate') return send(200, await validate(req, res, url, fromUpload));
      if (route === 'POST /api/validate-url') return send(200, await validate(req, res, url, fromUrl));
      if (route === 'GET /api/scans') return send(200, listScans(url));
      if (route === 'DELETE /admin/api/scans') return send(200, { deleted: store.removeAll() });
      if (route === 'GET /api/files') return send(200, listFiles(url));
      if (route === 'POST /api/folders') return send(200, await changeFiles('folders', null, req));
      const [, asAdmin, kind, itemId] = /^(\/admin)?\/api\/(files|folders)\/([0-9a-f-]{36})$/.exec(url.pathname) ?? [];
      if (itemId && !asAdmin && kind === 'files' && req.method === 'GET') return send(200, store.files.open(itemId));
      if (itemId && !asAdmin && req.method === 'PATCH') return send(200, await changeFiles(kind, itemId, req));
      if (itemId && asAdmin && req.method === 'DELETE') {
        return send(200, { deleted: kind === 'folders' ? store.files.removeFolder(itemId) : found(store.removeFile(itemId)) });
      }
      const [, placedId] = /^\/api\/scans\/([0-9a-f-]{36})\/places$/.exec(url.pathname) ?? [];
      if (placedId && req.method === 'GET') return send(200, await placesOf(placedId));
      const [, editedId] = /^\/api\/files\/([0-9a-f-]{36})\/pdf$/.exec(url.pathname) ?? [];
      if (editedId && req.method === 'PUT') return send(200, await saveEdited(editedId, url, req));
      if (req.method === 'GET' && url.pathname.startsWith('/darkline/') && await sendDarkline(url.pathname.slice('/darkline/'.length), req, res)) return;
      const [, pdfId] = /^\/api\/scans\/([0-9a-f-]{36})\/pdf$/.exec(url.pathname) ?? [];
      if (pdfId && req.method === 'GET') return await sendPdf(res, pdfId, url.searchParams.has('download'));
      const [, scanId, action] = /^\/api\/scans\/([0-9a-f-]{36})\/(rescan|restore|repair|edits)$/.exec(url.pathname) ?? [];
      if (scanId && req.method === 'POST') {
        if (action === 'rescan') return send(200, await rescan(scanId, url));
        if (action === 'restore') return send(200, await restore(scanId));
        return send(200, action === 'repair' ? await repair(scanId) : await correct(scanId, req));
      }
      const [, area, id] = /^(\/admin)?\/api\/scans\/([0-9a-f-]{36})$/.exec(url.pathname) ?? [];
      if (id && !area && req.method === 'GET') return send(200, found(store.get(id)));
      if (id && area && req.method === 'DELETE') return send(200, { deleted: found(store.remove(id)) });
      const [, reviewId, part, page] = /^\/api\/scans\/([0-9a-f-]{36})\/(review|measure|find|checklist|pages\/(\d{1,6}))$/.exec(url.pathname) ?? [];
      if (page && ['GET', 'POST'].includes(req.method)) return await sendPage(send, reviewId, Number(page), req.method === 'POST' ? req : null);
      if (part === 'review' && req.method === 'GET') return send(200, await inspect(reviewId));
      if (part === 'measure' && req.method === 'GET') return send(200, await measure(reviewId), undefined, { 'Cache-Control': 'private, max-age=600' });
      if (part === 'find' && req.method === 'POST') return send(200, await findWords(reviewId, req));
      if (part === 'checklist' && req.method === 'PUT') return send(200, await saveChecklist(reviewId, req));
      if (route === 'GET /review') { // an address from before everything was in one place
        const scan = store.get(url.searchParams.get('id') ?? '');
        return send(302, '', undefined, { Location: scan ? `/edit?file=${scan.file.id}` : '/files' });
      }
      if (route === 'GET /api/guide') return send(200, GUIDE);
      if (route === 'GET /api/config') return send(200, { maxFileMb, concurrency, profiles: PROFILES, repair: Boolean(repairUrl), darkline: hasDarkline, criteria: CRITERIA, automatic: AUTOMATIC });
      if (req.method === 'GET' && Object.hasOwn(STATIC, url.pathname)) {
        const [file, type] = STATIC[url.pathname];
        return send(200, await readFile(new URL(`./public/${file}`, import.meta.url)), type);
      }
      throw new HttpError(404, 'Not found.');
    } catch (error) {
      const status = error instanceof HttpError || error instanceof FileError ? error.status : error instanceof ReportError || error instanceof DownloadError || error instanceof RepairError ? 422 : 500;
      if (status === 500 && !res.destroyed) console.error(error);
      const message = status === 500 ? 'Something went wrong while checking this file.' : error.message;
      // Close when the upload wasn't fully read, so the rest isn't parsed as a new request.
      send(status, { error: message }, undefined, {
        ...(req.complete ? {} : { Connection: 'close' }),
      });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 3000);
  const dataDir = process.env.DATA_DIR ?? fileURLToPath(new URL('./data', import.meta.url));
  const store = createStore(dataDir);
  const server = createServer({
    store,
    verapdfUrl: process.env.VERAPDF_URL ?? 'http://localhost:8080',
    repairUrl: process.env.REPAIR_URL,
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
