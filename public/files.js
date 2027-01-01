// The explorer: folders with PDFs. A file opens its newest version; repairing and scanning again add versions to it.
import { api, el, formatDate, formatSize, openPdf, plural, resultBadge, runAction } from './shared.js';

const $ = (id) => document.getElementById(id);
const query = new URLSearchParams(location.search);
const here = query.get('folder'); // null is the top
const words = query.get('q');
const folderUrl = (id) => (id ? `/files?folder=${id}` : '/files');
const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

let data, config = { maxFileMb: 100, concurrency: 2 }, admin = false;
const selected = new Set(); // keys of rows, see `keyOf`
const keyOf = (item) => `${item.kind}:${item.id}`;
let items = [];
const chosen = () => items.filter((item) => selected.has(keyOf(item)));

// ---- What is shown ----

async function load(message = '') {
  data = await api(words === null ? `/api/files${here ? `?folder=${here}` : ''}` : `/api/files?q=${encodeURIComponent(words)}`);
  items = [...data.folders.map((folder) => ({ kind: 'folders', ...folder })), ...data.files.map((file) => ({ kind: 'files', ...file }))];
  for (const key of selected) if (!items.some((item) => keyOf(item) === key)) selected.delete(key);
  const title = words === null ? data.path.at(-1).name : `Search: ${words}`;
  $('title').textContent = title;
  document.title = `${title} – PDF accessibility checker`;
  $('path').replaceChildren(...(words === null ? data.path.slice(0, -1) : [{ id: null, name: 'Files' }])
    .map((step) => el('li', {}, droppable(el('a', { href: folderUrl(step.id), textContent: step.name }), step.id))));
  renderTree();
  renderRows();
  say(message);
}

function say(message = '') {
  const count = words !== null
    ? `${plural(data.total, 'file', 'files')} found.${data.total > data.files.length ? ` The first ${data.files.length} are shown.` : ''}`
    : items.length ? `${plural(data.folders.length, 'folder', 'folders')}, ${plural(data.files.length, 'file', 'files')}.` : 'This folder is empty.';
  $('status').textContent = [message, count].filter(Boolean).join(' ');
}

const byName = (a, b) => a.name.localeCompare(b.name, 'en', { numeric: true, sensitivity: 'base' });

function renderTree() {
  const branch = (parent) => {
    const folders = data.tree.filter((folder) => folder.parentId === parent).sort(byName);
    return folders.length ? el('ul', {}, ...folders.map((folder) => el('li', {}, treeLink(folder), branch(folder.id)))) : null;
  };
  $('tree').replaceChildren(el('ul', {}, el('li', {}, treeLink({ id: null, name: 'Files' }), branch(null))));
}

function treeLink({ id, name }) {
  const link = el('a', { href: folderUrl(id), textContent: name });
  if (id === here && words === null) link.setAttribute('aria-current', 'page');
  return droppable(link, id);
}

const SORTS = {
  name: byName,
  newest: (a, b) => b.scannedAt.localeCompare(a.scannedAt),
  issues: (a, b) => b.failedRules - a.failedRules || byName(a, b),
};

function renderRows() {
  const folders = items.filter((item) => item.kind === 'folders').sort(byName);
  const files = items.filter((item) => item.kind === 'files').sort(SORTS[$('sort').value]);
  $('rows').replaceChildren(...[...folders, ...files].map(renderRow));
  $('table').hidden = !items.length;
  renderSelection();
}

