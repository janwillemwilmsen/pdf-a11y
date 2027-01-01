// The tags of the page that Darkline shows: what everything on it is, and the means to change that.
// Choices are collected and applied together, because each time the PDF is scanned and opened again.
import { api, el, plural } from './shared.js';
import { ROLES, canTag, looseChoices, nameOfKind, pieceTitle, readLoose, short } from './tagging.js';

const noEdits = () => ({ images: {}, headings: {}, lists: {}, tables: {} });
const option = ([value, textContent]) => el('option', { value, textContent });
let counter = 0;
const newId = () => `tag-${++counter}`;

// `post` talks to Darkline (see darkline/bridge.js), `saveFirst` saves what was changed there, `replace` opens a new version.
export function createTags({ root, post, saveFirst, replace, say, session }) {
  let scan, items, edits = noEdits(), loose = [], page = 1, active = false, loading, labels = true, busy = false, problem = '';

  const key = (row) => (row.piece ? `loose-${loose.find((one) => one.page === row.page).pieces.indexOf(row.piece)}` : `tag-${row.item.id}`);
  const count = () => Object.values(edits).reduce((sum, group) => sum + Object.keys(group).length, 0) + loose.flatMap((one) => one.pieces).filter((piece) => piece.as).length;
  const block = (item) => items.blocks.find((other) => other.id === item.id);
  const image = (item) => items.images.find((other) => other.id === item.id);
  const table = (item) => items.tables.find((other) => other.id === item.id);
  const levelOf = (item) => edits.headings[item.id] ?? block(item)?.level ?? item.kind;
  const isHeading = (level) => /^H\d?$/.test(level);

  // Everything on the page: what has no tag yet, and then the tags in reading order.
  const rows = () => [
    ...(loose.find((one) => one.page === page)?.pieces ?? []).map((piece) => ({ piece, page, boxes: piece.boxes })),
    ...items.tagged.filter((item) => item.page === page).map((item) => ({ item, page, boxes: [item.box].filter(Boolean) })),
  ];

  // ---- Keeping choices when the PDF was saved in Darkline meanwhile ----

  const near = (a, b) => (!a || !b ? a === b : a.every((value, i) => Math.abs(value - b[i]) < .01));
  function carryOver(before, old, oldLoose) {
    const same = (a, b) => a.kind === b.kind && a.page === b.page && a.text === b.text && (a.text || near(a.box, b.box));
    let lost = 0;
    for (const [group, chosen] of Object.entries(old)) {
      for (const [id, value] of Object.entries(chosen)) {
        const was = before.tagged.find((item) => item.id === Number(id));
        const found = was && items.tagged.filter((item) => same(item, was));
        const match = found?.find((item) => item.id === was.id) ?? (found?.length === 1 ? found[0] : null);
        if (match) edits[group][match.id] = value;
        else lost++;
      }
    }
    for (const was of oldLoose.flatMap((one) => one.pieces).filter((piece) => piece.as)) {
      const match = loose.find((one) => one.page === was.page)?.pieces.find((piece) => !piece.as && piece.kind === was.kind && piece.text === was.text && near(piece.boxes[0], was.boxes[0]));
      if (match) Object.assign(match, { as: was.as, alt: was.alt });
      else lost++;
    }
    if (lost) say(`${plural(lost, 'choice', 'choices')} about tags couldn’t be kept, because that part changed. Please choose again.`, true);
  }

  async function read() {
    const wanted = scan;
    const found = await api(`/api/scans/${wanted.id}/review`);
    if (wanted !== scan) return;
    const before = items, old = edits, oldLoose = loose;
    ({ items } = found);
    edits = noEdits();
    loose = readLoose(items);
    if (before) carryOver(before, old, oldLoose);
  }

  // The list is only made when someone needs it, because it takes a moment.
  function ready() {
    if (!scan.repair) return Promise.resolve(false);
    loading ??= read().then(() => true, (error) => {
      loading = null;
      problem = error.message;
      return false;
    });
    return loading;
  }

  // ---- The list ----

  function showInDarkline(row) {
    for (const node of root.querySelectorAll('li[aria-current]')) node.removeAttribute('aria-current');
    root.querySelector(`li[data-key="${key(row)}"]`)?.setAttribute('aria-current', 'true');
    post('show', { page: row.page, box: row.boxes.length ? union(row.boxes) : null });
  }

  function union(boxes) {
    const [left, top] = [0, 1].map((i) => Math.min(...boxes.map((box) => box[i])));
    return [left, top, Math.max(...boxes.map((box) => box[0] + box[2])) - left, Math.max(...boxes.map((box) => box[1] + box[3])) - top];
  }

  function change(group, item, value) {
    if (value === undefined) delete edits[group][item.id];
    else edits[group][item.id] = value;
    refresh();
  }

  const field = (label, control) => {
    control.id = newId();
    return el('div', { className: 'choice' }, el('label', { htmlFor: control.id, textContent: label }), control);
  };

  function description(value, onInput) {
    const text = el('textarea', { rows: 2, maxLength: 2000, value });
    text.addEventListener('input', () => onInput(text.value.trim()));
    return text;
  }

  function controls({ item, piece }) {
    if (piece) {
      const role = el('select', {}, option(['', 'Choose…']), ...(canTag(piece) ? ROLES : ROLES.slice(0, 1)).map(option));
      role.value = piece.as;
      const alt = field('Description', description(piece.alt, (text) => { piece.alt = text; }));
      alt.hidden = piece.as !== 'Figure';
      role.addEventListener('change', () => { piece.as = role.value; alt.hidden = piece.as !== 'Figure'; refresh(); });
      return [field('This is', role), alt];
    }
    const text = block(item), picture = image(item), grid = table(item);
    if (text) {
      const known = /^(P|H\d)$/.test(text.level);
      const level = el('select', {}, ...(known ? [] : [option([text.level, text.level === 'H' ? 'Heading without level' : 'Text without a type'])]),
        ...ROLES.filter(([value]) => value !== 'Figure' && (value !== 'Artifact' || text.canHide)).map(option));
      // Joining texts is done in Review and fix.
      level.value = levelOf(item);
      level.addEventListener('change', () => change('headings', item, level.value === text.level ? undefined : level.value));
      return [field('This is', level)];
    }
    if (picture) {
      const edit = edits.images[item.id];
      const alt = description(edit?.alt ?? picture.alt, () => update());
      const hide = el('input', { type: 'checkbox', id: newId(), checked: Boolean(edit?.decoration) });
      const update = () => {
        alt.disabled = hide.checked;
        const words = alt.value.trim();
        change('images', item, hide.checked ? { decoration: true } : words && words !== picture.alt ? { alt: words } : undefined);
      };
      alt.disabled = hide.checked;
      hide.addEventListener('change', update);
      return [field('Description', alt), picture.canHide ? el('div', { className: 'check' }, hide, el('label', { htmlFor: hide.id, textContent: 'Decoration, needs no description' })) : null];
    }
    if (grid) {
      const now = grid.headerRow ? (grid.headerColumn ? 'first row and column' : 'first row') : grid.headerColumn ? 'first column' : grid.headers ? plural(grid.headers, 'cell', 'cells') : 'none';
      const headers = el('select', {}, ...[['', `As it is (${now})`], ['row', 'First row'], ['column', 'First column'], ['both', 'First row and column']].map(option));
      headers.value = edits.tables[item.id] ?? '';
      headers.addEventListener('change', () => change('tables', item, headers.value || undefined));
      return [field('Header cells', headers)];
    }
    if (item.kind === 'L') {
      const list = el('select', {}, option(['', 'A list']), option(['paragraphs', 'Not a list, make paragraphs']));
      list.value = edits.lists[item.id] ?? '';
      list.addEventListener('change', () => change('lists', item, list.value || undefined));
      return [field('This is', list)];
    }
    return [];
  }

  function draw() {
    if (!active) return;
    if (!scan.repair) return prepare();
    if (!items) {
      root.replaceChildren(el('p', { className: problem ? 'error' : 'muted', textContent: problem || 'Reading the tags…' }));
      return;
    }
    const all = rows(), open = all.filter(({ piece }) => piece);
    const list = (found) => el('ul', { className: 'entries tagged' }, ...found.map((row) => {
      const { item, piece } = row;
      const title = piece ? pieceTitle(piece) : item.alt || item.text || (item.kind === 'Figure' ? 'No description' : isHeading(item.kind) || item.kind === 'P' ? '(no text)' : '');
      const go = el('button', { type: 'button', className: 'quiet', textContent: 'Show' });
      go.setAttribute('aria-label', `Show on the page: ${title || nameOfKind(item)}`);
      go.addEventListener('click', () => showInDarkline(row));
      const node = el('li', { className: 'entry' }, el('div', { className: 'entry-head' },
        el('strong', {}, piece ? '' : el('span', { className: 'kind', textContent: nameOfKind(item) }), short(title)), go), ...controls(row));
      Object.assign(node.dataset, { key: key(row), kind: item?.kind ?? '', depth: item?.depth ?? 0 });
      return node;
    }));

    const pages = el('select', {}, ...Array.from({ length: items.pages }, (_, i) => {
      const left = loose.find((one) => one.page === i + 1)?.pieces.length;
      return option([i + 1, `Page ${i + 1}${left ? ` (${left} untagged)` : ''}`]);
    }));
    pages.value = page;
    pages.addEventListener('change', () => {
      page = Number(pages.value);
      post('show', { page, box: null });
      draw();
      root.querySelector('select')?.focus();
    });
    const names = el('input', { type: 'checkbox', id: newId(), checked: labels });
    names.addEventListener('change', () => { labels = names.checked; sendNames(); });
    const rest = el('button', { type: 'button', className: 'quiet', textContent: 'Mark all untagged here as decoration' });
    rest.addEventListener('click', () => {
      for (const { piece } of open) if (!piece.as) piece.as = 'Artifact';
      draw();
      root.querySelector('select')?.focus();
    });

    root.replaceChildren(
      field('Tags on', pages),
      el('div', { className: 'check' }, names, el('label', { htmlFor: names.id, textContent: 'Show names on the page. Click one to choose it.' })),
      ...(open.length ? [el('h3', { textContent: 'Not tagged yet' }), open.length > 1 ? rest : '', list(open)] : []),
      el('h3', { textContent: 'Read aloud in this order' }),
      all.length > open.length ? list(all.filter(({ item }) => item)) : el('p', { textContent: 'This page has no tagged content.' }),
      el('p', { className: 'muted' }, 'To change the order, join texts or choose headers per table cell, use ',
        el('a', { href: `/review?id=${scan.id}`, textContent: 'Review and fix' }), '. Apply your choices first.'),
      el('div', { className: 'apply' }, apply, undo));
    refresh();
  }

  // ---- The names on the page ----

  const BADGES = { Artifact: '–', Figure: 'Image', Formula: 'Form.', L: 'List' };
  function sendNames() {
    if (!active || !items || !labels) return post('names', { page: 1, names: [] });
    post('names', { page, names: rows().filter(({ boxes }) => boxes.length).map((row) => {
      const { item, piece } = row;
      const level = piece ? piece.as : edits.images[item.id]?.decoration ? 'Artifact' : levelOf(item);
      const changed = piece ? piece.as : Object.values(edits).some((group) => item.id in group);
      const known = /^(P|H\d?|LI|Table|TOC|Link)$/.test(level);
      return { key: key(row), box: union(row.boxes), name: BADGES[level] ?? (known ? level : piece ? '?' : 'Text'), state: changed ? 'changed' : piece ? 'loose' : 'tagged', wide: item?.kind === 'L' };
    }) });
  }

  // ---- Applying ----

  const apply = el('button', { type: 'button', className: 'button' });
  const undo = el('button', { type: 'button', className: 'quiet', textContent: 'Undo choices' });
  function refresh() {
    const total = items ? count() : 0;
    apply.textContent = total ? `Apply ${plural(total, 'change', 'changes')}` : 'No changes yet';
    apply.setAttribute('aria-disabled', String(!total || busy));
    undo.hidden = !total;
    sendNames();
  }
  undo.addEventListener('click', () => {
    edits = noEdits();
    loose = readLoose(items);
    draw();
    root.querySelector('select')?.focus();
  });

  async function work(text, action) {
    if (busy) return;
    busy = true;
    try {
      await saveFirst();
      say(text);
      await action();
    } catch (error) {
      say(error.message, true);
    } finally {
      busy = false;
      draw();
    }
  }

  apply.addEventListener('click', () => {
    if (!items || !count()) return;
    work('Applying the tags and scanning…', async () => {
      await ready(); // saving in Darkline made a new version, with its own list
      if (!count()) throw new Error('None of the choices fit the changed PDF. Please choose again.');
      const levels = Object.entries(edits.headings).some(([id, level]) => isHeading(level) || isHeading(items.blocks.find((one) => one.id === Number(id))?.level));
      const made = await api(`/api/scans/${scan.id}/edits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...edits, session, untagged: looseChoices(loose),
          title: items.title || scan.repair.title.value, lang: items.lang || scan.repair.lang.value,
          outline: Boolean(scan.repair.outlineMade && levels), // bookmarks that this tool made stay in step
        }),
      });
      items = undefined; // the choices are in the PDF now
      edits = noEdits();
      loose = [];
      await replace(made, page);
    });
  });

  // Files get their automatic repairs first, because tagging by hand goes on from there.
  function prepare() {
    const button = el('button', { type: 'button', className: 'button', textContent: 'Prepare this file' });
    button.addEventListener('click', () => work('Preparing and scanning…', async () => replace(await api(`/api/scans/${scan.id}/repair`, { method: 'POST' }), page)));
    root.replaceChildren(
      el('p', { textContent: scan.about?.tagged === false
        ? 'This PDF has no tags yet. Preparing it adds a first proposal, which you then check and correct here.'
        : 'Preparing fills in what software can, such as the title and the language. After that you can change the tags here.' }),
      el('p', { className: 'muted', textContent: 'This makes a new version. The one you have now stays.' }), button);
  }

  // ---- For edit.js ----

  const SOLVED = { ua1: /^(7\.1-3|7\.3-1|7\.4\..*|7\.5-.*)$/, other: /^(8\.2\.2-1|8\.2\.5\.12-1|8\.2\.5\.26-[56]|8\.2\.5\.28\.2-1)$/ };
  function rowAt(place) {
    page = place.page;
    if (place.tags?.length) {
      for (const id of place.tags) {
        const item = items.tagged.find((other) => other.id === id);
        if (item && (block(item) || image(item) || table(item) || item.kind === 'L')) {
          page = item.page;
          return rows().find((row) => row.item === item);
        }
      }
      return null;
    }
    if (!place.box) return null;
    const [x, y] = [place.box[0] + place.box[2] / 2, place.box[1] + place.box[3] / 2];
    const around = ([left, top, width, height]) => x >= left - .005 && x <= left + width + .005 && y >= top - .005 && y <= top + height + .005;
    const size = ({ boxes }) => { const [, , width, height] = union(boxes); return width * height; };
    return rows().filter((row) => row.piece && row.boxes.some(around)).sort((a, b) => size(a) - size(b))[0];
  }

  function focusRow(row) {
    draw();
    const node = row && root.querySelector(`li[data-key="${key(row)}"]`);
    if (!node) return false;
    node.scrollIntoView({ block: 'center' });
    (node.querySelector('select, textarea:enabled, input') ?? node.querySelector('button')).focus({ preventScroll: true });
    showInDarkline(row);
    return true;
  }

  return {
    // Another version of the PDF is open.
    load(next) {
      scan = next;
      loading = null;
      problem = '';
      if (active || count()) ready().then(draw);
      else items = undefined;
      draw();
    },
    open(wanted = page) {
      active = true;
      page = wanted;
      draw();
      if (!items) ready().then(draw);
    },
    close() {
      active = false;
      sendNames();
    },
    turnTo(next) { // a person scrolled Darkline to another page
      if (next === page) return;
      page = next;
      draw();
    },
    picked(wanted) {
      const row = items && rows().find((one) => key(one) === wanted);
      if (row) focusRow(row);
    },
    canFix: (issue, place) => Boolean(place.box || place.tags?.length) && (scan.profile === 'ua1' ? SOLVED.ua1 : SOLVED.other).test(issue.id),
    async fix(place) {
      active = true;
      page = place.page;
      draw();
      if (!scan.repair) return;
      if (await ready() && !focusRow(rowAt(place))) say('This place has no tag that can be changed here. Try Review and fix.', true);
    },
    sendNames,
    pending: () => (items ? count() : 0),
    isBusy: () => busy,
  };
}
