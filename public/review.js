// Lets a person correct a repaired PDF: the page on one side, what needs attention on the other.
// All corrections are collected in `edits` and saved together as a new version.
import { api, el, languageSelect, plural, runAction } from './shared.js';
import { createWcagPanels } from './wcag.js';

const $ = (id) => document.getElementById(id);
const id = new URLSearchParams(location.search).get('id') ?? '';
const edits = { images: {}, links: {}, newLinks: {}, headings: {}, lists: {}, tables: {}, moves: [], colours: {}, langs: {}, phrases: {} };
const COUNTED = ['images', 'links', 'newLinks', 'headings', 'lists', 'tables', 'colours', 'langs', 'phrases'];
const LEVELS = ['H1', 'H2', 'H3', 'H4', 'H5', 'H6'];
const KINDS = {
  shapes: 'lines, shapes and backgrounds',
  blank: 'spaces and invisible content',
  graphics: 'pictures and blocks',
  mixed: 'blocks with decoration inside',
  text: 'text',
};
const ROLES = [['Artifact', 'Decoration'], ['P', 'Paragraph'], ...LEVELS.map((level) => [level, `Heading ${level[1]}`]), ['LI', 'List item'], ['Figure', 'Image']];
let scan, items, wcag, shownPage, counter = 0;
let loosePages = []; // untagged content per page, see `readLoose`
let numbering; // gives the items on the page that get a number in the preview, in reading order
let onPage; // called when another page is shown
let saved = false;

const newId = () => `field-${++counter}`;
const paragraph = (className, ...content) => el('p', { className }, ...content);

// ---- The page ----

let marked = []; // what the preview should have in view

// Scrolls the preview to the marked place, unless it is already in view.
function follow(behavior) {
  const frame = $('frame'), height = $('picture').clientHeight;
  if (!marked.length) return frame.scrollTo({ top: 0, behavior });
  const top = Math.min(...marked.map((box) => box[1])) * height;
  const bottom = Math.max(...marked.map((box) => box[1] + box[3])) * height;
  if (top >= frame.scrollTop && bottom <= frame.scrollTop + frame.clientHeight) return;
  const room = Math.max((frame.clientHeight - (bottom - top)) / 2, 16);
  frame.scrollTo({ top: top - room, behavior });
}

// Gets the picture of the page that is shown, with the new colours if there are any.
async function loadPicture() {
  const page = shownPage, picture = $('picture'), colours = wcag.colours();
  picture.parentElement.classList.add('loading');
  const plain = `/api/scans/${id}/pages/${page}`;
  if (!colours.length) {
    picture.src = plain;
    return;
  }
  try {
    const response = await fetch(plain, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ colours }) });
    if (!response.ok) throw new Error((await response.json()).error);
    const reader = new FileReader();
    reader.readAsDataURL(await response.blob());
    await new Promise((resolve) => { reader.onload = resolve; });
    if (page === shownPage && JSON.stringify(colours) === JSON.stringify(wcag.colours())) picture.src = reader.result;
  } catch (error) {
    if (page !== shownPage) return;
    picture.src = plain;
    $('message').textContent = `The new colours can’t be shown. ${error.message}`;
  }
}

