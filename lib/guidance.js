// Plain-language layer on top of veraPDF's rule messages. The scan results and the help page both use it.
// For rules without an entry below, the category comes from the tags veraPDF puts on each rule; first match wins.
// Each category: tag, label, fix, explanation for the help page.
export const CATEGORIES = [
  ['alt-text', 'Alternative text', 'Give images, formulas, links and form fields a text description that conveys their purpose.',
    'People who can’t see an image hear its alternative text instead. Describe what the image tells the reader, not what it looks like in detail. Mark images that are only decoration as an artifact, so screen readers skip them.'],
  ['heading', 'Headings', 'Use heading styles in the source document and don’t skip levels.',
    'Screen reader users jump from heading to heading to find what they need, as others do by scanning the page. Large bold text isn’t enough: it has to be a real heading, with levels in order.'],
  ['table', 'Tables', 'Mark header cells as headers and keep rows and columns regular.',
    'With real header cells, a screen reader can say “Price, €12” instead of just “€12”. The table also needs a regular structure, so that every cell belongs to a clear row and column.'],
  ['list', 'Lists', 'Use real list formatting in the source document instead of typed bullets.',
    'A real list lets a screen reader announce how many items there are and where each one starts and ends.'],
  ['toc', 'Table of contents', 'Generate the table of contents from headings in the source document.',
    'A table of contents has its own tags, so that it is recognised as a way to find your place in the document.'],
  ['annotation', 'Links, forms and annotations', 'Make sure links and form fields are part of the tag structure.',
    'Links, form fields and comments lie on top of the page. Unless they are also in the tag structure, a screen reader reads them out of context or not at all.'],
  ['lang', 'Language', 'Set the document language, and mark passages in another language.',
    'The language decides which voice and pronunciation a screen reader uses, and which braille table. Dutch text read by an English voice is hard to follow.'],
  ['font', 'Fonts and characters', 'Embed all fonts when exporting, and make sure characters map to Unicode.',
    'A character on the page is a drawing. The font has to say which letter it stands for; otherwise a screen reader reads gibberish, and searching and copying fail too. These are technical errors that are best solved by exporting the PDF again.'],
  ['metadata', 'Title and metadata', 'Set a document title and export as PDF/UA.',
    'The title is the first thing a screen reader announces. It also tells people with many open windows which one is which. A file name such as “def_v3.pdf” doesn’t help.'],
  ['artifact', 'Tagged content', 'Tag meaningful content and mark decoration as artifact.',
    'Everything on a page should be one of two things: real content with a tag, or an artifact, such as a page number, line or background. Content that is neither may be skipped or read at the wrong moment.'],
  ['note', 'Notes', 'Use the footnote or endnote feature of the source application.',
    'Each footnote or endnote needs its own identification, so that a reader can get from the reference to the note and back.'],
  ['page', 'Page settings', 'Set the tab order of pages to follow the document structure.',
    'People who use a keyboard move through links and form fields with the Tab key. The order should follow the document, not the position on the page.'],
  ['structure', 'Document structure', 'Export as a tagged PDF and correct the tags where needed.',
    'Tags are the invisible layer that says what is a heading, paragraph, list or table, and in which order to read it. Without tags a PDF is just letters at positions on a page, so nearly everything else depends on them.'],
  ['syntax', 'Document settings', 'Check the export settings of the application that made the PDF.',
    'Settings and technical parts of the file that can stop assistive technology from working, such as security that blocks screen readers or old form types.'],
];

const NESTING = 'Correct the table in the source document and export again, or repair the tags in a PDF editor.';
const LIST = 'Use the list feature in the source document, or repair the tags in a PDF editor.';
const TOC = 'Generate the table of contents again in the source document, or repair the tags in a PDF editor.';
const LANG = 'Set the document language, and the language of passages that differ from it.';
const ID = 'Export again with an up-to-date PDF/UA export, which writes this information correctly.';
const FONT = 'Export again with an up-to-date PDF program, or use another font.';

