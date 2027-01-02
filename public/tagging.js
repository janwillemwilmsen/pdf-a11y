// What a person can say about content, and where in the workspace they can say it.

// The parts of the workspace, next to the issues: what is in the PDF, and what veraPDF doesn't check.
export const PLACES = {
  content: ['This page', 'Not tagged', 'Headings', 'Images', 'Tables', 'Lists'],
  checks: ['Title and language', 'Links', 'Contrast', 'Other languages', 'Checklist'],
};

// Where an issue that veraPDF found can be solved here: by rule, first for PDF/UA-1, then for PDF/UA-2 and WTPDF.
const HERE = [
  [/^7\.1-3$/, /^8\.2\.2-1$/, 'This page'],
  [/^(7\.3-1|7\.7-1)$/, /^8\.2\.5\.28\.2-1$/, 'Images'],
  [/^7\.4\..*$/, /^8\.2\.5\.12-1$/, 'Headings'],
  [/^7\.5-.*$/, /^8\.2\.5\.26-[56]$/, 'Tables'],
  [/^(7\.1-9|7\.2-(2|2[1-5]|3[0-4]))$/, /^(8\.4\.4-1|8\.11\.1-1)$/, 'Title and language'],
  [/^7\.18\.5-2$/, /^$/, 'Links'],
];
// The claim that a file is PDF/UA comes last, after a person has checked everything.
export const isClaim = (issue) => issue.id === '5-1';
export const solvedIn = (issue, profile) => (isClaim(issue) ? undefined : HERE.find((rule) => rule[profile === 'ua1' ? 0 : 1].test(issue.id))?.[2]);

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

// Marks the row that is shown on the page.
export function setCurrent(node, current) {
  if (current) node.setAttribute('aria-current', 'true');
  else node.removeAttribute('aria-current');
}
