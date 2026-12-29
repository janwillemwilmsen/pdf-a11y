// Lets a person correct a repaired PDF: the page on one side, what needs attention on the other.
// All corrections are collected in `edits` and saved together as a new version.
import { api, el, languageSelect, plural, runAction } from './shared.js';

const $ = (id) => document.getElementById(id);
const id = new URLSearchParams(location.search).get('id') ?? '';
const edits = { images: {}, links: {}, headings: {}, tables: {}, untagged: new Map() };
const LEVELS = ['H1', 'H2', 'H3', 'H4', 'H5', 'H6'];
const KINDS = {
  shapes: ['Lines, shapes and backgrounds', 'Usually decoration.'],
  graphics: ['Pictures and drawn graphics', 'Check whether they carry information. If so, tag them in the source document or a PDF editor instead.'],
  text: ['Text', 'Often loose spaces, numbers or bullets. If it is real text, tag it in the source document or a PDF editor instead.'],
};
let scan, items, shownPage, counter = 0;
let saved = false;

const newId = () => `field-${++counter}`;
const paragraph = (className, ...content) => el('p', { className }, ...content);

// ---- The page ----

function show(page, boxes = []) {
  if (!page) return;
  if (page !== shownPage) {
    shownPage = page;
    $('picture').parentElement.classList.add('loading');
    $('picture').src = `/api/scans/${id}/pages/${page}`;
    $('picture').alt = `Page ${page} of the PDF`;
    $('page-title').textContent = `Page ${page} of ${items.pages}`;
    $('previous').setAttribute('aria-disabled', String(page === 1));
    $('next').setAttribute('aria-disabled', String(page === items.pages));
  }
  // With many places, colouring them in would hide the page.
  $('marks').classList.toggle('outlined', boxes.length > 1);
  $('marks').replaceChildren(...boxes.filter(Boolean).map(([x, y, width, height]) => {
    const mark = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    // Lines can be too thin to see, so every mark gets a minimum size.
    for (const [key, value] of Object.entries({ x: x - .003, y: y - .003, width: width + .006, height: height + .006 })) mark.setAttribute(key, value);
    return mark;
  }));
}

$('previous').addEventListener('click', () => { if (shownPage > 1) show(shownPage - 1); });
$('next').addEventListener('click', () => { if (shownPage < items.pages) show(shownPage + 1); });
$('picture').addEventListener('load', () => $('picture').parentElement.classList.remove('loading'));
$('picture').addEventListener('error', () => { $('message').textContent = 'This page can’t be shown.'; });

// One thing to correct. Working in it, or using its button, shows its place on the page.
function entry(item, title, ...content) {
  const boxes = item.boxes ?? [item.box];
  const button = el('button', { type: 'button', className: 'quiet', textContent: `Show on page ${item.page}` });
  button.setAttribute('aria-label', `Show on page ${item.page}: ${title}`);
  button.addEventListener('click', () => {
    show(item.page, boxes);
    $('picture').scrollIntoView({ block: 'nearest' });
  });
  const node = el('li', { className: 'entry' }, el('div', { className: 'entry-head' }, el('strong', { textContent: title }), item.page ? button : ''), ...content);
  node.addEventListener('focusin', () => show(item.page, boxes));
  return node;
}

// ---- What has been changed ----

function count() {
  const { title, lang } = edits;
  return ['images', 'links', 'headings', 'tables'].reduce((sum, kind) => sum + Object.keys(edits[kind]).length, 0)
    + edits.untagged.size + (title !== undefined) + (lang !== undefined) + (edits.outline ? 1 : 0);
}

function changed() {
  const total = count();
  $('changes').textContent = total ? `${plural(total, 'correction', 'corrections')} not saved yet` : 'No corrections yet';
  for (const { button, label, open } of tabs) {
    const left = open();
    button.textContent = left ? `${label} (${left})` : label;
  }
}

function set(group, key, value) {
  if (value === undefined) delete edits[group][key];
  else edits[group][key] = value;
  changed();
}

window.addEventListener('beforeunload', (event) => { if (!saved && count()) event.preventDefault(); });

// ---- Panels ----

const lacksText = (image) => !image.alt && !edits.images[image.id];