// Every rule of PDF/UA-1, keyed "clause-test": category, title, fix, and whether the automatic fixes can help
// (true, or "untagged" when it only can in PDFs without tags).
export const UA1 = {
  '5-1': ['metadata', 'The file doesn’t declare itself as PDF/UA', 'Export with the PDF/UA option enabled. Fix the other issues first: this is a claim that the file is accessible.'],
  '5-2': ['metadata', 'The file declares another PDF/UA version', 'Check it against the version it declares, or export it as PDF/UA-1.'],
  '5-3': ['metadata', 'The PDF/UA declaration is written incorrectly (part)', ID],
  '5-4': ['metadata', 'The PDF/UA declaration is written incorrectly (amendment)', ID],
  '5-5': ['metadata', 'The PDF/UA declaration is written incorrectly (corrigendum)', ID],
  '6.1-1': ['syntax', 'The PDF version isn’t suitable for PDF/UA-1', 'PDF/UA-1 is for PDF 1.0 to 1.7. Check PDF 2.0 files against PDF/UA-2.'],
  '6.2-1': ['structure', 'The document isn’t marked as tagged', 'Re-export with “tagged PDF” / “document structure tags for accessibility” switched on.', true],
  '7.1-1': ['artifact', 'Decoration sits inside real content', 'Take the artifact out of the tagged content in a PDF editor.'],
  '7.1-2': ['artifact', 'Real content sits inside decoration', 'Take the content out of the artifact in a PDF editor; screen readers skip it now.'],
  '7.1-3': ['artifact', 'Content is missing from the tag structure', 'Tag the content, or mark it as an artifact if it is only decoration. Screen readers may skip or misread it.', 'untagged'],
  '7.1-4': ['structure', 'The tags are marked as unreliable', 'Check the tags in a PDF editor, then switch off the “suspects” setting.'],
  '7.1-5': ['structure', 'A custom tag has no standard meaning', 'Map the custom tag to a standard one, such as P or H1, in the role map.'],
  '7.1-6': ['structure', 'Custom tags refer to each other in a circle', 'Map each custom tag to a standard one in the role map.'],
  '7.1-7': ['structure', 'A standard tag has been given another meaning', 'Remove the mapping of the standard tag from the role map.'],
  '7.1-8': ['metadata', 'The document has no XMP metadata', 'Fill in the document properties and export again.', true],
  '7.1-9': ['metadata', 'The document has no title', 'Set a descriptive title in the document properties.', true],
  '7.1-10': ['metadata', 'The window shows the file name, not the title', 'Set “Initial view → Show: Document title” in your PDF editor.', true],
  '7.1-11': ['structure', 'The document has no tags at all', 'Re-export as a tagged PDF. Fix this first: it usually causes many of the other issues.', 'untagged'],
  '7.1-12': ['structure', 'A tag isn’t connected to the rest of the structure', 'Export again, or rebuild this part of the tags in a PDF editor.'],
  '7.2-2': ['lang', 'The bookmarks have no language', LANG, true],
  '7.2-3': ['table', 'A table contains something other than rows', NESTING],
  '7.2-4': ['table', 'A table row is outside a table', NESTING],
  '7.2-5': ['table', 'A group of header rows is outside a table', NESTING],
  '7.2-6': ['table', 'A group of body rows is outside a table', NESTING],
  '7.2-7': ['table', 'A group of footer rows is outside a table', NESTING],
  '7.2-8': ['table', 'A header cell is outside a table row', NESTING],
  '7.2-9': ['table', 'A table cell is outside a table row', NESTING],
  '7.2-10': ['table', 'A table row contains something other than cells', NESTING],
  '7.2-11': ['table', 'A table has more than one group of header rows', 'Combine the header rows into one group, or split the table.'],
  '7.2-12': ['table', 'A table has more than one group of footer rows', 'Combine the footer rows into one group, or split the table.'],
  '7.2-13': ['table', 'A table has footer rows but no body rows', NESTING],
  '7.2-14': ['table', 'A table has header rows but no body rows', NESTING],
  '7.2-15': ['table', 'Table cells overlap', 'Correct the merged cells (row and column spans) of the table.'],
  '7.2-16': ['table', 'A table caption is in the wrong place', 'Make the caption the first or last part of the table.'],
  '7.2-17': ['list', 'A list item is outside a list', LIST],
  '7.2-18': ['list', 'The text of a list item is outside its item', LIST],
  '7.2-19': ['list', 'A list contains something other than list items', LIST],
  '7.2-20': ['list', 'A list item is built incorrectly', 'A list item may only have a label (the bullet or number) and a body (the text). Repair the tags in a PDF editor.'],
  '7.2-21': ['lang', 'Replacement text has no language', LANG, true],
  '7.2-22': ['lang', 'Alternative text has no language', LANG, true],
  '7.2-23': ['lang', 'The written-out form of an abbreviation has no language', LANG, true],
  '7.2-24': ['lang', 'The description of a link or annotation has no language', LANG, true],
  '7.2-25': ['lang', 'The label of a form field has no language', LANG, true],
  '7.2-26': ['toc', 'A table of contents line is outside a table of contents', TOC],
  '7.2-27': ['toc', 'A table of contents contains something other than its lines', TOC],
  '7.2-28': ['toc', 'The caption of a table of contents isn’t at the start', TOC],
  '7.2-29': ['lang', 'A language code isn’t valid', 'Use a valid code, such as “nl” for Dutch or “en-GB” for British English.'],
  '7.2-30': ['lang', 'Replacement text inside a line has no language', LANG, true],
  '7.2-31': ['lang', 'Alternative text inside a line has no language', LANG, true],
  '7.2-32': ['lang', 'A written-out abbreviation inside a line has no language', LANG, true],
  '7.2-33': ['lang', 'The title and other document properties have no language', LANG, true],
  '7.2-34': ['lang', 'The text has no language', 'Set the document language, so that screen readers use the right pronunciation.', true],
  '7.2-36': ['table', 'A group of header rows contains something other than rows', NESTING],
  '7.2-37': ['table', 'A group of body rows contains something other than rows', NESTING],
  '7.2-38': ['table', 'A group of footer rows contains something other than rows', NESTING],
  '7.2-39': ['table', 'A table has more than one caption', 'Keep one caption and tag the other text as a paragraph.'],
  '7.2-40': ['list', 'A list caption isn’t at the start of the list', LIST],
  '7.2-41': ['table', 'Table columns don’t all have the same number of rows', 'Check for missing or wrongly merged cells.'],
  '7.2-42': ['table', 'Table rows don’t all have the same number of columns', 'Check for missing or wrongly merged cells.'],
  '7.2-43': ['table', 'Table rows differ in width because of merged cells', 'Check for missing or wrongly merged cells.'],
  '7.3-1': ['alt-text', 'An image has no alternative text', 'Add alternative text to the figure, or mark it as an artifact if it is decorative.'],
  '7.4.2-1': ['heading', 'A heading level is skipped', 'Use levels in order, for example H2 after H1 and not H3.'],
  '7.4.4-1': ['heading', 'One section has more than one general heading (H)', 'Use numbered headings (H1, H2…) instead.'],
  '7.4.4-2': ['heading', 'A general heading (H) is used next to numbered headings', 'Use only numbered headings (H1, H2…).'],
  '7.4.4-3': ['heading', 'A numbered heading is used next to general headings (H)', 'Use only numbered headings (H1, H2…).'],
  '7.5-1': ['table', 'A table cell isn’t linked to a header', 'Mark header cells as TH and set their scope to row or column.'],
  '7.5-2': ['table', 'A table cell refers to a header that doesn’t exist', 'Correct the header reference of the cell, or set the scope of the header cells.'],
  '7.7-1': ['alt-text', 'A formula has no alternative text', 'Add alternative text that says the formula in words.'],
  '7.9-1': ['note', 'A note has no identification', 'Give the Note tag a unique ID.'],
  '7.9-2': ['note', 'Two notes have the same identification', 'Give each Note tag its own ID.'],
  '7.10-1': ['syntax', 'A set of layers has no name', 'Name the layer configuration, or export without layers.'],
  '7.10-2': ['syntax', 'Layers switch on or off automatically', 'Remove the automatic state (AS), or export without layers. Content could disappear without the reader knowing.'],
  '7.11-1': ['syntax', 'An attached file has no proper file name', 'Attach the file again with a current PDF editor.'],
  '7.15-1': ['syntax', 'The PDF uses a dynamic XFA form', 'Make the form again as a normal PDF form (AcroForm) or a web form. Most readers can’t open XFA.'],
  '7.16-1': ['syntax', 'The security settings block screen readers', 'Allow text access for screen readers in the security settings, or remove the security.'],
  '7.18.1-1': ['annotation', 'An annotation isn’t in an Annot tag', 'Place the annotation inside an Annot tag, or delete leftover comments.'],
  '7.18.1-2': ['alt-text', 'An annotation has no description', 'Add a description to the annotation or alternative text to its tag.'],
  '7.18.1-3': ['alt-text', 'A form field has no label', 'Fill in the field’s tooltip with its label.'],
  '7.18.2-1': ['annotation', 'The PDF contains outdated print information (TrapNet)', 'Export again without trapping information for the printer.'],
  '7.18.3-1': ['page', 'The tab order doesn’t follow the structure', 'Set the page’s tab order to “Use document structure”.', true],
  '7.18.4-1': ['annotation', 'A form field isn’t in a Form tag', 'Place the field inside a Form tag.'],
  '7.18.4-2': ['annotation', 'A Form tag contains more than one field', 'Give each form field its own Form tag.'],
  '7.18.5-1': ['annotation', 'A link isn’t in a Link tag', 'Place the link inside a Link tag.'],
  '7.18.5-2': ['alt-text', 'A link has no description', 'Fill in the link’s Contents entry with its purpose.', true],
  '7.18.6.2-1': ['syntax', 'A video or audio clip doesn’t state its type', 'Add the clip again with a current PDF editor, or link to it online.'],
  '7.18.6.2-2': ['alt-text', 'A video or audio clip has no alternative text', 'Add a description to the clip.'],
  '7.18.8-1': ['annotation', 'Printer’s marks are tagged as real content', 'Export without printer’s marks, or mark them as an artifact.'],
  '7.20-1': ['syntax', 'The PDF shows content from another file', 'Export again so that all content is in the PDF itself.'],
  '7.20-2': ['syntax', 'Tagged content is reused in several places', 'Export again. A screen reader can’t tell which of the places it is reading.'],
  '7.21.3.1-1': ['font', 'Font character sets don’t match each other', FONT],
  '7.21.3.2-1': ['font', 'A font doesn’t say which character has which shape', FONT],
  '7.21.3.3-1': ['font', 'A character table (CMap) isn’t embedded', FONT],
  '7.21.3.3-2': ['font', 'A character table (CMap) contradicts itself about writing direction', FONT],
  '7.21.3.3-3': ['font', 'A character table (CMap) refers to a table that isn’t allowed', FONT],
  '7.21.4.1-1': ['font', 'A font isn’t embedded', 'Switch on font embedding when exporting.'],
  '7.21.4.1-2': ['font', 'An embedded font lacks characters that are used', 'Embed the complete font, or use one that has these characters.'],
  '7.21.4.2-1': ['font', 'A font’s list of characters is incomplete (CharSet)', FONT, true],
  '7.21.4.2-2': ['font', 'A font’s list of characters is incomplete (CIDSet)', FONT, true],
  '7.21.5-1': ['font', 'Character widths don’t match the font', FONT],
  '7.21.6-1': ['font', 'A TrueType font lacks a usable character table', FONT],
  '7.21.6-2': ['font', 'A TrueType font doesn’t use a standard encoding', FONT],
  '7.21.6-3': ['font', 'A symbol font has an encoding that isn’t allowed', FONT],
  '7.21.6-4': ['font', 'A symbol font has an unclear character table', FONT],
  '7.21.7-1': ['font', 'Characters can’t be read as text', 'Export again with another font or PDF generator, so that characters map to Unicode.'],
  '7.21.7-2': ['font', 'Characters have an invalid text value', 'Export again with another font or PDF generator, so that characters map to Unicode.'],
  '7.21.8-1': ['font', 'The text contains characters the font doesn’t have', 'Look for empty boxes or missing letters, and use a font that has these characters.'],
};

