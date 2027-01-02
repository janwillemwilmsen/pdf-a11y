// What is in the PDF and what a person wants to change about it. All parts of the workspace share this, so that
// every choice is applied together: each time the PDF is changed, scanned and opened again.
import { api } from './shared.js';
import { looseChoices, readLoose } from './tagging.js';

const noEdits = () => ({ images: {}, links: {}, newLinks: {}, headings: {}, lists: {}, tables: {}, moves: [], colours: {}, langs: {}, phrases: {} });
const near = (a, b) => (!a || !b ? a === b : a.every((value, i) => Math.abs(value - b[i]) < .01));
const isHeadingLevel = (level) => /^H\d?$/.test(level ?? '');

export function createModel(onChange) {
  const model = {
    scan: null, items: null, edits: noEdits(), loose: [], places: {}, problem: '', ready: Promise.resolve(false),

    levelOf: (item) => model.edits.headings[item.id] ?? item.level ?? item.kind,
    isHeading: (item) => isHeadingLevel(model.levelOf(item)),

    set(group, key, value) {
      if (value === undefined) delete model.edits[group][key];
      else model.edits[group][key] = value;
      onChange();
    },

    setLevel(item, level) {
      const was = model.isHeading(item);
      const own = item.level ?? item.kind;
      if (level === own) delete model.edits.headings[item.id];
      else model.edits.headings[item.id] = level;
      // Bookmarks that the automatic fixes made stay in step with the headings.
      if (model.scan.repair?.outlineMade && (was || model.isHeading(item))) model.edits.outline = true;
      onChange();
    },

    pieces: () => model.loose.flatMap((page) => page.pieces),

    count() {
      if (!model.items) return 0;
      const { title, lang, outline, moves, ...groups } = model.edits;
      return Object.values(groups).reduce((sum, group) => sum + Object.keys(group).length, 0) + new Set(moves.map(([what]) => what)).size
        + model.pieces().filter((piece) => piece.as).length + (title !== undefined) + (lang !== undefined) + (outline ? 1 : 0);
    },

    // What the server wants, except the colours, which need the measurement in wcag.js.
    payload() {
      const { newLinks, phrases, colours, ...rest } = model.edits;
      const plain = (found) => Object.values(found).map(({ boxes, ...words }) => words);
      return { ...rest, newLinks: plain(newLinks), phrases: plain(phrases), untagged: looseChoices(model.loose) };
    },

    undo() {
      model.edits = noEdits();
      model.items.tagged = [...model.order];
      model.items.blocks = [...model.blockOrder];
      model.loose = readLoose(model.items);
      onChange();
    },

    // ---- The reading order ----

    // The text that an item is joined to, or the item itself.
    joinRoot(id) {
      const [, first] = /^join:(\d+)$/.exec(model.edits.headings[id] ?? '') ?? [];
      return first === undefined ? id : model.joinRoot(Number(first));
    },
    wasMoved: (id) => model.edits.moves.some(([what]) => what === id),
    // The items on the same page that this one can change places with, itself included.
    neighbours: (item) => ((item.group ?? null) === null ? [] : model.items.tagged.filter((other) =>
      other.group === item.group && other.page === item.page && model.joinRoot(other.id) === other.id)),
    // Moves an item with everything inside it to the place of another, and keeps the headings in the same order.
    move(item, to) {
      const { items, edits } = model;
      const belongsTo = (one, other) => [one.id, ...one.inside].some((part) => model.joinRoot(part) === other.id);
      const list = model.neighbours(item), target = list[to];
      const side = to < list.indexOf(item) ? 'before' : 'after';
      const moving = items.tagged.filter((other) => belongsTo(other, item));
      const rest = items.tagged.filter((other) => !moving.includes(other));
      rest.splice(side === 'before' ? rest.indexOf(target) : rest.findLastIndex((other) => belongsTo(other, target)) + 1, 0, ...moving);
      items.tagged = rest;
      if (edits.moves.at(-1)?.[0] === item.id) edits.moves.pop(); // moving the same item again replaces its last move
      edits.moves.push([item.id, side, target.id]);
      const order = new Map(rest.map((other, i) => [other.id, i]));
      let last = -1;
      const keys = new Map(items.blocks.map((block) => [block, last = order.get(block.id) ?? last]));
      items.blocks.sort((a, b) => keys.get(a) - keys.get(b));
      if (model.scan.repair?.outlineMade && moving.some((other) => model.isHeading(other))) edits.outline = true;
      onChange();
    },

    // ---- Another version of the PDF ----

    // Reads it. Choices that weren't applied yet are kept as far as they still fit; `lost` says how many didn't.
    load(scan) {
      const before = model.items && model.count() ? { items: model.items, order: model.order, edits: model.edits, loose: model.loose } : null;
      Object.assign(model, { scan, items: null, edits: noEdits(), loose: [], places: {}, problem: '' });
      const current = () => model.scan === scan;
      model.ready = Promise.all([
        api(`/api/scans/${scan.id}/review`).then(({ items }) => {
          if (!current()) return 0;
          Object.assign(model, { items, order: [...items.tagged], blockOrder: [...items.blocks], loose: readLoose(items) });
          return before ? carryOver(before) : 0;
        }, (error) => { if (current()) model.problem = error.message; return 0; }),
        api(`/api/scans/${scan.id}/places`).then(({ places }) => { if (current()) model.places = places; }, () => {}),
      ]).then(([lost]) => lost);
      return model.ready;
    },
    forget() { model.items = null; model.edits = noEdits(); model.loose = []; },
  };

  function carryOver({ items: old, order, edits, loose }) {
    const { items } = model;
    const same = (a, b) => a.kind === b.kind && a.page === b.page && a.text === b.text && (a.text || near(a.box, b.box));
    const known = new Map();
    const all = (found) => [...found.tagged, ...found.images, ...found.tables.map((table) => ({ kind: 'Table', ...table })), ...found.lists.map((list) => ({ kind: 'L', ...list })),
      ...found.blocks.map((block) => ({ ...block, kind: block.level }))];
    const [was, now] = [all({ ...old, tagged: order }), all(items)];
    const mapped = (id) => {
      if (!known.has(id)) {
        const item = was.find((one) => one.id === id);
        const found = item ? now.filter((one) => same(one, item)) : [];
        const ids = new Set(found.map((one) => one.id));
        known.set(id, ids.has(id) ? id : ids.size === 1 ? [...ids][0] : null);
      }
      return known.get(id);
    };
    let lost = 0;
    for (const group of ['images', 'headings', 'lists', 'tables', 'langs']) {
      for (const [id, value] of Object.entries(edits[group])) {
        const join = /^join:(\d+)$/.exec(value);
        const to = mapped(Number(id)), first = join && mapped(Number(join[1]));
        if (to === null || (join && first === null)) lost++;
        else model.edits[group][to] = join ? `join:${first}` : value;
      }
    }
    for (const [id, value] of Object.entries(edits.links)) {
      const link = old.links.find((one) => one.id === id);
      const match = items.links.find((one) => one.page === link.page && near(one.box, link.box));
      if (match) model.edits.links[match.id] = value;
      else lost++;
    }
    for (const page of loose) {
      if (!page.pieces.some((piece) => piece.as)) continue;
      const fresh = model.loose.find((one) => one.page === page.page);
      const raw = (found) => JSON.stringify({ ...found.untagged.find((one) => one.page === page.page), anchors: 0 });
      if (fresh && raw(old) === raw(items) && fresh.order.length === page.order.length - page.pieces.length + fresh.pieces.length) {
        // Nothing untagged changed here, so splits, joins and places can stay too.
        const anchors = fresh.order.filter((one) => one.anchor);
        fresh.order = page.order.map((one) => (one.anchor ? anchors.shift() : one));
        continue;
      }
      for (const piece of page.pieces.filter((one) => one.as)) {
        const match = fresh?.pieces.find((one) => !one.as && one.kind === piece.kind && one.text === piece.text && near(one.boxes[0], piece.boxes[0]));
        if (match) Object.assign(match, { as: piece.as, alt: piece.alt });
        else lost++;
      }
    }
    Object.assign(model.edits, { newLinks: edits.newLinks, phrases: edits.phrases, colours: edits.colours });
    for (const key of ['title', 'lang', 'outline']) if (edits[key] !== undefined) model.edits[key] = edits[key];
    for (const [what, , target] of edits.moves) {
      const [item, other] = [what, target].map((id) => items.tagged.find((one) => one.id === mapped(id)));
      const to = item && other ? model.neighbours(item).indexOf(other) : -1;
      if (to >= 0 && item !== other) model.move(item, to);
      else lost++;
    }
    return lost;
  }

  return model;
}