function imagesPanel() {
  const list = el('ul', { className: 'entries' });
  const all = el('input', { type: 'checkbox', id: newId() });
  const draw = () => {
    const shown = all.checked ? items.images : items.images.filter((image) => !image.alt);
    list.replaceChildren(...shown.map((image) => {
      const number = items.images.indexOf(image) + 1;
      const title = `${image.kind === 'Formula' ? 'Formula' : 'Image'} ${number}`;
      const edit = edits.images[image.id];
      const text = el('textarea', { id: newId(), rows: 2, maxLength: 2000, value: edit?.alt ?? image.alt, disabled: Boolean(edit?.decoration) });
      const hide = el('input', { type: 'checkbox', id: newId(), checked: Boolean(edit?.decoration) });
      const update = () => {
        text.disabled = hide.checked;
        const alt = text.value.trim();
        set('images', image.id, hide.checked ? { decoration: true } : alt && alt !== image.alt ? { alt } : undefined);
      };
      text.addEventListener('input', update);
      hide.addEventListener('change', update);
      return entry(image, title,
        image.text ? paragraph('muted source', `Contains text: “${image.text}”`) : null,
        el('label', { htmlFor: text.id, textContent: 'Description' }), text,
        image.canHide ? el('div', { className: 'check' }, hide, el('label', { htmlFor: hide.id, textContent: 'Decoration, needs no description' })) : null);
    }));
    if (!shown.length) list.append(el('li', { textContent: items.images.length ? 'Every image has a description.' : 'This PDF has no tagged images.' }));
  };
  all.addEventListener('change', draw);
  const rest = el('button', { type: 'button', className: 'quiet', textContent: 'Mark the rest of this page as decoration' });
  rest.addEventListener('click', () => {
    const images = items.images.filter((image) => image.page === shownPage && lacksText(image) && image.canHide);
    for (const image of images) edits.images[image.id] = { decoration: true };
    changed();
    draw();
    show(shownPage, images.map((image) => image.box));
    $('message').textContent = `${plural(images.length, 'image', 'images')} on page ${shownPage} marked as decoration.`;
  });
  draw();
  return [
    paragraph('', 'Say what each image tells the reader. Mark it as decoration only if nothing is lost without it.'),
    el('div', { className: 'check' }, all, el('label', { htmlFor: all.id, textContent: 'Also show images that already have a description' })),
    items.images.some(lacksText) ? paragraph('', rest) : '',
    list,
  ];
}

const levelOf = (block) => edits.headings[block.id] ?? block.level;
const isHeading = (block) => levelOf(block) !== 'P';

// Headings that skip a level, such as H3 after H1.
function skipped() {
  const found = new Set();
  let previous = 0;
  for (const block of items.blocks) {
    const level = Number(levelOf(block)[1]);
    if (!level) continue;
    if (level > previous + 1) found.add(block);
    previous = level;
  }
  return found;
}

function headingsPanel() {
  const list = el('ul', { className: 'entries headings' });
  const all = el('input', { type: 'checkbox', id: newId() });
  const warnings = new Map();
  const warn = () => {
    const wrong = skipped();
    for (const [block, node] of warnings) node.textContent = wrong.has(block) ? 'Skips a level' : '';
  };
  const draw = () => {
    warnings.clear();
    const shown = items.blocks.filter((block) => all.checked || block.level !== 'P' || isHeading(block));
    list.replaceChildren(...shown.map((block) => {
      const level = el('select', { id: newId() });
      level.append(...(block.level === 'H' ? ['H'] : []).map((value) => el('option', { value, textContent: 'Heading without level' })),
        ...LEVELS.map((value) => el('option', { value, textContent: `Heading ${value[1]}` })), el('option', { value: 'P', textContent: 'Paragraph' }));
      level.value = levelOf(block);
      level.setAttribute('aria-label', `Level of “${block.text.slice(0, 80)}”`);
      const warning = el('span', { className: 'error' });
      warnings.set(block, warning);
      const row = entry(block, block.text.length > 120 ? `${block.text.slice(0, 120)}…` : block.text, level, ' ', warning);
      const indent = () => { row.dataset.level = levelOf(block); };
      indent();
      level.addEventListener('change', () => {
        set('headings', block.id, level.value === block.level ? undefined : level.value);
        // Bookmarks that this tool made stay in step with the headings.
        if (scan.repair.outlineMade) outline.checked = edits.outline = true;
        changed();
        indent();
        warn();
      });
      return row;
    }));
    if (!shown.length) list.append(el('li', { textContent: 'No headings yet. Show the paragraphs and turn the right ones into headings.' }));
    warn();
  };
  all.addEventListener('change', draw);
  const outline = el('input', { type: 'checkbox', id: newId(), checked: Boolean(edits.outline) });
  outline.addEventListener('change', () => { edits.outline = outline.checked; changed(); });
  draw();
  return [
    paragraph('', 'Check that every heading is one, and that levels follow each other: heading 3 comes under heading 2, not directly under heading 1.'),
    el('div', { className: 'check' }, all, el('label', { htmlFor: all.id, textContent: 'Also show paragraphs, to turn them into headings' })),
    el('div', { className: 'check' }, outline, el('label', { htmlFor: outline.id, textContent: items.outline
      ? 'Replace the outline (bookmarks) with these headings' : 'Make an outline (bookmarks) from these headings' })),
    list,
  ];
}