// The rules that the automatic fixes can solve: in any PDF, and only in one without tags.
const solvedBy = (wanted) => Object.entries(UA1).filter(([, [, , , repair]]) => repair === wanted).map(([rule]) => rule);
export const AUTOMATIC = { any: solvedBy(true), untagged: solvedBy('untagged') };

const FALLBACK = ['other', 'Other', 'See the technical details for this rule.'];

export function guidanceFor(profile, clause, testNumber, tags = []) {
  const known = profile === 'ua1' ? UA1[`${clause}-${testNumber}`] : undefined;
  const [id, label, hint] = CATEGORIES.find(([tag]) => (known ? tag === known[0] : tags.includes(tag))) ?? FALLBACK;
  return { category: id, categoryLabel: label, title: known?.[1] ?? null, fix: known?.[2] ?? hint };
}

// Everything above for the help page: the most basic categories first.
const HELP_ORDER = ['structure', 'artifact', 'metadata', 'lang', 'heading', 'alt-text', 'annotation', 'page', 'table', 'list', 'toc', 'note', 'font', 'syntax'];
export const GUIDE = HELP_ORDER.map((id) => {
  const [, label, , about] = CATEGORIES.find(([tag]) => tag === id);
  const rules = Object.entries(UA1).filter(([, [category]]) => category === id)
    .map(([rule, [, title, fix, repair = false]]) => ({ rule, title, fix, repair }));
  return { id, label, about, rules };
});