function renderRow(item) {
  const key = keyOf(item);
  const box = el('input', { type: 'checkbox', checked: selected.has(key) });
  box.setAttribute('aria-label', `Select ${item.name}`);
  box.dataset.key = key;
  box.addEventListener('change', () => {
    if (box.checked) selected.add(key); else selected.delete(key);
    renderSelection();
  });
  const isFolder = item.kind === 'folders';
  // A file opens in Darkline, and its result has a link of its own.
  const inDarkline = !isFolder && config.darkline && item.hasPdf;
  const result = `/scan?id=${item.scanId}`;
  const link = el('a', { href: isFolder ? folderUrl(item.id) : inDarkline ? `/edit?file=${item.id}` : result, textContent: item.name, className: isFolder ? 'folder' : 'file' });
  link.dataset.name = key;
  const row = el('tr', { draggable: true },
    el('td', {}, box),
    el('th', { scope: 'row' }, isFolder ? el('span', { className: 'visually-hidden', textContent: 'Folder ' }) : null, link,
      item.path ? el('span', { className: 'issue-count', textContent: `In ${item.path.map((step) => step.name).join(' / ')}` }) : null),
  );
  if (isFolder) {
    const inside = [item.folders && plural(item.folders, 'folder', 'folders'), item.files && plural(item.files, 'file', 'files')].filter(Boolean).join(', ');
    row.append(el('td', { colSpan: 4, className: 'muted', textContent: inside || 'Empty' }));
    droppable(row, item.id);
  } else {
    const next = el('td');
    if (config.repair && item.hasPdf) {
      if (item.repaired) next.append(labelled(el('a', { href: `/review?id=${item.scanId}`, textContent: 'Review and fix' }), item));
      else {
        const button = labelled(el('button', { type: 'button', className: 'quiet', textContent: item.passed ? 'Check WCAG' : 'Repair' }), item);
        button.addEventListener('click', () => repair(button, item));
        next.append(button);
      }
    }
    row.append(
      el('td', {}, inDarkline ? el('a', { href: result, className: 'result-link', ariaLabel: `${item.passed ? 'Passed' : 'Issues found'}, result of ${item.name}` }, resultBadge(item.passed)) : resultBadge(item.passed), el('span', { className: 'issue-count', textContent: [
        item.passed ? '' : plural(item.failedRules, 'issue', 'issues'), item.repaired ? 'repaired' : ''].filter(Boolean).join(', ') })),
      el('td', {}, formatDate(item.scannedAt), el('span', { className: 'issue-count', textContent: item.scans > 1 ? `${item.scans} versions` : '' })),
      el('td', { className: 'size', textContent: formatSize(item.size) }),
      next,
    );
  }
  row.addEventListener('dragstart', (event) => {
    // Dragging a selected row takes the whole selection along.
    dragged = selected.has(key) ? chosen() : [item];
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', item.name);
  });
  row.addEventListener('dragend', () => { dragged = null; });
  return row;
}

function labelled(node, item) {
  node.setAttribute('aria-label', `${node.textContent}: ${item.name}`);
  return node;
}

function renderSelection() {
  const list = chosen();
  $('all').checked = list.length > 0 && list.length === items.length;
  $('all').indeterminate = list.length > 0 && list.length < items.length;
  for (const box of $('rows').querySelectorAll('[data-key]')) box.closest('tr').classList.toggle('selected', box.checked);
  $('selection').hidden = !list.length;
  if (!list.length) return $('selection').replaceChildren();
  const [one] = list, single = list.length === 1;
  const files = list.filter((item) => item.kind === 'files');
  const button = (textContent, action, className = 'quiet') => {
    const node = el('button', { type: 'button', className, textContent });
    node.addEventListener('click', () => action(node));
    return node;
  };
  const stored = files.length === list.length && files.every((file) => file.hasPdf);
  $('selection').replaceChildren(
    el('strong', { textContent: single ? one.name : `${list.length} selected` }),
    ...[
      single && stored && button('View PDF', (node) => act(node, 'Opening…', async () => { openPdf(await api(`/api/scans/${one.scanId}`)); say(); })),
      single && stored && el('a', { href: `/api/scans/${one.scanId}/pdf?download`, textContent: 'Download' }),
      single && el('a', { href: `/scan?id=${one.scanId}`, textContent: 'Result' }),
      single && stored && config.darkline && el('a', { href: `/edit?file=${one.id}`, textContent: 'Edit in Darkline' }),
      single && button('Rename', () => rename(one)),
      button('Move', () => move(list)),
      stored && button('Scan again', (node) => rescan(node, files)),
      admin && button('Delete', () => remove(list), 'quiet danger'),
    ].filter(Boolean),
  );
}

// ---- Actions ----

const act = (button, busy, action) => runAction(button, $('status'), busy, action).finally(() => { $('status').className = ''; });

// Keeps the keyboard where it was: on the row that changed, or at the top of the list.
function focusItem(key) {
  ($('rows').querySelector(`[data-name="${key}"]`) ?? $('title')).focus();
}

function problems(list) {
  $('problems').replaceChildren(...list.map((text) => el('li', { textContent: text })));
  $('problems').hidden = !list.length;
}