const weakLink = ({ description }) => !description || /^(https?:|www\.|mailto:)/i.test(description) || description === 'Link in this document';

function linksPanel() {
  return [
    paragraph('', 'Say where each link goes, in words that make sense on their own. A bare web address or “click here” doesn’t.'),
    el('ul', { className: 'entries' }, ...items.links.map((link, i) => {
      const field = el('input', { type: 'text', id: newId(), maxLength: 500, value: edits.links[link.id] ?? link.description });
      field.addEventListener('input', () => {
        const text = field.value.trim();
        set('links', link.id, text && text !== link.description ? text : undefined);
      });
      return entry(link, link.text || `Link ${i + 1}`,
        link.address ? paragraph('muted source', link.address) : null,
        el('label', { htmlFor: field.id, textContent: 'Description' }), field);
    }), items.links.length ? null : el('li', { textContent: 'This PDF has no links.' })),
  ];
}

const noHeaders = (table) => !table.headerRow && !table.headerColumn;

function tablesPanel() {
  return [
    paragraph('', 'Say which cells are headers, so that a screen reader can read them along with the other cells. The first rows are shown.'),
    el('ul', { className: 'entries' }, ...items.tables.map((table, i) => {
      const now = table.headerRow ? (table.headerColumn ? 'first row and column' : 'first row') : table.headerColumn ? 'first column' : 'none';
      const choice = el('select', { id: newId() }, el('option', { value: '', textContent: `Leave as it is (${now})` }),
        ...[['row', 'First row'], ['column', 'First column'], ['both', 'First row and first column']].map(([value, textContent]) => el('option', { value, textContent })));
      choice.value = edits.tables[table.id] ?? '';
      choice.addEventListener('change', () => set('tables', table.id, choice.value || undefined));
      return entry(table, `Table ${i + 1}: ${plural(table.rows, 'row', 'rows')}, ${plural(table.columns, 'column', 'columns')}`,
        el('div', { className: 'table-wrap' }, el('table', {}, el('tbody', {}, ...table.preview.map((row) => el('tr', {}, ...row.map((textContent) => el('td', { textContent }))))))),
        el('label', { htmlFor: choice.id, textContent: 'Header cells' }), choice);
    }), items.tables.length ? null : el('li', { textContent: 'This PDF has no tagged tables.' })),
  ];
}

const groupKey = ({ page, kind }) => `${page} ${kind}`;

function untaggedPanel() {
  if (!items.untagged.length) return [paragraph('', 'All content is tagged or marked as decoration.')];
  return [
    paragraph('', 'This content isn’t in the tags, so screen readers may skip or misread it. Look at it on the page. If it is decoration, mark it as such.'),
    ...Object.entries(KINDS).flatMap(([kind, [label, hint]]) => {
      const groups = items.untagged.filter((group) => group.kind === kind);
      if (!groups.length) return [];
      const boxes = [];
      const everything = el('input', { type: 'checkbox', id: newId() });
      const sync = () => {
        for (const [group, box] of boxes) box.checked = edits.untagged.has(groupKey(group));
        everything.checked = boxes.every(([, box]) => box.checked);
        changed();
      };
      const mark = (group, on) => (on ? edits.untagged.set(groupKey(group), { page: group.page, kind }) : edits.untagged.delete(groupKey(group)));
      const list = el('ul', { className: 'entries' }, ...groups.map((group) => {
        const box = el('input', { type: 'checkbox', id: newId() });
        boxes.push([group, box]);
        box.addEventListener('change', () => { mark(group, box.checked); sync(); });
        return entry(group, `Page ${group.page}: ${plural(group.count, 'element', 'elements')}`,
          kind === 'text' ? paragraph('muted source', group.text ? `“${group.text}”` : 'Only spaces') : null,
          el('div', { className: 'check' }, box, el('label', { htmlFor: box.id, textContent: 'Mark as decoration' })));
      }));
      everything.addEventListener('change', () => { for (const group of groups) mark(group, everything.checked); sync(); });
      const nodes = [el('h3', { textContent: label }), paragraph('muted', hint),
        groups.length > 1 ? el('div', { className: 'check' }, everything, el('label', { htmlFor: everything.id, textContent: `Mark all as decoration, on ${plural(groups.length, 'page', 'pages')}` })) : '',
        list];
      sync();
      return nodes;
    }),
  ];
}

