// Darkline next to the issues that veraPDF finds. Every save is scanned, and the list follows.
import { api, el, plural, renderIssue, resultBadge, summarise } from './shared.js';

const $ = (id) => document.getElementById(id);
const id = new URLSearchParams(location.search).get('file') ?? '';
let started; // the result this visit began with
let dirty = false;
const say = (text, wrong = false) => { $('status').textContent = text; $('status').className = wrong ? 'error' : ''; };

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
      node.open = open.has(issue.id);
      return node;
    }),
    el('div', { className: 'actions' },
      el('a', { href: `/scan?id=${scan.id}`, textContent: 'Full result' }),
      scan.repair ? el('a', { href: `/review?id=${scan.id}`, textContent: 'Review and fix' }) : null),
  );
}

addEventListener('message', ({ origin, source, data }) => {
  if (origin !== location.origin || source !== $('editor').contentWindow || !data?.darkline) return;
  if (data.darkline === 'dirty') {
    dirty = data.dirty;
    if (dirty) say('Not saved yet. The issues are from before your changes.');
  }
  if (data.darkline === 'saving') say('Saving and scanning…');
  if (data.darkline === 'failed') say(data.message, true);
  if (data.darkline === 'saved') {
    show(data.scan);
    say(`Saved. ${summarise(data.scan)}.`);
    // Darkline itself needs a moment to notice; what is still unsaved then was changed during the save.
    setTimeout(() => { if (dirty) say('Saved, but there are newer changes to save.'); }, 1500);
  }
});

try {
  const [file, config] = await Promise.all([api(`/api/files/${encodeURIComponent(id)}`), api('/api/config')]);
  $('name').textContent = file.name;
  document.title = `Edit ${file.name} – PDF accessibility checker`;
  if (file.folderId) $('back').href = `/files?folder=${file.folderId}`;
  show(await api(`/api/scans/${file.scanId}`));
  if (!config.darkline) throw new Error('Darkline isn’t installed on this server.');
  // Darkline's welcome note says that files never leave this device. Here they are saved on the server, as the
  // text next to it explains, so the note is marked as read.
  try { localStorage.setItem('reader-app:/darkline/:notice:v1', '1'); } catch { /* then it shows once */ }
  $('editor').src = `/darkline/?file=${file.id}`;
  say('');
} catch (error) {
  $('editor').hidden = true;
  say(error.message, true);
}
