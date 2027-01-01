// Darkline next to the issues that veraPDF finds and the tags of the PDF. Every save is scanned, and both follow.
import { api, el, plural, renderIssue, resultBadge, summarise } from './shared.js';
import { createTags } from './tags.js';

const $ = (id) => document.getElementById(id);
const id = new URLSearchParams(location.search).get('file') ?? '';
const session = crypto.randomUUID(); // everything saved in this visit together makes one version
let started; // the result this visit began with
let dirty = false;
let saving = null; // who waits for Darkline to save
let opened = null; // who waits for Darkline to open the file
const say = (text, wrong = false) => { $('status').textContent = text; $('status').className = wrong ? 'error' : ''; };
const post = (type, data = {}) => $('editor').contentWindow?.postMessage({ darkline: type, ...data }, location.origin);

const tags = createTags({ root: $('tags'), post, saveFirst, replace, say, session });

// The places of an issue get a button that shows them in Darkline, and one to solve it if that can be done here.
async function addPlaces(scan, issue, node) {
  const rows = [...node.querySelectorAll('li')];
  if (!rows.length || node.dataset.placed) return;
  node.dataset.placed = 'yes';
  const status = el('p', { className: 'muted', role: 'status', textContent: 'Looking up the places…' });
  node.querySelector('ul').before(status);
  try {
    const { places } = await api(`/api/scans/${scan.id}/places?issue=${encodeURIComponent(issue.id)}`);
    rows.forEach((row, i) => {
      const place = places[i];
      if (!place) return;
      const button = el('button', { type: 'button', className: 'quiet', textContent: place.box ? `Show on page ${place.page}` : `Go to page ${place.page}` });
      button.addEventListener('click', () => {
        for (const other of $('report').querySelectorAll('li[aria-current]')) other.removeAttribute('aria-current');
        row.setAttribute('aria-current', 'true');
        post('show', { page: place.page, box: place.box });
      });
      const fix = tags.canFix(issue, place) && el('button', { type: 'button', className: 'quiet', textContent: 'Fix' });
      if (fix) {
        fix.setAttribute('aria-label', `Fix: ${issue.title}, page ${place.page}`);
        fix.addEventListener('click', () => {
          choose('tags');
          tags.fix(place);
        });
      }
      row.prepend(el('div', { className: 'choice' }, button, fix || ''));
    });
    if (places.some(Boolean)) status.remove();
    else status.textContent = 'This is about the whole file, so there is no place to show.';
  } catch (error) {
    delete node.dataset.placed; // opening it again is another try
    status.remove();
    say(`The places couldn’t be looked up. ${error.message}`, true);
  }
}

function show(scan) {
  started ??= scan;
  const open = new Set([...$('report').querySelectorAll('details[open]')].map((node) => node.dataset.issue));
  $('report').replaceChildren(
    resultBadge(scan.passed),
    el('p', { className: 'summary', textContent: summarise(scan) }),
    el('p', { className: 'muted', textContent: `${scan.profileLabel}${started === scan ? '' : ` · was ${plural(started.failedRules, 'issue', 'issues')} in ${plural(started.failedChecks, 'place', 'places')} when you started`}` }),
    ...scan.issues.map((issue) => {
      const node = renderIssue(issue);
      node.dataset.issue = issue.id;
      node.addEventListener('toggle', () => { if (node.open) addPlaces(scan, issue, node); });
      node.open = open.has(issue.id);
      return node;
    }),
    el('div', { className: 'actions' },
      el('a', { href: `/scan?id=${scan.id}`, textContent: 'Full result' }),
      scan.repair ? el('a', { href: `/review?id=${scan.id}`, textContent: 'Review and fix' }) : null),
  );
  $('show-issues').textContent = `Issues (${scan.failedRules})`;
  tags.load(scan);
}