const guess = (field) => scan.repair[field].suggested && edits[field] === undefined;

function detailsPanel() {
  const title = el('input', { type: 'text', id: newId(), maxLength: 500, value: edits.title ?? items.title });
  title.addEventListener('input', () => {
    const text = title.value.trim();
    edits.title = text && text !== items.title ? text : undefined;
    changed();
  });
  const lang = languageSelect(edits.lang ?? items.lang);
  lang.id = newId();
  lang.addEventListener('change', () => { edits.lang = lang.value && lang.value !== items.lang ? lang.value : undefined; changed(); });
  const hint = (field, text) => (scan.repair[field].suggested ? paragraph('muted', text) : null);
  return [
    el('div', { className: 'field' }, el('label', { htmlFor: title.id, textContent: 'Document title' }), title, hint('title', 'Guessed from the file name.')),
    el('div', { className: 'field' }, el('label', { htmlFor: lang.id, textContent: 'Language' }), lang, hint('lang', 'Guessed from the text.')),
  ];
}

// Issues that the other panels can solve.
const COVERED = /^(5-1|7\.1-(3|9)|7\.2-(2|2[1-5]|3[0-4])|7\.3-1|7\.4\..*|7\.5-.*|7\.7-1|7\.18\.5-2)$/;
const otherIssues = () => scan.issues.filter((issue) => !COVERED.test(issue.id) || scan.profile !== 'ua1');

function otherPanel() {
  const others = otherIssues();
  return [
    paragraph('', others.length ? 'These can’t be solved on this screen. This is how to fix them in the source document or a PDF editor.' : 'Nothing else was found by the automated checks.'),
    el('ul', { className: 'entries' }, ...others.map((issue) => el('li', { className: 'entry' },
      el('strong', { textContent: issue.title }), paragraph('muted', plural(issue.count, 'place', 'places'), issue.pages.length ? `, page ${issue.pages.slice(0, 10).join(', ')}${issue.pages.length > 10 ? ' and more' : ''}` : ''), issue.fix))),
    paragraph('', 'Also check what software can’t: is the reading order logical, is there enough contrast, and does nothing depend on colour alone? See ',
      el('a', { href: '/help#manual', target: '_blank', rel: 'noopener', textContent: 'what software can’t check (opens in a new tab)' }), '.'),
  ];
}

// The number after each name is what still needs attention.
const tabs = [
  ['Images', imagesPanel, () => items.images.filter(lacksText).length],
  ['Headings', headingsPanel, () => skipped().size],
  ['Tables', tablesPanel, () => items.tables.filter((table) => noHeaders(table) && !edits.tables[table.id]).length],
  ['Links', linksPanel, () => items.links.filter((link) => weakLink(link) && !edits.links[link.id]).length],
  ['Untagged content', untaggedPanel, () => items.untagged.length - edits.untagged.size],
  ['Title and language', detailsPanel, () => guess('title') + guess('lang')],
  ['Other issues', otherPanel, () => otherIssues().length],
].map(([label, draw, open]) => ({ label, draw, open, button: el('button', { type: 'button', className: 'quiet' }) }));

function openTab(tab) {
  for (const { button } of tabs) button.setAttribute('aria-pressed', String(button === tab.button));
  $('panel').replaceChildren(el('h2', { textContent: tab.label }), ...tab.draw());
}

$('save').addEventListener('click', () => runAction($('save'), $('message'), 'Saving and scanning…', async () => {
  if (!count()) throw new Error('There are no corrections to save yet.');
  const { title = items.title, lang = items.lang, untagged, ...rest } = edits;
  const made = await api(`/api/scans/${id}/edits`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...rest, title, lang, untagged: [...untagged.values()] }),
  });
  saved = true;
  location.href = `/scan?id=${made.id}`;
}));

try {
  $('back').href = `/scan?id=${encodeURIComponent(id)}`;
  ({ scan, items } = await api(`/api/scans/${encodeURIComponent(id)}/review`));
  $('name').textContent = `Review and fix: ${scan.name}`;
  document.title = `Review and fix: ${scan.name} – PDF accessibility checker`;
  $('tabs').append(...tabs.map((tab) => tab.button));
  for (const tab of tabs) tab.button.addEventListener('click', () => openTab(tab));
  $('review').hidden = false;
  $('status').textContent = items.tagged
    ? 'The numbers show what still needs attention. Saving makes a new version; this one stays in the history.'
    : 'This PDF has no tags, so only its title and language can be corrected here.';
  show(1);
  changed();
  openTab(tabs.find((tab) => tab.open()) ?? tabs[0]);
} catch (error) {
  $('status').textContent = error.message;
}