// Goes through the list a few at a time, as many as the server checks at once, and returns what went wrong.
async function each(list, busy, action) {
  const wrong = [], queue = [...list];
  let done = 0;
  const show = () => { $('status').textContent = `${busy} ${Math.min(done + 1, list.length)} of ${list.length}…`; };
  show();
  await Promise.all(Array.from({ length: config.concurrency }, async () => {
    for (let item; (item = queue.shift());) {
      try { await action(item); } catch (error) { wrong.push(`${item.name}: ${error.message}`); }
      done++;
      show();
    }
  }));
  return wrong;
}

function rescan(button, files) {
  return act(button, 'Scanning…', async () => {
    const wrong = await each(files, 'Scanning', (file) => api(`/api/scans/${file.scanId}/rescan`, { method: 'POST' }));
    await load(wrong.length ? '' : 'Scanned again.');
    problems(wrong);
    $('title').focus();
  });
}

function repair(button, item) {
  return act(button, `${item.passed ? 'Making a copy of' : 'Repairing'} and scanning ${item.name}. This can take a few minutes. You can leave this page.`, async () => {
    const made = await api(`/api/scans/${item.scanId}/repair`, { method: 'POST' });
    if (item.passed) { location.href = `/review?id=${made.id}`; return; }
    await load(`${item.name} is repaired: ${item.failedRules} → ${plural(made.failedRules, 'issue', 'issues')}. Review what’s left.`);
    focusItem(keyOf(item));
  });
}

// Asks something in the dialog. `action` gets the answer; the dialog stays open when it fails.
function ask({ title, body = [], yes, danger = false, action }) {
  $('dialog-title').textContent = title;
  $('dialog-body').replaceChildren(...body);
  $('dialog-error').textContent = '';
  $('dialog-yes').textContent = yes;
  $('dialog-yes').className = danger ? 'quiet danger' : 'button';
  $('dialog-form').onsubmit = async (event) => {
    event.preventDefault();
    if ($('dialog-yes').getAttribute('aria-disabled') === 'true') return;
    $('dialog-yes').setAttribute('aria-disabled', 'true');
    try {
      const after = await action();
      $('dialog').close();
      after?.(); // the focus, which closing would otherwise put back
    } catch (error) {
      $('dialog-error').textContent = error.message;
      $('dialog-body').querySelector('input, select')?.focus();
    }
    $('dialog-yes').removeAttribute('aria-disabled');
  };
  $('dialog').showModal();
  const field = $('dialog-body').querySelector('input, select');
  (field ?? $('dialog-no')).focus();
  field?.select?.();
}

function nameField(label, value = '') {
  const input = el('input', { type: 'text', id: 'name', value, maxLength: 204, autocomplete: 'off' });
  input.setAttribute('aria-describedby', 'dialog-error');
  return [input, el('div', { className: 'field' }, el('label', { htmlFor: 'name', textContent: label }), input)];
}

function rename(item) {
  const [input, field] = nameField('New name', item.name.replace(/\.pdf$/i, ''));
  ask({
    title: `Rename ${item.name}`, body: [field], yes: 'Rename',
    action: async () => {
      const { name } = await api(`/api/${item.kind}/${item.id}`, json('PATCH', { name: input.value }));
      await load(`Renamed to ${name}.`);
      return () => focusItem(keyOf(item));
    },
  });
}

$('new-folder').addEventListener('click', () => {
  const [input, field] = nameField('Name');
  ask({
    title: words === null && here ? `New folder in ${$('title').textContent}` : 'New folder', body: [field], yes: 'Make folder',
    action: async () => {
      const made = await api('/api/folders', json('POST', { name: input.value, parent: here }));
      if (words !== null) { location.href = folderUrl(made.id); return null; }
      await load(`Folder ${made.name} made.`);
      return () => focusItem(`folders:${made.id}`);
    },
  });
});

async function moveTo(list, target) {
  const wrong = [];
  for (const item of list) {
    try {
      await api(`/api/${item.kind}/${item.id}`, json('PATCH', { [item.kind === 'folders' ? 'parent' : 'folder']: target }));
    } catch (error) { wrong.push(`${item.name}: ${error.message}`); }
  }
  const moved = list.length - wrong.length, name = target ? data.tree.find((folder) => folder.id === target)?.name : 'Files';
  await load(moved ? `${plural(moved, 'item', 'items')} moved to ${name}.` : '');
  problems(wrong);
}

