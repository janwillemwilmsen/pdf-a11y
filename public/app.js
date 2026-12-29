import { api, el, renderReport, resultBadge, summarise } from './shared.js';

const $ = (id) => document.getElementById(id);
const drop = $('drop');
const input = $('files');
const list = $('list');
const status = $('status');

let config = { maxFileMb: 100, concurrency: 2 };
const queue = [];
const running = new Set();

// `send` holds the request that checks this item: an upload or a web address.
function addItem(name, send, problem) {
  $('results').hidden = false;
  const badge = el('span', { className: 'badge waiting', textContent: 'Waiting' });
  const body = el('div', { className: 'card-body' });
  const heading = el('h3', { textContent: name, tabIndex: -1 });
  const card = el('article', { className: 'card' },
    el('div', { className: 'card-head' },
      heading,
      badge,
    ),
    body,
  );
  list.prepend(card);
  const item = { name, send, heading, badge, body, profile: $('profile').value };
  if (problem) showError(item, problem);
  else queue.push(item);
  pump();
}

function addFiles(files) {
  for (const file of files) {
    let problem;
    if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') problem = 'This file isn’t a PDF.';
    else if (file.size > config.maxFileMb * 1024 * 1024) problem = `This file is larger than ${config.maxFileMb} MB.`;
    addItem(file.name, {
      path: '/api/validate',
      headers: { 'Content-Type': 'application/pdf', 'X-File-Name': encodeURIComponent(file.name.toWellFormed()) },
      body: file,
    }, problem);
  }
}

function addUrl(url) {
  addItem(url, {
    path: '/api/validate-url',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  });
}

function pump() {
  while (running.size < config.concurrency && queue.length) {
    const item = queue.shift();
    running.add(item);
    check(item).finally(() => {
      running.delete(item);
      pump();
    });
  }
}

function setBadge(item, kind, text) {
  item.badge.className = `badge ${kind}`;
  item.badge.textContent = text;
}

async function check(item) {
  setBadge(item, 'busy', 'Checking…');
  item.controller = new AbortController();
  try {
    showReport(item, await api(`${item.send.path}?profile=${encodeURIComponent(item.profile)}`, {
      method: 'POST',
      headers: item.send.headers,
      body: item.send.body,
      signal: item.controller.signal,
    }));
  } catch (error) {
    if (error.name !== 'AbortError') showError(item, error.message, true);
  }
}

function showReport(item, report) {
  const badge = resultBadge(report.passed);
  item.badge.replaceWith(badge);
  item.badge = badge;
  item.body.replaceChildren(...renderReport(report, 4, {
    config,
    onNew: (scan) => {
      item.name = scan.name;
      item.heading.textContent = scan.name;
      showReport(item, scan);
      item.heading.focus();
    },
  }));
  item.body.querySelector('.actions').append(report.id
    ? el('a', { href: `/scan?id=${report.id}`, textContent: 'Open saved result' })
    : el('span', { className: 'muted', textContent: 'This result couldn’t be saved to the history.' }));
  status.textContent = `${item.name}: ${summarise(report)}.`;
}

function showError(item, message, retry = false) {
  setBadge(item, 'error', 'Not checked');
  item.body.replaceChildren(el('p', { textContent: message }));
  if (retry) {
    const button = el('button', { type: 'button', className: 'quiet', textContent: 'Try again' });
    button.setAttribute('aria-label', `Try again: ${item.name}`);
    button.addEventListener('click', () => {
      item.body.replaceChildren();
      setBadge(item, 'waiting', 'Waiting');
      queue.push(item);
      pump();
    });
    item.body.append(button);
  }
  status.textContent = `${item.name}: ${message}`;
}

$('url-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const field = $('url');
  const text = field.value.trim();
  const url = /^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  const valid = text !== '' && URL.canParse(url);
  $('url-error').textContent = valid ? '' : 'Enter the web address of a PDF, for example https://example.com/report.pdf';
  field.setAttribute('aria-invalid', String(!valid));
  if (!valid) return field.focus();
  field.value = '';
  addUrl(url);
});

input.addEventListener('change', () => {
  addFiles([...input.files]);
  input.value = ''; // lets the same file be chosen again
});

// Handled on the whole window, so a near miss doesn't make the browser open the PDF.
let depth = 0;
const hasFiles = (event) => event.dataTransfer?.types.includes('Files');
window.addEventListener('dragenter', (event) => {
  if (hasFiles(event)) { depth++; drop.classList.add('over'); }
});
window.addEventListener('dragleave', (event) => {
  if (hasFiles(event) && --depth <= 0) { depth = 0; drop.classList.remove('over'); }
});
window.addEventListener('dragover', (event) => { if (hasFiles(event)) event.preventDefault(); });
window.addEventListener('drop', (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  depth = 0;
  drop.classList.remove('over');
  addFiles([...event.dataTransfer.files]);
});

$('clear').addEventListener('click', () => {
  queue.length = 0;
  for (const item of running) item.controller?.abort();
  list.replaceChildren();
  $('results').hidden = true;
  status.textContent = 'Results cleared.';
  input.focus();
});

api('/api/config').then((data) => {
  config = data;
  $('limit').textContent = `Up to ${config.maxFileMb} MB per file`;
}).catch(() => {});