// `all` marks everything on the page, so there is no single place to scroll to.
function show(page, boxes = [], all = false) {
  if (!page) return;
  if (page !== shownPage) {
    shownPage = page;
    loadPicture();
    $('picture').alt = `Page ${page} of the PDF`;
    $('page-title').textContent = `Page ${page} of ${items.pages}`;
    $('previous').setAttribute('aria-disabled', String(page === 1));
    $('next').setAttribute('aria-disabled', String(page === items.pages));
    onPage?.();
  }
  marked = all ? [] : boxes.filter(Boolean);
  // Another page is scrolled once its picture is there.
  if (!$('picture').parentElement.classList.contains('loading')) follow(matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');
  // With many places, colouring them in would hide the page.
  $('marks').classList.toggle('outlined', boxes.length > 1);
  $('marks').replaceChildren(...boxes.filter(Boolean).map(([x, y, width, height]) => {
    const mark = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    // Lines can be too thin to see, so every mark gets a minimum size.
    for (const [key, value] of Object.entries({ x: x - .003, y: y - .003, width: width + .006, height: height + .006 })) mark.setAttribute(key, value);
    return mark;
  }));
  $('numbers').replaceChildren(...(numbering?.() ?? []).map((item, i) => {
    if (!item.box) return '';
    const label = el('span', { textContent: i + 1, className: !all && boxes.includes(item.box) ? 'current' : '' });
    label.style.left = `clamp(1.6rem, ${item.box[0] * 100}%, calc(100% - .8rem))`;
    label.style.top = `clamp(.8rem, ${item.box[1] * 100}%, calc(100% - .8rem))`;
    return label;
  }));
}

$('previous').addEventListener('click', () => { if (shownPage > 1) show(shownPage - 1); });
$('next').addEventListener('click', () => { if (shownPage < items.pages) show(shownPage + 1); });
$('picture').addEventListener('load', () => {
  $('picture').parentElement.classList.remove('loading');
  follow('auto');
});
$('whole').addEventListener('click', () => {
  const whole = $('frame').classList.toggle('whole');
  $('whole').setAttribute('aria-pressed', String(whole));
  follow('auto');
});
$('picture').addEventListener('error', () => { $('message').textContent = 'This page can’t be shown.'; });

// One thing to correct. Working in it, or using its button, shows its place on the page.
function entry(item, title, ...content) {
  const go = () => show(item.page, item.boxes ?? [item.box]);
  const button = el('button', { type: 'button', className: 'quiet', textContent: `Show on page ${item.page}` });
  button.setAttribute('aria-label', `Show on page ${item.page}: ${title}`);
  button.addEventListener('click', () => {
    go();
    $('frame').scrollIntoView({ block: 'nearest' });
  });
  const node = el('li', { className: 'entry' }, el('div', { className: 'entry-head' }, el('strong', { textContent: title }), item.page ? button : ''), ...content);
  node.addEventListener('focusin', go);
  return node;
}

// ---- What has been changed ----

function count() {
  const { title, lang } = edits;
  return COUNTED.reduce((sum, kind) => sum + Object.keys(edits[kind]).length, 0) + new Set(edits.moves.map(([what]) => what)).size
    + loosePages.flatMap((page) => page.pieces).filter((piece) => piece.as).length + (title !== undefined) + (lang !== undefined) + (edits.outline ? 1 : 0);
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

function imagesPanel(wanted) {
  const list = el('ul', { className: 'entries' });
  const all = el('input', { type: 'checkbox', id: newId(), checked: items.images.some((image) => image.id === wanted && image.alt) });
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
      const row = entry(image, title,
        image.text ? paragraph('muted source', `Contains text: “${image.text}”`) : null,
        el('label', { htmlFor: text.id, textContent: 'Description' }), text,
        image.canHide ? el('div', { className: 'check' }, hide, el('label', { htmlFor: hide.id, textContent: 'Decoration, needs no description' })) : null);
      row.dataset.id = image.id;
      return row;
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
    show(shownPage, images.map((image) => image.box), true);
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
const wasMoved = (item) => edits.moves.some(([what]) => what === item);
const isHeading = (block) => levelOf(block).startsWith('H');

// The choice of what a text is; the same on every panel that has it.
function levelChoice(block, onChange) {
  const level = el('select', { id: newId() });
  level.append(...(block.level === 'H' ? [['H', 'Heading without level']] : /^(P|H\d)$/.test(block.level) ? [] : [[block.level, 'Text without a type']]).concat(ROLES.filter(([value]) => value !== 'Figure' && (value !== 'Artifact' || block.canHide)), block.joinTo === null || (levelOf(block) !== `join:${block.joinTo}` && (wasMoved(block.id) || wasMoved(block.joinTo))) ? [] : [['join', 'Part of the text before it']])
    .map(([value, textContent]) => el('option', { value, textContent })));
  level.value = levelOf(block).startsWith('join') ? 'join' : levelOf(block);
  level.setAttribute('aria-label', `What is “${block.text.slice(0, 80)}”?`);
  level.addEventListener('change', () => {
    const wasHeading = isHeading(block);
    set('headings', block.id, level.value === block.level ? undefined : level.value === 'join' ? `join:${block.joinTo}` : level.value);
    // Bookmarks that this tool made stay in step with the headings.
    if (scan.repair.outlineMade && (wasHeading || isHeading(block))) edits.outline = true;
    changed();
    onChange?.();
  });
  return level;
}

// Headings that skip a level, such as H3 after H1.
function skipped() {
  const found = new Set();
  let previous = 0;
  for (const block of items.blocks) {
    const level = isHeading(block) && Number(levelOf(block)[1]);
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
    const shown = items.blocks.filter((block) => all.checked || block.level.startsWith('H') || isHeading(block));
    list.replaceChildren(...shown.map((block) => {
      const level = levelChoice(block, () => {
        outline.checked = Boolean(edits.outline);
        indent();
        warn();
      });
      const warning = el('span', { className: 'error' });
      warnings.set(block, warning);
      const row = entry(block, block.text.length > 120 ? `${block.text.slice(0, 120)}…` : block.text, level, ' ', warning);
      const indent = () => { row.dataset.level = levelOf(block); };
      indent();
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

const notLists = new Set(); // suggestions that a person turned down
const chosenAsList = (ids) => ids.every((block) => edits.headings[block] === 'LI');
const openSuggestions = () => items.maybeLists.filter((ids) => !chosenAsList(ids) && !notLists.has(ids));

function listsPanel() {
  const texts = (lines, total) => el('ul', {}, ...lines.map((textContent) => el('li', { textContent: textContent || '(no text)' })),
    total > lines.length ? el('li', { textContent: `and ${total - lines.length} more` }) : null);
  const suggestions = items.maybeLists.map((ids) => {
    const blocks = ids.map((block) => items.blocks.find((item) => item.id === block));
    const [first] = blocks;
    const boxes = blocks.filter((block) => block.page === first.page).map((block) => block.box);
    const choice = el('select', { id: newId() }, ...[['', 'Choose…'], ['list', 'A list'], ['no', 'Not a list']].map(([value, textContent]) => el('option', { value, textContent })));
    choice.value = chosenAsList(ids) ? 'list' : notLists.has(ids) ? 'no' : '';
    choice.addEventListener('change', () => {
      notLists[choice.value === 'no' ? 'add' : 'delete'](ids);
      for (const block of ids) {
        if (choice.value === 'list') edits.headings[block] = 'LI';
        else if (edits.headings[block] === 'LI') delete edits.headings[block];
      }
      changed();
    });
    return entry({ page: first.page, boxes }, `${ids.length} paragraphs that look like a list`,
      texts(blocks.slice(0, 8).map((block) => block.text.slice(0, 120)), ids.length),
      el('div', { className: 'choice' }, el('label', { htmlFor: choice.id, textContent: 'This is' }), choice));
  });
  const lists = items.lists.map((item, i) => {
    const choice = el('select', { id: newId() }, el('option', { value: '', textContent: 'A list' }), el('option', { value: 'paragraphs', textContent: 'Not a list, make paragraphs' }));
    choice.value = edits.lists[item.id] ?? '';
    choice.addEventListener('change', () => set('lists', item.id, choice.value || undefined));
    const row = entry(item, `List ${i + 1}: ${plural(item.count, 'item', 'items')}${item.nested ? ', inside another list' : ''}`,
      texts(item.items, item.count), el('div', { className: 'choice' }, el('label', { htmlFor: choice.id, textContent: 'This is' }), choice));
    row.dataset.id = item.id;
    return row;
  });
  return [
    paragraph('', 'Screen readers say how many items a list has and let people skip it. Check that every list is one, with one item per point.'),
    ...(suggestions.length ? [el('h3', { textContent: 'Possibly missing lists' }), el('ul', { className: 'entries' }, ...suggestions), el('h3', { textContent: 'Lists' })] : []),
    el('ul', { className: 'entries' }, ...lists, lists.length ? null : el('li', { textContent: 'This PDF has no tagged lists.' })),
    paragraph('muted', 'To make a list of other paragraphs, or to add one to the list before it, choose “List item” for them under Tagged content.'),
  ];
}

const HEADERS = { '': 'Ordinary cell', Column: 'Column header', Row: 'Row header', Both: 'Header of both', '?': 'Header, unclear of what' };
const headerOf = (table, r, c) => edits.tables[table.id]?.cells?.[`${r},${c}`] ?? table.cells[r][c].header;

// Whether nothing tells which cells are headers, or some header doesn't say what it belongs to.
function headersMissing(table) {
  const edit = edits.tables[table.id];
  if (!edit?.cells) return !edit && (!table.headers || table.unclear);
  const all = table.cells.flatMap((row, r) => row.map((cell, c) => headerOf(table, r, c)));
  return !all.some((header) => header && header !== '?') || all.includes('?');
}

// The whole table, to choose what single cells are: first select cells, then say what they are.
function cellChoice(table) {
  const selected = new Set();
  const buttons = new Map();
  // Merged cells push the ones after them aside, so work out in which column each cell really is.
  const places = [], taken = new Set();
  table.cells.forEach((row, r) => {
    let column = 0;
    row.forEach((cell, c) => {
      while (taken.has(`${r},${column}`)) column++;
      for (let y = 0; y < Math.min(cell.rowSpan, table.cells.length - r); y++) for (let x = 0; x < Math.min(cell.colSpan, 100); x++) taken.add(`${r + y},${column + x}`);
      places.push({ key: `${r},${c}`, r, c, cell, column });
      column += cell.colSpan;
    });
  });
  const width = Math.min(Math.max(...places.map(({ column, cell }) => column + cell.colSpan)), 100);
  const refresh = () => {
    for (const { key, r, c, cell, column } of places) {
      const button = buttons.get(key), header = headerOf(table, r, c);
      button.setAttribute('aria-pressed', String(selected.has(key)));
      button.dataset.header = header;
      button.replaceChildren(cell.text || '(empty)', header ? el('small', { textContent: HEADERS[header] }) : '');
      button.setAttribute('aria-label', `${cell.text || 'Empty'}. ${HEADERS[header]}. Row ${r + 1}, column ${column + 1}`);
    }
    const boxes = places.filter(({ key, cell }) => selected.has(key) && cell.box);
    const page = boxes[0]?.cell.page ?? table.page;
    show(page, boxes.length ? boxes.filter(({ cell }) => cell.page === page).map(({ cell }) => cell.box) : [table.box]);
    status.textContent = selected.size ? `${plural(selected.size, 'cell', 'cells')} selected` : 'No cells selected';
  };
  const toggle = (keys) => {
    const on = keys.some((key) => !selected.has(key));
    for (const key of keys) selected[on ? 'add' : 'delete'](key);
    refresh();
  };
  const line = (label, wanted) => {
    const button = el('button', { type: 'button', className: 'line', textContent: label });
    button.setAttribute('aria-label', `Select ${label.toLowerCase()}`);
    button.addEventListener('click', () => toggle(places.filter(wanted).map(({ key }) => key)));
    return button;
  };
  const status = el('span', { className: 'muted' });
  status.setAttribute('role', 'status');
  const grid = el('table', { className: 'cells' },
    el('thead', {}, el('tr', {}, el('td'), ...Array.from({ length: width }, (_, x) =>
      el('td', {}, line(`Column ${x + 1}`, ({ column, cell }) => column === x || (column < x && column + cell.colSpan > x)))))),
    el('tbody', {}, ...table.cells.map((row, r) => el('tr', {}, el('td', {}, line(`Row ${r + 1}`, (place) => place.r === r)),
      ...row.map((cell, c) => {
        const button = el('button', { type: 'button' });
        buttons.set(`${r},${c}`, button);
        button.addEventListener('click', () => toggle([`${r},${c}`]));
        return el('td', { colSpan: Math.min(cell.colSpan, 100), rowSpan: cell.rowSpan }, button);
      })))));
  const apply = el('div', { className: 'choice' }, 'Selected cells are:', ...['Column', 'Row', 'Both', ''].map((header) => {
    const button = el('button', { type: 'button', className: 'quiet', textContent: HEADERS[header] });
    button.addEventListener('click', () => {
      if (!selected.size) { status.textContent = 'Select cells first'; return; }
      const cells = { ...edits.tables[table.id]?.cells };
      for (const key of selected) {
        const [r, c] = key.split(',').map(Number);
        if (table.cells[r][c].header === header) delete cells[key];
        else cells[key] = header;
      }
      const number = selected.size;
      selected.clear();
      set('tables', table.id, Object.keys(cells).length ? { cells } : undefined);
      refresh();
      status.textContent = `${plural(number, 'cell is', 'cells are')} now: ${HEADERS[header].toLowerCase()}`;
    });
    return button;
  }), status);
  const node = el('div', {}, paragraph('muted', 'Select cells, or a whole row or column, and then say what they are.'), apply, el('div', { className: 'table-wrap' }, grid));
  // The preview shows the selected cells here, instead of the whole table.
  node.addEventListener('focusin', (event) => event.stopPropagation());
  refresh();
  return node;
}

// The quick choices, written out per cell.
function asCells(table, mode) {
  const cells = {};
  table.cells.forEach((row, r) => row.forEach(({ header }, c) => {
    const top = r === 0 && mode !== 'column', side = c === 0 && mode !== 'row';
    const wanted = top && side ? 'Both' : top ? 'Column' : side ? 'Row' : header === '?' ? (c ? 'Column' : 'Row') : header;
    if (wanted !== header) cells[`${r},${c}`] = wanted;
  }));
  return Object.keys(cells).length ? { cells } : undefined;
}

const perCell = new Set(); // tables of which the cells are shown

function tablesPanel() {
  return [
    paragraph('', 'Say which cells are headers, so that a screen reader can read them along with the other cells. For tables with several header rows or merged cells, choose per cell.'),
    el('ul', { className: 'entries' }, ...items.tables.map((table, i) => {
      const now = table.headerRow ? (table.headerColumn ? 'first row and column' : 'first row') : table.headerColumn ? 'first column' : table.headers ? plural(table.headers, 'cell', 'cells') : 'none';
      const choice = el('select', { id: newId() }, el('option', { value: '', textContent: `Leave as it is (${now})` }),
        ...[['row', 'First row'], ['column', 'First column'], ['both', 'First row and first column'], ...(table.cells ? [['cells', 'Choose per cell']] : [])].map(([value, textContent]) => el('option', { value, textContent })));
      const preview = el('div');
      const draw = () => {
        choice.value = perCell.has(table.id) ? 'cells' : edits.tables[table.id] ?? '';
        preview.replaceChildren(perCell.has(table.id) ? cellChoice(table)
          : el('div', { className: 'table-wrap' }, el('table', {}, el('tbody', {}, ...table.preview.map((row) => el('tr', {}, ...row.map((textContent) => el('td', { textContent }))))))));
      };
      choice.addEventListener('change', () => {
        const before = edits.tables[table.id];
        perCell[choice.value === 'cells' ? 'add' : 'delete'](table.id);
        set('tables', table.id, choice.value === 'cells' ? before && asCells(table, before) : choice.value || undefined);
        draw();
      });
      draw();
      const row = entry(table, `Table ${i + 1}: ${plural(table.rows, 'row', 'rows')}, ${plural(table.columns, 'column', 'columns')}`,
        el('div', { className: 'choice' }, el('label', { htmlFor: choice.id, textContent: 'Header cells' }), choice), preview);
      row.dataset.id = table.id;
      return row;
    }), items.tables.length ? null : el('li', { textContent: 'This PDF has no tagged tables.' })),
  ];
}

// ---- Tagged content ----

const KIND_NAMES = { H: 'Heading', P: 'Paragraph', L: 'List', LI: 'List item', Figure: 'Image', Formula: 'Formula', Table: 'Table', TOC: 'Table of contents', Title: 'Title', Caption: 'Caption', Link: 'Link' };
const OWN_PANEL = { Figure: 'Images', Formula: 'Images', Table: 'Tables', L: 'Lists' };

// The text that an item was joined to, or the item itself.
function joinRoot(item) {
  const [, first] = /^join:(\d+)$/.exec(edits.headings[item] ?? '') ?? [];
  return first === undefined ? item : joinRoot(Number(first));
}
const belongsTo = (item, other) => [item.id, ...item.inside].some((part) => joinRoot(part) === other.id);

// The items on the same page that this one can change places with, itself included.
const neighbours = (item) => (item.group === null ? [] : items.tagged.filter((other) =>
  other.group === item.group && other.page === item.page && joinRoot(other.id) === other.id));

// Moves an item with everything inside it to the place of another, and keeps the headings in the same order.
function moveItem(item, to) {
  const list = neighbours(item);
  const side = to < list.indexOf(item) ? 'before' : 'after';
  const target = list[to];
  const moving = items.tagged.filter((other) => belongsTo(other, item));
  const rest = items.tagged.filter((other) => !moving.includes(other));
  rest.splice(side === 'before' ? rest.indexOf(target) : rest.findLastIndex((other) => belongsTo(other, target)) + 1, 0, ...moving);
  items.tagged = rest;
  // Moving the same item again replaces its last move.
  if (edits.moves.at(-1)?.[0] === item.id) edits.moves.pop();
  edits.moves.push([item.id, side, target.id]);
  const order = new Map(rest.map((other, i) => [other.id, i]));
  let last = -1;
  const keys = new Map(items.blocks.map((block) => [block, last = order.get(block.id) ?? last]));
  items.blocks.sort((a, b) => keys.get(a) - keys.get(b));
  if (scan.repair.outlineMade && moving.some((other) => items.blocks.some((block) => block.id === other.id && isHeading(block)))) edits.outline = true;
  changed();
}

const lacksType = (block) => !/^(P|H\d?)$/.test(block.level) && !edits.headings[block.id];

// Proposes paragraphs and list items for text without a type. Pieces on the same line, or close below each other, belong together.
function proposeTypes() {
  const starts = [];
  let last;
  for (const block of items.blocks.filter(lacksType)) {
    const [above, below] = [last?.box, block.box];
    const close = last && !wasMoved(block.id) && !wasMoved(last.id) && block.joinTo === last.id && block.page === last.page && !block.bullet && above && below
      && below[1] - (above[1] + above[3]) < 1.1 * Math.min(above[3], below[3]) && below[1] + below[3] > above[1];
    if (close) edits.headings[block.id] = `join:${last.id}`;
    else starts.push(block);
    last = block;
  }
  starts.forEach((block, i) => {
    edits.headings[block.id] = block.bullet && (starts[i - 1]?.bullet || starts[i + 1]?.bullet) ? 'LI' : 'P';
  });
  return starts.length;
}

function taggedPanel() {
  if (!items.tagged.length) return [paragraph('', 'This PDF has no tagged content.')];
  const blocks = new Map(items.blocks.map((block) => [block.id, block]));
  const numbers = [...new Set(items.tagged.map((item) => item.page))].filter(Boolean).sort((a, b) => a - b);
  const pages = el('select', { id: newId() });
  const list = el('ol', { className: 'entries tagged' });
  const here = () => items.tagged.filter((item) => item.page === shownPage);

  const spoken = (item) => (item.text || item.alt ? `“${short(item.text || item.alt)}”` : (KIND_NAMES[item.kind] ?? 'other content').toLowerCase());

  // Buttons and a number to change the place in the reading order.
  function placeChoice(item, focus) {
    if (joinRoot(item.id) !== item.id) return paragraph('muted', 'Moves along with the text before it.');
    const all = neighbours(item), at = all.indexOf(item);
    if (all.length < 2) return null;
    const move = (to, on) => {
      moveItem(item, to);
      draw({ item, on });
      const now = neighbours(item), place = now.indexOf(item);
      $('message').textContent = place ? `Now number ${place + 1}, read after ${spoken(now[place - 1])}.` : `Now read first ${item.kind === 'LI' ? 'in this list' : 'on this page'}.`;
    };
    const button = (on, textContent, to) => {
      const node = el('button', { type: 'button', className: 'quiet', textContent });
      node.setAttribute('aria-label', `${textContent}: ${spoken(item)}`);
      const off = to < 0 || to >= all.length;
      node.setAttribute('aria-disabled', String(off));
      node.addEventListener('click', () => { if (!off) move(to, on); });
      if (focus?.item === item && focus.on === on) focus.node = node;
      return node;
    };
    const number = el('input', { type: 'number', id: newId(), min: 1, max: all.length, value: at + 1 });
    if (focus?.item === item && focus.on === 'number') focus.node = number;
    number.addEventListener('change', () => {
      const to = Math.min(Math.max(Math.round(Number(number.value)) || at + 1, 1), all.length) - 1;
      if (to === at) number.value = at + 1;
      else move(to, 'number');
    });
    return el('div', { className: 'choice' }, el('label', { htmlFor: number.id, textContent: item.kind === 'LI' ? 'Place in this list' : 'Read as number' }), number,
      button('up', 'Earlier', at - 1), button('down', 'Later', at + 1));
  }

  const draw = (focus) => {
    pages.replaceChildren(...(numbers.includes(shownPage) ? [] : [el('option', { value: '', textContent: `Page ${shownPage} (no tagged content)` })]),
      ...numbers.map((value) => el('option', { value, textContent: `Page ${value}` })));
    pages.value = numbers.includes(shownPage) ? shownPage : '';
    list.replaceChildren(...here().map((item) => {
      const block = blocks.get(item.id);
      const name = KIND_NAMES[item.kind] ?? (/^H\d$/.test(item.kind) ? `Heading ${item.kind[1]}` : item.text ? 'Text without a type' : 'Other content');
      const text = item.alt || item.text || (item.kind === 'Figure' ? 'No description' : /^(H\d?|P|LI)$/.test(item.kind) ? '(no text)' : '');
      const row = entry(item, text ? `${name}: ${text}` : name,
        block ? levelChoice(block, () => draw({ item, on: 'level' })) : null, placeChoice(item, focus));
      if (focus?.item === item && focus.on === 'level') focus.node = row.querySelector('select');
      row.querySelector('strong').replaceChildren(el('span', { className: 'kind', textContent: name }), text);
      if (OWN_PANEL[item.kind]) {
        const open = el('button', { type: 'button', className: 'quiet', textContent: `Correct under ${OWN_PANEL[item.kind]}` });
        open.addEventListener('click', () => openTab(tabs.find((tab) => tab.label === OWN_PANEL[item.kind]), item.id));
        row.append(open);
      }
      Object.assign(row.dataset, { kind: item.kind, depth: item.depth });
      return row;
    }));
    if (!list.children.length) list.append(el('li', { textContent: 'This page has no tagged content.' }));
    focus?.node?.focus(); // also shows its new number on the page
  };
  numbering = () => {
    const first = here().find((item) => item.group === 'top');
    return first ? neighbours(first) : [];
  };
  const showAll = () => show(shownPage, here().map((item) => item.box), true);
  pages.addEventListener('change', () => { if (pages.value) { show(Number(pages.value)); showAll(); } });
  const propose = el('button', { type: 'button', className: 'quiet', textContent: 'Propose types for all text without one' });
  propose.addEventListener('click', () => {
    const made = proposeTypes();
    changed();
    draw();
    pages.focus();
    proposal.hidden = true;
    $('message').textContent = `${plural(made, 'paragraph or list item', 'paragraphs and list items')} proposed. Check them on every page before saving.`;
  });
  const proposal = el('div', { className: 'choice', hidden: !items.blocks.some(lacksType) }, propose);
  onPage = () => draw();
  draw();
  showAll();
  return [
    paragraph('', 'This is what a screen reader reads, in this order. Check on the page that the order is logical and that everything is what it says it is. The numbers on the page show the order. The number in the button above counts text whose tag doesn’t say whether it is a paragraph, a heading or something else.'),
    el('div', { className: 'choice' }, el('label', { htmlFor: pages.id, textContent: 'Show' }), pages),
    proposal,
    list,
    paragraph('muted', 'List items that follow each other become one list. Changing the order doesn’t change how the page looks.'),
  ];
}

// ---- Untagged content ----

// Each page gets its pieces in `order`: the reading order, together with the existing tags (`anchor`) on that page.
// A piece is one or more parts, the smallest things that can be chosen.
function readLoose() {
  return items.untagged.map(({ page, parts, groups, anchors }) => {
    const pieces = groups.map(({ parts: ids, slot }) => ({ ...makePiece(page, ids.map((part) => ({ part, ...parts[part] }))), slot }));
    const top = ({ boxes }) => Math.min(1, ...boxes.map((box) => box[1]));
    pieces.sort((a, b) => top(a) - top(b));
    const order = [...Array(anchors.length + 1).keys()].flatMap((slot) => [
      ...(slot ? [{ anchor: anchors[slot - 1] }] : []), ...pieces.filter((piece) => piece.slot === slot)]);
    return { page, order, get pieces() { return this.order.filter((item) => !item.anchor); } };
  });
}

function makePiece(page, parts, as = '', alt = '') {
  return { page, parts, as, alt, boxes: parts.map((part) => part.box).filter(Boolean),
    kind: ['mixed', 'text', 'graphics', 'shapes', 'blank'].find((kind) => parts.some((part) => part.kind === kind)),
    text: parts.map((part) => part.text).filter(Boolean).join(' ') };
}

function looseChoices() {
  return loosePages.flatMap(({ page, order }) => {
    let slot = 0;
    return order.flatMap((item) => {
      if (item.anchor) slot++;
      return item.as ? [{ page, slot, as: item.as, alt: item.as === 'Figure' ? item.alt.trim() : '', parts: item.parts.map(({ part }) => part) }] : [];
    });
  });
}

const short = (text) => (text.length > 60 ? `${text.slice(0, 60)}…` : text);
const canTag = ({ kind }) => kind !== 'blank' && kind !== 'mixed';
const isTagged = (item) => item.anchor || (item.as && item.as !== 'Artifact');
const TAG_NAMES = { Table: 'a table', L: 'a list', Figure: 'an image', TOC: 'the table of contents' };
const nameOf = ({ anchor, text, kind }) => (anchor ? (anchor.text ? `“${short(anchor.text)}”` : TAG_NAMES[anchor.kind] ?? 'other content')
  : text ? `“${short(text)}”` : kind === 'shapes' ? 'the shapes' : 'the image');

function pieceTitle({ kind, text, parts }) {
  const count = parts.reduce((sum, part) => sum + part.count, 0);
  if (kind === 'blank') return 'Only spaces or nothing visible';
  if (kind === 'text') return `Text: “${text.length > 200 ? `${text.slice(0, 200)}…` : text}”`;
  if (kind === 'shapes') return count === 1 ? 'Line, shape or background' : `${count} lines or shapes`;
  return text ? `Block with text: “${short(text)}”` : 'Picture or block';
}

function untaggedPanel() {
  if (!loosePages.length) return [paragraph('', 'All content is tagged or marked as decoration.')];
  const pages = el('select', { id: newId() });
  const list = el('ul', { className: 'entries' });
  const bulk = el('div');
  const everywhere = el('div', { className: 'choice' }, 'Mark as decoration on every page:');
  const here = () => loosePages.find(({ page }) => page === shownPage);
  const say = (text) => { $('message').textContent = text; };

  function refresh() {
    changed();
    const open = (page) => page.pieces.filter((piece) => !piece.as).length;
    const current = here();
    pages.replaceChildren(...(current ? [] : [el('option', { value: '', textContent: `Page ${shownPage} (no untagged content)` })]),
      ...loosePages.map((page) => el('option', { value: page.page, textContent: `Page ${page.page} (${open(page) ? `${open(page)} to do` : 'done'})` })));
    pages.value = current ? shownPage : '';
    for (const button of bulk.querySelectorAll('button')) button.hidden = !button.targets().length;
    everywhere.hidden = [...everywhere.querySelectorAll('button')].every((button) => button.hidden);
  }

  function draw(focus) {
    const { order = [], pieces = [] } = here() ?? {};
    let focused;
    list.replaceChildren(...pieces.map((piece, i) => {
      const next = pieces[i + 1];
      const title = pieceTitle(piece);
      const role = el('select', { id: newId() }, el('option', { value: '', textContent: 'Choose…' }),
        ...(canTag(piece) ? ROLES : ROLES.slice(0, 1)).map(([value, textContent]) => el('option', { value, textContent })));
      role.value = piece.as;
      role.addEventListener('change', () => { piece.as = role.value; refresh(); draw({ piece, on: 'role' }); });
      const button = (on, textContent, action, off = false) => {
        const node = el('button', { type: 'button', className: 'quiet', textContent });
        node.setAttribute('aria-label', `${textContent}: ${title}`);
        node.setAttribute('aria-disabled', String(off));
        node.addEventListener('click', () => { if (!off) action(); });
        if (focus?.piece === piece && focus.on === on) focused = node;
        return node;
      };
      if (focus?.piece === piece && focus.on === 'role') focused = role;

      const at = order.indexOf(piece);
      const before = order.slice(0, at).findLastIndex(isTagged);
      const after = order.findIndex((item, n) => n > at && isTagged(item));
      const move = (to, on) => {
        order.splice(at, 1);
        order.splice(to, 0, piece);
        refresh();
        draw({ piece, on });
        const above = order.slice(0, to).findLast(isTagged);
        say(above ? `Now read after ${nameOf(above)}.` : 'Now read first on this page.');
      };
      const replace = (removed, made) => {
        order.splice(at, 1, ...made);
        for (const item of removed) order.splice(order.indexOf(item), 1);
        refresh();
        draw({ piece: made[0], on: 'role' });
        show(piece.page, made[0].boxes);
      };

      const alt = el('textarea', { id: newId(), rows: 2, maxLength: 2000, value: piece.alt });
      alt.addEventListener('input', () => { piece.alt = alt.value; });
      return entry(piece, title,
        el('div', { className: 'choice' }, el('label', { htmlFor: role.id, textContent: 'This is' }), role,
          piece.parts.length > 1 ? button('split', piece.kind === 'text' ? 'Split into lines' : 'Split', () => {
            replace([], piece.parts.map((part) => makePiece(piece.page, [part], piece.as)));
            say(`Split into ${piece.parts.length}.`);
          }) : '',
          next && canTag(piece) && canTag(next) ? button('join', 'Join with the next', () => {
            replace([next], [makePiece(piece.page, [...piece.parts, ...next.parts], piece.as, [piece.alt, next.alt].filter(Boolean).join(' '))]);
            say('Joined.');
          }) : ''),
        piece.as === 'Figure' ? el('div', {}, el('label', { htmlFor: alt.id, textContent: 'Description: what does it tell the reader?' }), alt) : null,
        isTagged(piece) ? el('div', { className: 'choice' },
          el('span', { textContent: before < 0 ? 'Read first on this page.' : `Read after ${nameOf(order[before])}.` }),
          button('up', 'Earlier', () => move(before, 'up'), before < 0),
          button('down', 'Later', () => move(after, 'down'), after < 0)) : null);
    }));
    if (!pieces.length) list.append(el('li', { textContent: 'This page has no untagged content.' }));
    focused?.focus();
  }

  const mark = (label, targets) => {
    const node = el('button', { type: 'button', className: 'quiet', textContent: label });
    node.targets = targets;
    node.addEventListener('click', () => {
      const found = targets();
      for (const piece of found) piece.as = 'Artifact';
      refresh();
      draw();
      // The button is gone now, so keyboard users go on from the list of pages.
      pages.focus();
      say(`${plural(found.length, 'item', 'items')} marked as decoration.`);
    });
    return node;
  };
  bulk.append(mark('Mark the rest of this page as decoration', () => (here()?.pieces ?? []).filter((piece) => !piece.as)));
  for (const [kind, label] of Object.entries(KINDS)) {
    const targets = () => loosePages.flatMap((page) => page.pieces).filter((piece) => !piece.as && piece.kind === kind);
    if (!targets().length) continue;
    const button = mark(label[0].toUpperCase() + label.slice(1), targets);
    button.setAttribute('aria-label', `${button.textContent}: mark as decoration on every page`);
    everywhere.append(button);
  }

  bulk.append(everywhere);

  const showAll = () => show(shownPage, here()?.pieces.flatMap((piece) => piece.boxes), true);
  pages.addEventListener('change', () => { if (pages.value) { show(Number(pages.value)); showAll(); } });
  if (!here()) show((loosePages.find((page) => page.pieces.some((piece) => !piece.as)) ?? loosePages[0]).page);
  onPage = () => { refresh(); draw(); };
  onPage();
  showAll();
  return [
    paragraph('', 'This content isn’t in the tags, so screen readers may skip or misread it. Say what each piece is. Lines, backgrounds and repeated page numbers are usually decoration.'),
    el('div', { className: 'choice' }, el('label', { htmlFor: pages.id, textContent: 'Show' }), pages),
    bulk,
    list,
    paragraph('muted', 'List items that follow each other become one list. A block is stored in the PDF as one whole, so it can’t be split.'),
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
const COVERED_2 = /^(5-1|8\.2\.2-1|8\.2\.5\.12-1|8\.2\.5\.26-[56]|8\.2\.5\.28\.2-1|8\.4\.4-1|8\.11\.1-1)$/; // the same for PDF/UA-2 and WTPDF
const otherIssues = () => scan.issues.filter((issue) => !(scan.profile === 'ua1' ? COVERED : COVERED_2).test(issue.id));

function otherPanel() {
  const others = otherIssues();
  return [
    paragraph('', others.length ? 'These can’t be solved on this screen. This is how to fix them in the source document or a PDF editor.' : 'Nothing else was found by the automated checks.'),
    el('ul', { className: 'entries' }, ...others.map((issue) => el('li', { className: 'entry' },
      el('strong', { textContent: issue.title }), paragraph('muted', plural(issue.count, 'place', 'places'), issue.pages.length ? `, page ${issue.pages.slice(0, 10).join(', ')}${issue.pages.length > 10 ? ' and more' : ''}` : ''), issue.fix))),
    paragraph('', 'Also go through the WCAG checklist, for what software can’t judge.'),
  ];
}

// What the tool already knows about points of the checklist.
const facts = () => ({
  '1.1.1': items.images.some(lacksText) ? `${plural(items.images.filter(lacksText).length, 'image has', 'images have')} no description.` : items.images.length ? '' : 'This PDF has no tagged images.',
  '1.3.1': loosePages.length ? 'Some content isn’t tagged. See Untagged content.' : '',
  '2.4.2': guess('title') ? `The title “${items.title}” was guessed from the file name.` : `The title is “${edits.title ?? items.title}”.`,
  '2.4.6': skipped().size ? 'Heading levels are skipped.' : '',
  '3.1.1': guess('lang') ? 'The language was guessed from the text.' : '',
});

// The number after each name is what still needs attention.
const tabs = [
  ['Images', imagesPanel, () => items.images.filter(lacksText).length],
  ['Headings', headingsPanel, () => skipped().size],
  ['Lists', listsPanel, () => openSuggestions().length],
  ['Tables', tablesPanel, () => items.tables.filter((table) => headersMissing(table)).length],
  ['Links', () => wcag.linksPanel(), () => wcag.open.links()],
  ['Contrast', () => wcag.contrastPanel(), () => wcag.open.contrast()],
  ['Language', () => wcag.languagePanel(), () => wcag.open.language()],
  ['Tagged content', taggedPanel, () => items.blocks.filter(lacksType).length],
  ['Untagged content', untaggedPanel, () => loosePages.flatMap((page) => page.pieces).filter((piece) => !piece.as).length],
  ['Title and language', detailsPanel, () => guess('title') + guess('lang')],
  ['Other issues', otherPanel, () => otherIssues().length],
  ['WCAG checklist', () => wcag.checklistPanel(), () => wcag.open.checklist()],
].map(([label, draw, open]) => ({ label, draw, open, button: el('button', { type: 'button', className: 'quiet' }) }));

// `wanted` is the id of the item to go to.
function openTab(tab, wanted) {
  for (const { button } of tabs) button.setAttribute('aria-pressed', String(button === tab.button));
  onPage = numbering = undefined;
  wcag.leave();
  $('numbers').replaceChildren();
  $('panel').replaceChildren(el('h2', { textContent: tab.label }), ...tab.draw(wanted));
  const row = wanted !== undefined && $('panel').querySelector(`[data-id="${wanted}"]`);
  if (row) {
    row.querySelector('select, textarea:enabled, input')?.focus();
    row.scrollIntoView({ block: 'center' });
  }
}

$('save').addEventListener('click', () => runAction($('save'), $('message'), 'Saving and scanning…', async () => {
  if (!count()) throw new Error('There are no corrections to save yet.');
  if (wcag.problem()) throw new Error(wcag.problem());
  await wcag.finish();
  const { title = items.title, lang = items.lang, newLinks, phrases, ...rest } = edits;
  const plain = (found) => Object.values(found).map(({ boxes, ...words }) => words);
  const made = await api(`/api/scans/${id}/edits`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...rest, title, lang, newLinks: plain(newLinks), phrases: plain(phrases), colours: wcag.colours(), untagged: looseChoices() }),
  });
  saved = true;
  location.href = `/scan?id=${made.id}`;
}));

try {
  $('back').href = `/scan?id=${encodeURIComponent(id)}`;
  const [found, { criteria }] = await Promise.all([api(`/api/scans/${encodeURIComponent(id)}/review`), api('/api/config')]);
  ({ scan, items } = found);
  loosePages = readLoose();
  wcag = createWcagPanels({
    id, edits, set, changed, entry, show, newId, paragraph, items, scan, criteria, facts, reload: loadPicture, currentPage: () => shownPage,
    openTab: (label) => {
      const tab = tabs.find((other) => other.label === label);
      openTab(tab);
      tab.button.focus();
    },
  });
  $('name').textContent = `Review and fix: ${scan.name}`;
  document.title = `Review and fix: ${scan.name} – PDF accessibility checker`;
  $('tabs').append(...tabs.map((tab) => tab.button));
  for (const tab of tabs) tab.button.addEventListener('click', () => openTab(tab));
  $('review').hidden = false;
  $('status').textContent = items.hasTags
    ? 'The numbers show what still needs attention. Saving makes a new version; this one stays in the history.'
    : 'This PDF has no tags, so only its title and language can be corrected here, and loose content tagged by hand.';
  show(1);
  changed();
  openTab(tabs.find((tab) => tab.open()) ?? tabs[0]);
  wcag.measure();
} catch (error) {
  $('status').textContent = error.message;
}
