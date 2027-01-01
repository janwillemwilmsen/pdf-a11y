// What a person can say about content: shared by Review and fix (review.js) and the tags next to Darkline (tags.js).
export const LEVELS = ['H1', 'H2', 'H3', 'H4', 'H5', 'H6'];
export const ROLES = [['Artifact', 'Decoration'], ['P', 'Paragraph'], ...LEVELS.map((level) => [level, `Heading ${level[1]}`]), ['LI', 'List item'], ['Figure', 'Image']];
export const KIND_NAMES = { H: 'Heading', P: 'Paragraph', L: 'List', LI: 'List item', Figure: 'Image', Formula: 'Formula', Table: 'Table', TOC: 'Table of contents', Title: 'Title', Caption: 'Caption', Link: 'Link' };

export const short = (text) => (text.length > 60 ? `${text.slice(0, 60)}…` : text);
export const nameOfKind = (item) => KIND_NAMES[item.kind] ?? (/^H\d$/.test(item.kind) ? `Heading ${item.kind[1]}` : item.text ? 'Text without a type' : 'Other content');

// Untagged content. Each page gets its pieces in `order`: the reading order, together with the existing tags (`anchor`) on that page.
// A piece is one or more parts, the smallest things that can be chosen.
export function readLoose(items) {
  return items.untagged.map(({ page, parts, groups, anchors }) => {
    const pieces = groups.map(({ parts: ids, slot }) => ({ ...makePiece(page, ids.map((part) => ({ part, ...parts[part] }))), slot }));
    const top = ({ boxes }) => Math.min(1, ...boxes.map((box) => box[1]));
    pieces.sort((a, b) => top(a) - top(b));
    const order = [...Array(anchors.length + 1).keys()].flatMap((slot) => [
      ...(slot ? [{ anchor: anchors[slot - 1] }] : []), ...pieces.filter((piece) => piece.slot === slot)]);
    return { page, order, get pieces() { return this.order.filter((item) => !item.anchor); } };
  });
}

export function makePiece(page, parts, as = '', alt = '') {
  return { page, parts, as, alt, boxes: parts.map((part) => part.box).filter(Boolean),
    kind: ['mixed', 'text', 'graphics', 'shapes', 'blank'].find((kind) => parts.some((part) => part.kind === kind)),
    text: parts.map((part) => part.text).filter(Boolean).join(' ') };
}

// The choices that were made, as the server wants them.
export function looseChoices(loosePages) {
  return loosePages.flatMap(({ page, order }) => {
    let slot = 0;
    return order.flatMap((item) => {
      if (item.anchor) slot++;
      return item.as ? [{ page, slot, as: item.as, alt: item.as === 'Figure' ? item.alt.trim() : '', parts: item.parts.map(({ part }) => part) }] : [];
    });
  });
}

export const canTag = ({ kind }) => kind !== 'blank' && kind !== 'mixed';

export function pieceTitle({ kind, text, parts }) {
  const count = parts.reduce((sum, part) => sum + part.count, 0);
  if (kind === 'blank') return 'Only spaces or nothing visible';
  if (kind === 'text') return `Text: “${text.length > 200 ? `${text.slice(0, 200)}…` : text}”`;
  if (kind === 'shapes') return count === 1 ? 'Line, shape or background' : `${count} lines or shapes`;
  return text ? `Block with text: “${short(text)}”` : 'Picture or block';
}