function move(list) {
  const moving = new Set(list.map((item) => item.id));
  const select = el('select', { id: 'target' }, el('option', { value: '', textContent: 'Files (top)' }));
  const add = (parent, above) => {
    for (const folder of data.tree.filter((other) => other.parentId === parent).sort(byName)) {
      if (moving.has(folder.id)) continue; // a folder can't go into itself
      const name = above ? `${above} / ${folder.name}` : folder.name;
      select.append(el('option', { value: folder.id, textContent: name }));
      add(folder.id, name);
    }
  };
  add(null, '');
  select.value = here ?? '';
  ask({
    title: `Move ${list.length === 1 ? list[0].name : `${list.length} items`}`, yes: 'Move',
    body: [el('div', { className: 'field' }, el('label', { htmlFor: 'target', textContent: 'To folder' }), select)],
    action: async () => {
      await moveTo(list, select.value || null);
      return () => $('title').focus();
    },
  });
}

function remove(list) {
  ask({
    title: `Delete ${list.length === 1 ? list[0].name : `${list.length} items`}?`, yes: 'Delete', danger: true,
    body: [el('p', { textContent: 'Files go with all their versions and scan results. This can’t be undone. A folder can only be deleted when it’s empty.' })],
    action: async () => {
      const wrong = [];
      for (const item of list) {
        try { await api(`/admin/api/${item.kind}/${item.id}`, { method: 'DELETE' }); } catch (error) { wrong.push(`${item.name}: ${error.message}`); }
      }
      const gone = list.length - wrong.length;
      await load(gone ? `${plural(gone, 'item', 'items')} deleted.` : '');
      problems(wrong);
      return () => $('title').focus();
    },
  });
}

// ---- Adding files ----

let uploading = 0;
async function addFiles(files) {
  const list = [...files];
  if (!list.length) return;
  problems([]);
  uploading++;
  const wrong = await each(list, 'Adding and scanning', async (file) => {
    if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') throw new Error('This file isn’t a PDF.');
    if (file.size > config.maxFileMb * 1024 * 1024) throw new Error(`This file is larger than ${config.maxFileMb} MB.`);
    await api(`/api/validate${here && words === null ? `?folder=${here}` : ''}`, {
      method: 'POST', headers: { 'Content-Type': 'application/pdf', 'X-File-Name': encodeURIComponent(file.name.toWellFormed()) }, body: file,
    });
  });
  uploading--;
  const added = list.length - wrong.length;
  try { await load(added ? `${plural(added, 'file', 'files')} added.` : ''); } catch (error) { wrong.push(error.message); }
  problems(wrong);
}

$('upload').addEventListener('change', () => {
  addFiles($('upload').files);
  $('upload').value = '';
});
addEventListener('beforeunload', (event) => { if (uploading) event.preventDefault(); }); // leaving stops an upload

// ---- Dragging: files from the computer onto the page, and rows onto folders ----

let dragged = null;
const hasFiles = (event) => event.dataTransfer?.types.includes('Files');
addEventListener('dragover', (event) => { if (hasFiles(event)) event.preventDefault(); });
addEventListener('drop', (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  addFiles(event.dataTransfer.files);
});

function droppable(node, id) {
  const fits = () => dragged && !dragged.some((item) => item.id === id);
  node.addEventListener('dragover', (event) => { if (fits()) { event.preventDefault(); node.classList.add('over'); } });
  node.addEventListener('dragleave', () => node.classList.remove('over'));
  node.addEventListener('drop', async (event) => {
    node.classList.remove('over');
    if (!fits()) return;
    event.preventDefault();
    try { await moveTo(dragged, id); } catch (error) { $('status').textContent = error.message; }
  });
  return node;
}

// ---- Start ----

$('all').addEventListener('change', () => {
  selected.clear();
  if ($('all').checked) for (const item of items) selected.add(keyOf(item));
  renderRows();
});
$('sort').value = localStorage.getItem('sort') in SORTS ? localStorage.getItem('sort') : 'name';
$('sort').addEventListener('change', () => { localStorage.setItem('sort', $('sort').value); renderRows(); });
$('words').value = words ?? '';
$('search').addEventListener('submit', (event) => {
  event.preventDefault();
  const text = $('words').value.trim();
  location.href = text ? `/files?q=${encodeURIComponent(text)}` : '/files';
});
$('dialog-no').addEventListener('click', () => $('dialog').close());

try {
  const [settings, session] = await Promise.all([api('/api/config'), api('/api/session')]);
  config = settings;
  admin = session.role === 'admin';
  await load();
} catch (error) {
  $('status').textContent = error.message;
}
