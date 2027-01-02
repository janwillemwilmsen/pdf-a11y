// What is in the PDF: everything on the page that Darkline shows, or all headings, images, tables and lists.
// Every item starts with its tag, which a person can change there. Only what needs attention gets a label.
import { el, plural } from './shared.js';
import { createCells } from './cells.js';
import { PLACES, ROLES, canTag, makePiece, nameOfKind, pieceTitle, setCurrent, short, solvedIn } from './tagging.js';

const KINDS = {
  shapes: 'lines, shapes and backgrounds',
  blank: 'spaces and invisible content',
  graphics: 'pictures and blocks',
  mixed: 'blocks with decoration inside',
  text: 'text',
};
const TAG_NAMES = { Table: 'a table', L: 'a list', Figure: 'an image', TOC: 'the table of contents' };
const LIMIT = 150; // rows at a time, which keeps long documents quick
const isTagged = (one) => one.anchor || (one.as && one.as !== 'Artifact');
const option = ([value, textContent]) => el('option', { value, textContent });
const paragraph = (className, ...content) => el('p', { className }, ...content);
let counter = 0;
const newId = () => `item-${++counter}`;

export function createContent({ root, model, post, say, page: { current: currentPage, turn }, showIssue }) {
  let view = PLACES.content[0], names = true, limit = LIMIT, chosen = null;
  let looseOpen = false; // the untagged content of the page, which starts folded
  let allTexts = false, allImages = false; // "also show…" under Headings and Images
  let allSet = false; // whether a person decided about `allImages`
  const perCell = new Set(); // tables of which the cells are shown
  const notLists = new Set(); // suggestions that a person turned down
  const touched = new Set(); // rows that show everything that can be done with them
  const show = (page, boxes) => post('show', { page, boxes: boxes?.length ? boxes : null });
  const cells = createCells({ model, show });

  // ---- Items ----

  const keyOf = (one) => (one.parts ? `loose:${one.page}:${one.parts.map(({ part }) => part).join('-')}` : `tag:${one.id}`);
  const boxesOf = (one) => (one.boxes ?? [one.box]).filter(Boolean);
  const byId = (list, id) => list.find((one) => one.id === id);
  // Everything known about a tag. Not all are in the list of the page: a table inside a table, for example.
  const tagOf = (one, kind) => byId(model.items.tagged, one.id) ?? { group: null, inside: [], depth: 0, text: '', alt: '', kind, ...one };
  const pageOfLoose = (piece) => model.loose.find((one) => one.page === piece.page);
  const isPicture = (item) => item.kind === 'Figure' || item.kind === 'Formula';
  const levelOf = (item) => (model.edits.images[item.id]?.decoration ? 'Artifact' : model.levelOf(item));
  const altOf = (item) => model.edits.images[item.id]?.alt ?? byId(model.items.images, item.id)?.alt ?? '';
  const lacksText = (item) => ['Figure', 'Formula'].includes(levelOf(item)) && !altOf(item);
  const lacksType = (block) => !/^(P|H\d?)$/.test(block.level) && !model.edits.headings[block.id];

  // Headings that skip a level, such as heading 3 after heading 1.
  function skipped() {
    const found = new Set();
    let previous = 0;
    for (const block of model.items.blocks) {
      const level = model.isHeading(block) && Number(model.levelOf(block)[1]);
      if (!level) continue;
      if (level > previous + 1) found.add(block.id);
      previous = level;
    }
    return found;
  }

  // What veraPDF reported, by the key of the row it belongs to.
  let reported = new Map(), wrongLevels = new Set();
  function findReported() {
    reported = new Map();
    const rows = new Set(model.items.tagged.map((item) => item.id));
    for (const issue of model.scan.issues) {
      (model.places[issue.id] ?? []).forEach((place, i) => {
        if (!place) return;
        const tag = place.tags?.find((id) => rows.has(id));
        const key = tag === undefined ? !place.tags?.length && place.box && (([piece]) => piece && keyOf(piece))(piecesAt(place)) : `tag:${tag}`;
        if (!key) return;
        if (!reported.has(key)) reported.set(key, new Map());
        if (!reported.get(key).has(issue.id)) reported.get(key).set(issue.id, { title: issue.title, i });
      });
    }
  }

  function piecesAt({ page, box }) {
    const [x, y] = [box[0] + box[2] / 2, box[1] + box[3] / 2];
    const around = ([left, top, width, height]) => x >= left - .005 && x <= left + width + .005 && y >= top - .005 && y <= top + height + .005;
    const size = ({ boxes }) => boxes.reduce((sum, [, , width, height]) => sum + width * height, 0);
    return (model.loose.find((one) => one.page === page)?.pieces ?? []).filter((piece) => piece.boxes.some(around)).sort((a, b) => size(a) - size(b));
  }

  // ---- One row ----

  const button = (textContent, action, { on, label, off = false } = {}) => {
    const node = el('button', { type: 'button', className: 'quiet', textContent });
    if (label) node.setAttribute('aria-label', label);
    if (on) node.dataset.on = on;
    if (off) node.setAttribute('aria-disabled', 'true');
    node.addEventListener('click', () => { if (!off) action(); });
    return node;
  };
  const field = (label, control, ...rest) => {
    control.id ||= newId();
    return el('div', { className: 'choice' }, el('label', { htmlFor: control.id, textContent: label }), control, ...rest);
  };
  const picker = (options, value, onChange, label) => {
    const node = el('select', { className: 'tag' }, ...options.map(option));
    node.value = value;
    node.dataset.on = 'tag';
    node.setAttribute('aria-label', label);
    node.addEventListener('change', () => onChange(node.value));
    return node;
  };
  const describe = (value, onInput) => {
    const text = el('textarea', { rows: 2, maxLength: 2000, value });
    text.addEventListener('input', () => onInput(text.value.trim()));
    return field('Description: what does it tell the reader?', text);
  };

  function row(one, { tag, title, labels = [], body = [], extra = [] }) {
    const key = keyOf(one);
    const go = el('button', { type: 'button', className: 'words', textContent: title || '(no text)' });
    go.setAttribute('aria-label', `Show on page ${one.page}: ${title || 'no text'}`);
    go.addEventListener('click', () => select(key, one));
    // That a piece isn't tagged is already what its menu says.
    const issues = [...reported.get(key) ?? []].filter(([id]) => !one.parts || solvedIn({ id }, model.scan.profile) !== 'This page').map(([id, { title: text, i }]) => {
      const chip = el('button', { type: 'button', className: 'label wrong', textContent: text });
      chip.setAttribute('aria-label', `Issue: ${text}. Show it in the list of issues`);
      chip.addEventListener('click', () => showIssue(id, i));
      return chip;
    });
    const node = el('li', { className: 'item' }, el('div', { className: 'item-head' }, tag, go),
      issues.length || labels.length ? el('div', { className: 'labels' }, ...issues, ...labels.map((label) => (typeof label === 'string' ? el('span', { className: 'label', textContent: label }) : label))) : null,
      ...body, extra.some(Boolean) ? el('div', { className: 'extra' }, ...extra.filter(Boolean)) : null);
    node.dataset.key = key;
    node.classList.toggle('touched', touched.has(key));
    setCurrent(node, key === chosen);
    node.addEventListener('focusin', () => { if (chosen !== key) select(key, one); });
    return node;
  }

  function select(key, one) {
    chosen = key;
    touched.add(key);
    for (const node of root.querySelectorAll('.item')) {
      setCurrent(node, node.dataset.key === key);
      if (node.dataset.key === key) node.classList.add('touched');
    }
    if (one.page) show(one.page, boxesOf(one));
  }

  const spoken = (item) => (item.text || item.alt ? `“${short(item.text || item.alt)}”` : nameOfKind(item).toLowerCase());

  // The place in the reading order.
  function placeChoice(item) {
    if (model.joinRoot(item.id) !== item.id) return paragraph('muted', 'Moves along with the text before it.');
    const all = model.neighbours(item), at = all.indexOf(item);
    if (all.length < 2 || at < 0) return null;
    const move = (to, on) => {
      model.move(item, to);
      draw({ key: keyOf(item), on });
      const now = model.neighbours(item), place = now.indexOf(item);
      say(place ? `Now number ${place + 1}, read after ${spoken(now[place - 1])}.` : `Now read first ${item.kind === 'LI' ? 'in this list' : 'on this page'}.`);
    };
    const number = el('input', { type: 'number', min: 1, max: all.length, value: at + 1 });
    number.dataset.on = 'number';
    number.addEventListener('change', () => {
      const to = Math.min(Math.max(Math.round(Number(number.value)) || at + 1, 1), all.length) - 1;
      if (to === at) number.value = at + 1;
      else move(to, 'number');
    });
    return field(item.kind === 'LI' ? 'Place in this list' : 'Read as number', number,
      button('Earlier', () => move(at - 1, 'up'), { on: 'up', label: `Read earlier: ${spoken(item)}`, off: at === 0 }),
      button('Later', () => move(at + 1, 'down'), { on: 'down', label: `Read later: ${spoken(item)}`, off: at === all.length - 1 }));
  }

  function tagRow(item) {
    const redraw = () => draw({ key: keyOf(item), on: 'tag' });
    const level = levelOf(item), block = byId(model.items.blocks, item.id);
    const title = item.text || (isPicture(item) ? item.alt || 'Image without a description' : '');
    const about = `Tag of ${spoken(item)}`;
    // A label of our own is only needed when veraPDF doesn't say the same.
    const told = (where) => [...reported.get(keyOf(item))?.keys() ?? []].some((id) => solvedIn({ id }, model.scan.profile) === where);
    const labels = [], body = [], extra = [placeChoice(item)];
    let tag;
    if (item.retag) {
      const own = block?.level ?? item.kind;
      const known = ROLES.some(([value]) => value === own);
      const joins = block && block.joinTo !== null && (level === `join:${block.joinTo}` || !(model.wasMoved(item.id) || model.wasMoved(block.joinTo)));
      const roles = ROLES.filter(([value]) => (value !== 'Artifact' || item.canHide) && (!(isPicture(item) && item.nested) || ['Artifact', 'Figure', 'P'].includes(value)));
      tag = picker([...(known ? [] : [[own, own === 'H' ? 'Heading without level' : isPicture(item) ? 'Formula' : 'Type unknown']]), ...roles,
        ...(joins ? [[`join:${block.joinTo}`, 'Part of the text before it']] : [])], level, (value) => {
        if (isPicture(item)) {
          model.set('images', item.id, value === 'Artifact' ? { decoration: true } : undefined);
          model.setLevel({ id: item.id, level: own }, value === 'Artifact' ? own : value);
        } else {
          if (value !== 'Figure') model.set('images', item.id, undefined);
          model.setLevel(block ?? item, value);
        }
        redraw();
      }, about);
      if (level === 'Figure' || level === 'Formula') {
        const old = byId(model.items.images, item.id)?.alt ?? '';
        const label = el('span', { className: 'label', textContent: 'No description', hidden: !lacksText(item) });
        if (!told('Images')) labels.push(label);
        body.push(describe(altOf(item), (alt) => {
          model.set('images', item.id, alt && alt !== old ? { alt } : undefined);
          label.hidden = !lacksText(item);
        }));
      }
      if (wrongLevels.has(item.id) && !told('Headings')) labels.push('Skips a level');
    } else if (item.kind === 'Table') {
      const table = byId(model.items.tables, item.id);
      const edit = model.edits.tables[item.id];
      if (table) {
        tag = picker([['', 'Table'], ['none', 'Not a table, make paragraphs']], edit === 'none' ? 'none' : '', (value) => {
          perCell.delete(item.id);
          model.set('tables', item.id, value || undefined);
          redraw();
        }, about);
        if (edit !== 'none') {
          const now = table.headerRow ? (table.headerColumn ? 'first row and column' : 'first row') : table.headerColumn ? 'first column' : table.headers ? plural(table.headers, 'cell', 'cells') : 'none';
          const headers = el('select', {}, ...[['', `As it is (${now})`], ['row', 'First row'], ['column', 'First column'], ['both', 'First row and column'], ...(table.cells ? [['cells', 'Choose per cell']] : [])].map(option));
          headers.value = perCell.has(item.id) || edit?.cells ? 'cells' : edit ?? '';
          headers.dataset.on = 'headers';
          headers.addEventListener('change', () => {
            const before = typeof edit === 'string' ? edit : null;
            perCell[headers.value === 'cells' ? 'add' : 'delete'](item.id);
            model.set('tables', item.id, headers.value === 'cells' ? before && cells.asCells(table, before) : headers.value || undefined);
            draw({ key: keyOf(item), on: 'headers' });
          });
          body.push(field(`${plural(table.rows, 'row', 'rows')}, ${plural(table.columns, 'column', 'columns')}. Headers`, headers));
          if (headers.value === 'cells') body.push(cells.cellChoice(table));
          if (cells.headersMissing(table) && !told('Tables')) labels.push('Headers unclear');
        }
      }
    } else if (item.kind === 'L') {
      const list = byId(model.items.lists, item.id);
      tag = picker([['', `List${list ? `, ${plural(list.count, 'item', 'items')}` : ''}`], ['paragraphs', 'Not a list, make paragraphs']], model.edits.lists[item.id] ?? '', (value) => {
        model.set('lists', item.id, value || undefined);
        redraw();
      }, about);
    }
    tag ??= el('span', { className: 'tag', textContent: nameOfKind(item) });
    const list = item.kind === 'L' && byId(model.items.lists, item.id);
    const node = row(item, { tag, title: list ? short(list.items.join(' · ')) : item.kind === 'Table' ? short(title) : title.length > 160 ? `${title.slice(0, 160)}…` : title, labels, body, extra });
    Object.assign(node.dataset, { kind: item.kind, depth: item.depth, level });
    return node;
  }

  // A piece of untagged content.
  function looseRow(piece) {
    const page = pageOfLoose(piece), { order, pieces } = page;
    const at = order.indexOf(piece), next = pieces[pieces.indexOf(piece) + 1];
    const title = pieceTitle(piece);
    const tag = picker([['', 'Not tagged'], ...(canTag(piece) ? ROLES : ROLES.slice(0, 1))], piece.as, (value) => {
      piece.as = value;
      model.changed();
      draw({ key: keyOf(piece), on: 'tag' });
    }, `Tag of ${title}`);
    const before = order.slice(0, at).findLastIndex(isTagged), after = order.findIndex((one, n) => n > at && isTagged(one));
    const nameOf = ({ anchor, text, kind }) => (anchor ? (anchor.text ? `“${short(anchor.text)}”` : TAG_NAMES[anchor.kind] ?? 'other content')
      : text ? `“${short(text)}”` : kind === 'shapes' ? 'the shapes' : 'the image');
    const move = (to, on) => {
      order.splice(at, 1);
      order.splice(to, 0, piece);
      model.changed();
      draw({ key: keyOf(piece), on });
      const above = order.slice(0, to).findLast(isTagged);
      say(above ? `Now read after ${nameOf(above)}.` : 'Now read first on this page.');
    };
    const replace = (removed, made, message) => {
      order.splice(at, 1, ...made);
      for (const one of removed) order.splice(order.indexOf(one), 1);
      model.changed();
      draw({ key: keyOf(made[0]), on: 'tag' });
      say(message);
    };
    return row(piece, {
      tag, title,
      body: piece.as === 'Figure' ? [describe(piece.alt, (text) => { piece.alt = text; })] : [],
      extra: [
        piece.parts.length > 1 || (next && canTag(piece) && canTag(next)) ? el('div', { className: 'choice' },
          piece.parts.length > 1 ? button(piece.kind === 'text' ? 'Split into lines' : 'Split', () => replace([], piece.parts.map((part) => makePiece(piece.page, [part], piece.as)), `Split into ${piece.parts.length}.`), { label: `Split: ${title}` }) : '',
          next && canTag(piece) && canTag(next) ? button('Join with the next', () => replace([next],
            [makePiece(piece.page, [...piece.parts, ...next.parts], piece.as, [piece.alt, next.alt].filter(Boolean).join(' '))], 'Joined.'), { label: `Join with the next: ${title}` }) : '') : null,
        isTagged(piece) ? el('div', { className: 'choice' }, el('span', { textContent: before < 0 ? 'Read first on this page.' : `Read after ${nameOf(order[before])}.` }),
          button('Earlier', () => move(before, 'up'), { on: 'up', label: `Read earlier: ${title}`, off: before < 0 }),
          button('Later', () => move(after, 'down'), { on: 'down', label: `Read later: ${title}`, off: after < 0 })) : null,
      ],
    });
  }

  // ---- The parts ----

  const check = (text, checked, onChange) => {
    const box = el('input', { type: 'checkbox', id: newId(), checked });
    box.addEventListener('change', () => onChange(box.checked));
    return el('div', { className: 'check' }, box, el('label', { htmlFor: box.id, textContent: text }));
  };
  const openPieces = (kind) => model.pieces().filter((piece) => !piece.as && (!kind || piece.kind === kind));
  function decorate(pieces) {
    for (const piece of pieces) piece.as = 'Artifact';
    model.changed();
    draw();
    root.querySelector('[aria-pressed=true]')?.focus();
    say(`${plural(pieces.length, 'item', 'items')} marked as decoration.`);
  }

  // Proposes paragraphs and list items for text without a type. Pieces on the same line, or close below each other, belong together.
  function proposeTypes() {
    const starts = [], { headings } = model.edits;
    let last;
    for (const block of model.items.blocks.filter(lacksType)) {
      const [above, below] = [last?.box, block.box];
      const close = last && !model.wasMoved(block.id) && !model.wasMoved(last.id) && block.joinTo === last.id && block.page === last.page && !block.bullet && above && below
        && below[1] - (above[1] + above[3]) < 1.1 * Math.min(above[3], below[3]) && below[1] + below[3] > above[1];
      if (close) headings[block.id] = `join:${last.id}`;
      else starts.push(block);
      last = block;
    }
    starts.forEach((block, i) => { headings[block.id] = block.bullet && (starts[i - 1]?.bullet || starts[i + 1]?.bullet) ? 'LI' : 'P'; });
    model.changed();
    draw();
    say(`${plural(starts.length, 'paragraph or list item', 'paragraphs and list items')} proposed. Check them on every page before you apply them.`);
  }

  function rows(found, make, { paged = true, empty }) {
    const nodes = [];
    let last = null;
    for (const one of found.slice(0, limit)) {
      if (paged && one.page !== last) nodes.push(el('li', { className: 'page-name', textContent: `Page ${one.page}` }));
      last = one.page;
      nodes.push(make(one));
    }
    return [nodes.length ? el('ul', { className: 'items' }, ...nodes) : paragraph('', empty),
      found.length > limit ? button(`Show more (${found.length - limit} left)`, () => { limit += LIMIT; draw(); }) : ''];
  }

  function looseBlock(pieces, alone) {
    const open = pieces.filter((piece) => !piece.as);
    const node = el('details', { className: 'loose', open: looseOpen || alone },
      el('summary', { textContent: open.length ? `${plural(open.length, 'piece isn’t', 'pieces aren’t')} tagged on this page` : 'Untagged content on this page: all chosen' }),
      paragraph('muted', 'Screen readers may skip this. Say what it is, or mark it as decoration.'),
      open.length > 1 ? button('Mark all of it as decoration', () => decorate(open)) : '', ...rows(pieces, looseRow, { paged: false }));
    node.addEventListener('toggle', () => { looseOpen = node.open; });
    return node;
  }

  const PARTS = {
    'This page': () => {
      const here = currentPage(), { items } = model;
      const pieces = model.loose.find((one) => one.page === here)?.pieces ?? [], found = items.tagged.filter((item) => item.page === here);
      const pages = el('select', {}, ...Array.from({ length: items.pages }, (_, i) => option([i + 1, `Page ${i + 1} of ${items.pages}`])));
      pages.value = here;
      pages.dataset.on = 'pages';
      pages.setAttribute('aria-label', 'Page');
      const go = (page, on) => { turn(page); show(page); draw(); root.querySelector(`[data-on=${on}]`)?.focus(); };
      pages.addEventListener('change', () => go(Number(pages.value), 'pages'));
      return [
        el('div', { className: 'choice' }, button('‹', () => go(here - 1, 'previous'), { on: 'previous', label: 'Previous page', off: here === 1 }), pages,
          button('›', () => go(here + 1, 'next'), { on: 'next', label: 'Next page', off: here === items.pages })),
        check('Show tags on the page', names, (on) => { names = on; sendNames(); }),
        items.blocks.some(lacksType) ? paragraph('', button('Propose types for all text without one', proposeTypes)) : '',
        pieces.length ? looseBlock(pieces, !found.length) : '',
        el('h3', { textContent: 'Read aloud in this order' }),
        ...rows(found, tagRow, { paged: false, empty: items.hasTags ? 'This page has no tagged content.' : 'This PDF has no tags yet.' }),
      ];
    },
    'Not tagged': () => {
      const found = model.pieces(), kinds = Object.entries(KINDS).filter(([kind]) => openPieces(kind).length);
      return [
        paragraph('muted', 'Screen readers may skip this or read it at the wrong moment. Lines, backgrounds and repeated page numbers are usually decoration.'),
        kinds.length ? el('div', { className: 'choice' }, 'Mark as decoration on every page:', ...kinds.map(([kind, label]) =>
          button(`${label[0].toUpperCase()}${label.slice(1)} (${openPieces(kind).length})`, () => decorate(openPieces(kind)), { label: `Mark as decoration on every page: ${label}` }))) : '',
        ...rows(found, looseRow, { empty: 'Everything is tagged or marked as decoration.' }),
      ];
    },
    Headings: () => {
      const found = model.items.blocks.filter((block) => allTexts || block.level.startsWith('H') || model.isHeading(block));
      return [
        paragraph('muted', 'Screen reader users jump from heading to heading. Heading 3 comes under heading 2, not directly under heading 1.'),
        check('Also show paragraphs, to turn them into headings', allTexts, (on) => { allTexts = on; draw(); }),
        check(model.items.outline ? 'Replace the bookmarks with these headings' : 'Make bookmarks from these headings', Boolean(model.edits.outline), (on) => { model.edits.outline = on || undefined; model.changed(); }),
        ...rows(found, (block) => tagRow(tagOf({ ...block, retag: 'text' }, block.level)), { empty: 'No headings yet. Show the paragraphs, and turn the right ones into headings.' }),
      ];
    },
    Images: () => {
      const all = model.items.images.map((image) => tagOf({ ...image, retag: 'picture' }, image.kind));
      const without = all.filter((item) => !byId(model.items.images, item.id).alt);
      if (!allSet) allImages = !without.length;
      const open = without.filter((item) => lacksText(item) && item.canHide && item.page === currentPage());
      return [
        paragraph('muted', 'Say what each image tells the reader. Mark it as decoration only if nothing is lost without it.'),
        check('Also show images that have a description', allImages, (on) => { allImages = on; allSet = true; draw(); }),
        open.length > 1 ? button(`Mark the other ${open.length} on page ${currentPage()} as decoration`, () => {
          for (const item of open) model.edits.images[item.id] = { decoration: true };
          model.changed();
          draw();
        }) : '',
        ...rows(allImages ? all : without, tagRow, { empty: all.length ? 'Every image has a description.' : 'This PDF has no tagged images.' }),
      ];
    },
    Tables: () => [
      paragraph('muted', 'Say which cells are headers, so that a screen reader reads them along with the other cells. A table that only arranges the page isn’t a table.'),
      ...rows(model.items.tables, (table) => tagRow(tagOf(table, 'Table')), { empty: 'This PDF has no tagged tables.' }),
    ],
    Lists: () => {
      const suggestions = model.items.maybeLists.map((ids) => {
        const blocks = ids.map((id) => byId(model.items.blocks, id)), [first] = blocks;
        const one = { id: `maybe-${first.id}`, page: first.page, boxes: blocks.filter((block) => block.page === first.page).map((block) => block.box) };
        return row(one, {
          tag: picker([['', `${ids.length} paragraphs`], ['list', 'A list'], ['no', 'Not a list']], chosenAsList(ids) ? 'list' : notLists.has(first.id) ? 'no' : '', (value) => {
            notLists[value === 'no' ? 'add' : 'delete'](first.id);
            for (const id of ids) {
              if (value === 'list') model.edits.headings[id] = 'LI';
              else if (model.edits.headings[id] === 'LI') delete model.edits.headings[id];
            }
            model.changed();
            draw({ key: keyOf(one), on: 'tag' });
          }, 'These paragraphs are'),
          title: short(blocks.map((block) => block.text).join(' · ')), labels: chosenAsList(ids) || notLists.has(first.id) ? [] : ['Looks like a list'],
        });
      });
      return [
        paragraph('muted', 'Screen readers say how many items a list has and let people skip it. To make a list yourself, choose “List item” for its paragraphs under This page.'),
        suggestions.length ? el('ul', { className: 'items' }, ...suggestions) : '',
        ...rows(model.items.lists, (list) => tagRow(tagOf(list, 'L')), { empty: 'This PDF has no tagged lists.' }),
      ];
    },
  };
  const chosenAsList = (ids) => ids.every((id) => model.edits.headings[id] === 'LI');

  // How many things need attention, for the number on each button.
  const attention = {
    'This page': () => model.items.blocks.filter((block) => block.page === currentPage() && lacksType(block)).length,
    'Not tagged': () => openPieces().length,
    Headings: () => skipped().size,
    Images: () => model.items.images.filter((image) => lacksText(tagOf(image, image.kind))).length,
    Tables: () => model.items.tables.filter((table) => cells.headersMissing(table)).length,
    Lists: () => model.items.maybeLists.filter((ids) => !chosenAsList(ids) && !notLists.has(ids[0])).length,
  };
  const buttons = PLACES.content.map((name) => {
    const node = button(name, () => { open(name); });
    node.dataset.view = name;
    return node;
  });
  const nav = el('div', { className: 'tabs', role: 'group', ariaLabel: 'What to show' }, ...buttons);
  const body = el('div');
  root.append(nav, body);

  function counts() {
    for (const node of buttons) {
      const left = model.items ? attention[node.dataset.view]() : 0;
      node.textContent = left ? `${node.dataset.view} (${left})` : node.dataset.view;
      node.setAttribute('aria-pressed', String(node.dataset.view === view));
    }
  }

  // `focus` says which control of which row gets the focus back.
  function draw(focus) {
    counts();
    if (!model.items) {
      body.replaceChildren(paragraph(model.problem ? 'error' : 'muted', model.problem || 'Reading the PDF…'));
      return;
    }
    findReported();
    wrongLevels = skipped();
    body.replaceChildren(...PARTS[view]());
    sendNames();
    if (focus) body.querySelector(`[data-key="${focus.key}"] [data-on="${focus.on}"]`)?.focus({ preventScroll: true });
  }

  function open(name) {
    view = name;
    limit = LIMIT;
    draw();
  }

  // ---- The names on the page ----

  const BADGES = { Artifact: '–', Figure: 'Image', Formula: 'Formula', L: 'List' };
  function sendNames() {
    if (!model.items || !names || view !== 'This page') return post('names', { page: currentPage(), names: [] });
    const page = currentPage(), { edits } = model;
    const here = model.items.tagged.filter((item) => item.page === page);
    const first = here.find((item) => item.group === 'top');
    const order = first ? model.neighbours(first) : [];
    const groups = Object.values(edits).filter((group) => group && typeof group === 'object' && !Array.isArray(group));
    const union = (boxes) => {
      const [left, top] = [0, 1].map((i) => Math.min(...boxes.map((box) => box[i])));
      return [left, top, Math.max(...boxes.map((box) => box[0] + box[2])) - left, Math.max(...boxes.map((box) => box[1] + box[3])) - top];
    };
    post('names', { page, names: [
      ...(model.loose.find((one) => one.page === page)?.pieces ?? []).filter((piece) => piece.boxes.length).map((piece) => ({
        key: keyOf(piece), box: union(piece.boxes), name: piece.as ? BADGES[piece.as] ?? piece.as : '?', state: piece.as ? 'changed' : 'loose', right: true })),
      ...here.filter((item) => item.box).map((item) => {
        const key = keyOf(item), number = order.indexOf(item) + 1, level = levelOf(item).startsWith('join') ? '+' : levelOf(item);
        const name = BADGES[level] ?? (/^(P|H\d?|LI|Table|TOC|Link|\+)$/.test(level) ? level : 'Text');
        const changed = groups.some((group) => item.id in group) || model.wasMoved(item.id);
        return { key, box: item.box, name: number ? `${number} ${name}` : name, state: changed ? 'changed' : reported.has(key) ? 'issue' : 'tagged', shift: item.kind === 'L' ? 32 : 0 };
      }),
    ] });
  }

  function focusRow(key) {
    const node = body.querySelector(`[data-key="${key}"]`);
    if (!node) return false;
    const folded = node.closest('details:not([open])');
    if (folded) folded.open = true;
    (node.querySelector('textarea') ?? node.querySelector('.tag:not(span)') ?? node.querySelector('button')).focus({ preventScroll: true });
    node.scrollIntoView({ block: 'center' });
    return true;
  }

  return {
    draw, counts, open, sendNames,
    // Another version of the PDF is open, in which the numbers of the tags can differ.
    reset() { for (const set of [perCell, notLists, touched]) set.clear(); chosen = null; },
    turned() { if (['This page', 'Images'].includes(view)) draw(); },
    picked(key) { focusRow(key); },
    // The item at an issue's place, in words.
    describe(place) {
      if (!model.items || !place) return null;
      const id = place.tags?.find((tag) => byId(model.items.tagged, tag)); // the innermost one
      const item = id === undefined ? null : byId(model.items.tagged, id);
      if (item) return { key: keyOf(item), text: `${nameOfKind(item)}${item.text || item.alt ? `: ${short(item.text || item.alt)}` : ''}` };
      const [piece] = !place.tags?.length && place.box ? piecesAt(place) : [];
      return piece ? { key: keyOf(piece), text: pieceTitle(piece) } : null;
    },
    // Opens the row of an issue's place.
    fix(name, place) {
      view = name;
      limit = LIMIT;
      if (place) turn(place.page);
      if (name === 'Images') { allImages = true; allSet = true; }
      draw();
      if (!place || !model.items) return true;
      const keys = place.tags?.length ? place.tags.map((id) => `tag:${id}`) : place.box ? piecesAt(place).map(keyOf) : [];
      return keys.some(focusRow);
    },
    facts: () => ({
      '1.1.1': attention.Images() ? `${plural(attention.Images(), 'image has', 'images have')} no description.` : model.items.images.length ? '' : 'This PDF has no tagged images.',
      '1.3.1': attention['Not tagged']() ? 'Some content isn’t tagged. See Not tagged.' : '',
      '2.4.6': attention.Headings() ? 'Heading levels are skipped.' : '',
    }),
  };
}
