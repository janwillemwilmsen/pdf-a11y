// The workspace of one PDF: Darkline shows and edits it, and next to it are the issues that veraPDF finds,
// the content with its tags, and the checks that need a person. Every change is scanned again straight away.
import { api, el, formatDate, plural, summarise } from './shared.js';
import { createContent } from './content.js';
import { createIssues } from './issues.js';
import { createModel } from './model.js';
import { PLACES } from './tagging.js';
import { createWcagPanels } from './wcag.js';

const $ = (id) => document.getElementById(id);
const query = new URLSearchParams(location.search);
const id = query.get('file') ?? '';
const session = crypto.randomUUID(); // everything changed by hand in this visit together makes one version
let version = query.get('version'); // an older version, until something is changed
let config, scan, issues, content, wcag;
let part = 'issues', check = PLACES.checks[0], page = 1;
let dirty = false, busy = false;
let saving = null; // who waits for Darkline to save
let opened = null; // who waits for Darkline to open the file

const say = (text, wrong = false) => { $('status').textContent = text; $('status').className = wrong ? 'error' : ''; };
const post = (type, data = {}) => $('editor').contentWindow?.postMessage({ darkline: type, ...data }, location.origin);
const show = (number, boxes) => post('show', { page: number, boxes: boxes?.length ? boxes : null });

const model = createModel(() => changed());
model.changed = () => changed();

// ---- What can be chosen ----

function changed() {
  const total = model.count();
  $('apply-bar').hidden = !total;
  $('apply').textContent = `Apply ${plural(total, 'change', 'changes')}`;
  content.counts();
  counts();
  sendNames();
}

function counts() {
  const label = (name, text, count) => { document.querySelector(`[data-part=${name}]`).textContent = count ? `${text} (${count})` : text; };
  label('issues', 'Issues', scan.failedRules);
  label('content', 'Content', 0);
  label('checks', 'Other checks', 0);
  for (const button of $('checks').querySelectorAll('[data-check]')) {
    const left = wcag ? wcag.panels[button.dataset.check][1]() : 0;
    button.textContent = left ? `${button.dataset.check} (${left})` : button.dataset.check;
    button.setAttribute('aria-pressed', String(button.dataset.check === check));
  }
}

const checksBody = el('div', { className: 'tasks' });
function drawChecks() {
  post('preview');
  checksBody.replaceChildren(...(wcag ? [el('h2', { textContent: check }), ...wcag.panels[check][0]()] : [el('p', { className: model.problem ? 'error' : 'muted', textContent: model.problem || 'Reading the PDF…' })]));
  counts();
}

// What is drawn over the page belongs to the part that is open.
function sendNames() {
  if (part === 'issues') issues.sendMarks();
  else if (part === 'content') content.sendNames();
  else post('names', { page, names: [] });
}

function choose(name) {
  part = name;
  for (const button of document.querySelectorAll('[data-part]')) {
    button.setAttribute('aria-pressed', String(button.dataset.part === name));
    $(button.dataset.part).hidden = button.dataset.part !== name;
  }
  if (name === 'content') content.draw();
  if (name === 'checks') { drawChecks(); wcag?.measure(); } else post('preview');
  sendNames();
}

// Opens a part by its name in PLACES, for an issue at its place.
function goTo(name, place) {
  if (PLACES.checks.includes(name)) {
    check = name;
    choose('checks');
    $('checks').querySelector('[aria-pressed=true]')?.focus();
  } else {
    choose('content');
    if (!model.items) model.ready.then(() => goTo(name, place));
    else if (!content.fix(name, place)) say('This place has no tag of its own. Look for it under This page.');
    else if (!place) $('content').querySelector('[aria-pressed=true]')?.focus();
  }
}

