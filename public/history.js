// Used by both /history and /admin; the admin page adds the delete buttons.
import { api, el, formatDate, plural, resultBadge } from './shared.js';

const $ = (id) => document.getElementById(id);
const admin = 'admin' in document.body.dataset;
const rows = $('rows');
let total = 0;
let last; // seq of the oldest scan shown

function refresh(message = '') {
  const count = total ? `${plural(total, 'scan', 'scans')}.` : 'No scans yet.';
  $('status').textContent = [message, count].filter(Boolean).join(' ');
  $('table').hidden = !total;
  $('more').hidden = rows.childElementCount >= total;
  if (admin) $('delete-all').hidden = !total;
}

function renderRow(scan) {
  const row = el('tr', {},
    el('th', { scope: 'row' }, el('a', { href: `/scan?id=${scan.id}`, textContent: scan.name }),
      scan.originalId ? el('span', { className: 'issue-count', textContent: 'Repaired version, needs review' }) : null),
    el('td', {}, formatDate(scan.scannedAt)),
    el('td', {}, resultBadge(scan.passed), scan.passed ? null : el('span', { className: 'issue-count', textContent: plural(scan.failedRules, 'issue', 'issues') })),
    el('td', { textContent: scan.profileLabel }),
  );
  if (admin) {
    const button = el('button', { type: 'button', className: 'quiet danger', textContent: 'Delete' });
    button.setAttribute('aria-label', `Delete ${scan.name}, scanned ${formatDate(scan.scannedAt).textContent}`);
    button.addEventListener('click', () => confirmDelete(`Delete the scan of “${scan.name}”, including the PDF?`, async () => {
      await api(`/admin/api/scans/${scan.id}`, { method: 'DELETE' });
      const next = row.nextElementSibling ?? row.previousElementSibling;
      row.remove();
      total--;
      // With older scans still on the server, don't leave an empty table behind.
      if (!rows.childElementCount && total) await load();
      refresh('Scan deleted.');
      (next?.querySelector('button') ?? $('title')).focus();
    }));
    row.append(el('td', {}, button));
  }
  return row;
}

async function load() {
  const data = await api(`/api/scans${last ? `?before=${last}` : ''}`);
  total = data.total;
  last = data.scans.at(-1)?.seq ?? last;
  rows.append(...data.scans.map(renderRow));
  return data.scans.length;
}

function confirmDelete(text, action) {
  $('confirm-text').textContent = text;
  $('confirm-yes').onclick = async () => {
    $('confirm').close();
    try {
      await action();
    } catch (error) {
      $('status').textContent = error.message;
    }
  };
  $('confirm').showModal();
}

$('more').addEventListener('click', async () => {
  const shown = rows.childElementCount;
  try {
    const added = await load();
    refresh();
    if (added) rows.children[shown].querySelector('a').focus();
  } catch (error) {
    $('status').textContent = error.message;
  }
});

if (admin) {
  $('confirm-no').addEventListener('click', () => $('confirm').close());
  $('delete-all').addEventListener('click', () => confirmDelete(`Delete all ${plural(total, 'scan', 'scans')}, including the PDFs?`, async () => {
    await api('/admin/api/scans', { method: 'DELETE' });
    rows.replaceChildren();
    total = 0;
    last = undefined;
    refresh('All scans deleted.');
    $('title').focus();
  }));
}

try {
  await load();
  refresh();
} catch (error) {
  $('status').textContent = error.message;
}