function choose(name) {
  for (const other of ['issues', 'tags']) {
    $(`show-${other}`).setAttribute('aria-pressed', String(other === name));
    $(other).hidden = other !== name;
  }
}
$('show-issues').addEventListener('click', () => { choose('issues'); tags.close(); });
$('show-tags').addEventListener('click', () => { choose('tags'); tags.open(); });

// ---- Darkline ----

// Resolves when nothing is left to save in Darkline.
function saveFirst() {
  if (!dirty) return Promise.resolve();
  const tooLate = new Error('Save your changes in Darkline first, with Ctrl+S (⌘S on a Mac), and try again.');
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => saving?.reject(tooLate), 4000);
    saving = {
      began: () => clearTimeout(timer),
      resolve: () => { saving = null; resolve(); },
      reject: (error) => { clearTimeout(timer); saving = null; reject(error); },
    };
    post('save');
  });
}

// Opens the file's newest version in Darkline, at the same page.
async function replace(scan, page) {
  $('editor').inert = true; // what someone types now would be lost
  try {
    await openEditor();
    show(scan);
    if (page > 1) post('show', { page, box: null });
    say(`Done. ${summarise(scan)}.`);
  } finally {
    $('editor').inert = false;
  }
}

function openEditor() {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => opened?.reject(new Error('Darkline takes long to open the PDF. Reload the page if it stays empty.')), 30_000);
    const settle = (finish) => (value) => { clearTimeout(timer); opened = null; finish(value); };
    opened = { resolve: settle(resolve), reject: settle(reject) };
    dirty = false;
    $('editor').src = `/darkline/?file=${id}&session=${session}&open=${Date.now()}`;
  });
}

addEventListener('message', ({ origin, source, data }) => {
  if (origin !== location.origin || source !== $('editor').contentWindow || !data?.darkline) return;
  if (data.darkline === 'ready') {
    opened?.resolve();
    tags.sendNames();
  }
  if (data.darkline === 'page') tags.turnTo(data.page);
  if (data.darkline === 'picked') tags.picked(data.key);
  if (data.darkline === 'dirty') {
    dirty = data.dirty;
    if (dirty) say('Not saved yet. The issues and tags are from before your changes.');
  }
  if (data.darkline === 'shown' && !data.found) say(`Page ${data.page} couldn’t be shown. Leave reading mode in Darkline and try again.`, true);
  if (data.darkline === 'saving') {
    saving?.began();
    say('Saving and scanning…');
  }
  if (data.darkline === 'failed') {
    say(data.message, true);
    saving?.reject(new Error(data.message));
    opened?.reject(new Error(data.message));
  }
  if (data.darkline === 'saved') {
    show(data.scan);
    say(`Saved. ${summarise(data.scan)}.`);
    saving?.resolve();
    // Darkline itself needs a moment to notice; what is still unsaved then was changed during the save.
    setTimeout(() => { if (dirty && !tags.isBusy()) say('Saved, but there are newer changes to save.'); }, 1500);
  }
});

addEventListener('beforeunload', (event) => { if (tags.pending() || tags.isBusy()) event.preventDefault(); });

try {
  const [file, config] = await Promise.all([api(`/api/files/${encodeURIComponent(id)}`), api('/api/config')]);
  $('name').textContent = file.name;
  document.title = `Edit ${file.name} – PDF accessibility checker`;
  if (file.folderId) $('back').href = `/files?folder=${file.folderId}`;
  show(await api(`/api/scans/${file.scanId}`));
  if (!config.darkline) throw new Error('Darkline isn’t installed on this server.');
  $('tabs').hidden = !config.repair; // the tags are read and changed by the repair service
  // Darkline's welcome note says that files never leave this device. Here they are saved on the server, as the
  // text next to it explains, so the note is marked as read.
  try { localStorage.setItem('reader-app:/darkline/:notice:v1', '1'); } catch { /* then it shows once */ }
  openEditor().catch((error) => say(error.message, true));
  say('');
} catch (error) {
  $('editor').hidden = true;
  say(error.message, true);
}