// The page with the new colours that were chosen, over the page itself.
async function previewColours() {
  const shown = page, colours = wcag.colours();
  if (!colours.length) return post('preview');
  try {
    const response = await fetch(`/api/scans/${scan.id}/pages/${shown}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ colours }) });
    if (!response.ok) throw new Error((await response.json()).error);
    const reader = new FileReader();
    reader.readAsDataURL(await response.blob());
    await new Promise((resolve) => { reader.onload = resolve; });
    if (shown === page && part === 'checks') post('preview', { page: shown, picture: reader.result });
  } catch (error) {
    say(`The new colours can’t be shown. ${error.message}`, true);
  }
}

function makeChecks() {
  wcag = createWcagPanels({
    model, show, say, changed, criteria: config.criteria, currentPage: () => page, facts: content.facts, reload: previewColours, openTab: (name) => goTo(name),
  });
}

// ---- Versions ----

const MADE = { auto: 'Fixed automatically', edit: 'Changed by hand', scan: 'Scanned again', restored: 'Older version put back' };
function drawVersions() {
  const { versions, current } = scan.file;
  $('versions').querySelector('summary').textContent = `Versions (${versions.length})`;
  $('version-list').replaceChildren(
    el('p', { className: 'muted', textContent: 'All versions of this file. Changes never overwrite the PDF as it was uploaded.' }),
    el('ul', {}, ...versions.map((one, i) => el('li', {},
      one.id === scan.id ? el('strong', { textContent: 'Shown now: ' }) : '',
      el('a', { href: one.id === current ? `/edit?file=${id}` : `/edit?file=${id}&version=${one.id}`, textContent: MADE[one.made] ?? (one.originalId ? 'Changed' : i === versions.length - 1 ? 'As uploaded' : 'Scanned again') }),
      one.id === current ? ' (current)' : '', el('span', { className: 'muted' }, formatDate(one.scannedAt), `, ${plural(one.failedRules, 'issue', 'issues')}, ${one.profileLabel.split(' (')[0]}`)))));
}

// ---- Another version is open ----

function load(next) {
  scan = next;
  wcag = null;
  content.reset();
  drawVersions();
  $('report').href = `/scan?id=${scan.id}`;
  $('download').href = `/api/scans/${scan.id}/pdf?download`;
  const reading = model.load(scan);
  const redraw = () => {
    issues.draw();
    if (part === 'content') content.draw();
    if (part === 'checks') drawChecks();
    counts();
    sendNames();
  };
  redraw();
  return reading.then((lost) => {
    if (model.scan !== next) return;
    if (model.items) makeChecks();
    changed();
    redraw();
    if (part === 'checks') wcag?.measure();
    if (lost) say(`${plural(lost, 'choice', 'choices')} couldn’t be kept, because that part changed. Please choose again.`, true);
  });
}

// Opens a changed version in Darkline, at the same page.
async function replace(next) {
  version = null;
  history.replaceState(null, '', `/edit?file=${id}`); // reloading shows the new version
  try { await openEditor(); } finally { load(next); }
  if (page > 1) post('show', { page, boxes: null });
  say(`Done. ${summarise(next)}.`);
}

// Runs something that changes the PDF, one at a time and after saving in Darkline.
async function work(text, action) {
  if (busy) return;
  busy = true;
  document.body.classList.add('busy');
  for (const node of [$('editor'), document.querySelector('.parts'), $('apply-bar')]) node.inert = true; // what someone does now would be lost
  try {
    await saveFirst();
    say(text);
    await action();
  } catch (error) {
    say(error.message, true);
  } finally {
    busy = false;
    document.body.classList.remove('busy');
    for (const node of [$('editor'), document.querySelector('.parts'), $('apply-bar')]) node.inert = false;
  }
}

const send = (path, body) => api(`/api/scans/${scan.id}/${path}`, { method: 'POST', ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
function waitForChoices() {
  if (!model.count()) return true;
  say('Apply or undo your changes first.', true);
  $('apply').focus();
  return false;
}
const fixAll = () => waitForChoices() && work('Fixing and scanning. This can take a few minutes…', async () => replace(await send('repair')));
const rescan = (standard) => waitForChoices() && work('Scanning…', async () => replace(await send(`rescan?profile=${standard}`)));
const restore = () => waitForChoices() && work('Putting this version back…', async () => replace(await send('restore')));

$('apply').addEventListener('click', () => work('Applying and scanning…', async () => {
  await model.ready; // saving in Darkline made a new version, with its own content
  if (!model.items) throw new Error(model.problem);
  if (!model.count()) throw new Error('None of the changes fit the edited PDF. Please choose again.');
  if (wcag.problem()) throw new Error(wcag.problem());
  await wcag.finish();
  const made = await send('edits', { ...model.payload(), colours: wcag.colours(), session });
  model.forget(); // the choices are in the PDF now
  await replace(made);
  $('status').tabIndex = -1;
  $('status').focus();
}));
$('undo').addEventListener('click', () => {
  model.undo();
  makeChecks();
  choose(part);
  say('Your changes are undone.');
  document.querySelector(`[data-part=${part}]`).focus();
});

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

function openEditor() {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => opened?.reject(new Error('Darkline takes long to open the PDF. Reload the page if it stays empty.')), 30_000);
    const settle = (finish) => (value) => { clearTimeout(timer); opened = null; finish(value); };
    opened = { resolve: settle(resolve), reject: settle(reject) };
    dirty = false;
    $('editor').src = `/darkline/?file=${id}&session=${session}&open=${Date.now()}${version ? `&version=${version}` : ''}`;
  });
}

addEventListener('message', ({ origin, source, data }) => {
  if (origin !== location.origin || source !== $('editor').contentWindow || !data?.darkline) return;
  if (data.darkline === 'ready') {
    opened?.resolve();
    sendNames();
  }
  if (data.darkline === 'page' && data.page !== page) { // a person scrolled to another page
    page = data.page;
    if (part === 'content') content.turned();
    sendNames();
    if (part === 'checks' && wcag && check === 'Contrast') previewColours();
  }
  if (data.darkline === 'picked') {
    if (data.key.startsWith('issue:')) issues.picked(data.key);
    else content.picked(data.key);
  }
  if (data.darkline === 'dirty') {
    dirty = data.dirty;
    if (dirty) say('Not saved yet. Save with Ctrl+S to scan your changes.');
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
    version = null;
    history.replaceState(null, '', `/edit?file=${id}`);
    load(data.scan);
    say(`Saved. ${summarise(data.scan)}.`);
    saving?.resolve();
    // Darkline itself needs a moment to notice; what is still unsaved then was changed during the save.
    setTimeout(() => { if (dirty && !busy) say('Saved, but there are newer changes to save.'); }, 1500);
  }
});

addEventListener('beforeunload', (event) => { if (busy || model.count()) event.preventDefault(); });
document.addEventListener('click', (event) => { if (!$('versions').contains(event.target)) $('versions').open = false; });
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !$('versions').open) return;
  $('versions').open = false;
  $('versions').querySelector('summary').focus();
});

try {
  const file = await api(`/api/files/${encodeURIComponent(id)}`);
  config = await api('/api/config');
  const first = await api(`/api/scans/${encodeURIComponent(version ?? file.scanId)}`);
  if (first.file.id !== id) throw new Error('This version belongs to another file.');
  $('name').textContent = file.name;
  document.title = `${file.name} – PDF accessibility checker`;
  if (file.folderId) $('back').href = `/files?folder=${file.folderId}`;
  if (!config.darkline) throw new Error('Darkline isn’t installed on this server, so the PDF can’t be shown here.');
  if (!first.hasPdf) throw new Error('The PDF of this scan isn’t stored, so there is only a report. See History.');

  model.scan = first;
  content = createContent({ root: $('content'), model, post, say, page: { current: () => page, turn: (next) => { page = next; } }, showIssue: (issue, i) => { choose('issues'); issues.reveal(issue, i); } });
  issues = createIssues({ root: $('issues'), model, config, post, currentPage: () => page, describe: content.describe, fixAll, goTo, rescan, restore });
  $('checks').append(el('p', { className: 'muted', textContent: 'What veraPDF doesn’t check, but people need.' }),
    el('div', { className: 'tabs', role: 'group', ariaLabel: 'What to check' }, ...PLACES.checks.map((name) => {
      const button = el('button', { type: 'button', className: 'quiet', textContent: name });
      button.dataset.check = name;
      button.addEventListener('click', () => { check = name; drawChecks(); wcag?.measure(); });
      return button;
    })), checksBody);
  for (const button of document.querySelectorAll('[data-part]')) button.addEventListener('click', () => choose(button.dataset.part));
  $('main-tabs').hidden = !config.repair; // content is read and changed by the repair service
  $('tools').hidden = false;
  say('');
  load(first);
  // Darkline's welcome note says that files never leave this device. Here they are saved on the server,
  // so the note is marked as read.
  try { localStorage.setItem('reader-app:/darkline/:notice:v1', '1'); } catch { /* then it shows once */ }
  openEditor().catch((error) => say(error.message, true));
} catch (error) {
  document.querySelector('main').hidden = true;
  say(error.message, true);
}
