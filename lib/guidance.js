// Plain-language layer on top of veraPDF's rule messages.
// Categories come from the tags veraPDF puts on each rule; first match wins.
export const CATEGORIES = [
  ['alt-text', 'Alternative text', 'Give images, formulas, links and form fields a text description that conveys their purpose.'],
  ['heading', 'Headings', 'Use heading styles in the source document and don’t skip levels.'],
  ['table', 'Tables', 'Mark header cells as headers and keep rows and columns regular.'],
  ['list', 'Lists', 'Use real list formatting in the source document instead of typed bullets.'],
  ['toc', 'Table of contents', 'Generate the table of contents from headings in the source document.'],
  ['annotation', 'Links, forms and annotations', 'Make sure links and form fields are part of the tag structure.'],
  ['lang', 'Language', 'Set the document language, and mark passages in another language.'],
  ['font', 'Fonts and characters', 'Embed all fonts when exporting, and make sure characters map to Unicode.'],
  ['metadata', 'Title and metadata', 'Set a document title and export as PDF/UA.'],
  ['artifact', 'Tagged content', 'Tag meaningful content and mark decoration as artifact.'],
  ['note', 'Notes', 'Use the footnote or endnote feature of the source application.'],
  ['page', 'Page settings', 'Set the tab order of pages to follow the document structure.'],
  ['structure', 'Document structure', 'Export as a tagged PDF and correct the tags where needed.'],
  ['syntax', 'Document settings', 'Check the export settings of the application that made the PDF.'],
];

// Titles and fixes for the PDF/UA-1 rules people meet most, keyed "clause-test".
const UA1 = {
  '5-1': ['The file doesn’t declare itself as PDF/UA', 'Export with the PDF/UA option enabled. Fix the other issues first: this is a claim that the file is accessible.'],
  '6.2-1': ['The document isn’t marked as tagged', 'Re-export with “tagged PDF” / “document structure tags for accessibility” switched on.'],
  '7.1-3': ['Content is missing from the tag structure', 'Tag the content, or mark it as an artifact if it is only decoration. Screen readers may skip or misread it.'],
  '7.1-5': ['A custom tag has no standard meaning', 'Map the custom tag to a standard one, such as P or H1, in the role map.'],
  '7.1-8': ['The document has no XMP metadata', 'Fill in the document properties and export again.'],
  '7.1-9': ['The document has no title', 'Set a descriptive title in the document properties.'],
  '7.1-10': ['The window shows the file name, not the title', 'Set “Initial view → Show: Document title” in your PDF editor.'],
  '7.1-11': ['The document has no tags at all', 'Re-export as a tagged PDF. Fix this first: it usually causes many of the other issues.'],
  '7.2-34': ['The text has no language', 'Set the document language, so that screen readers use the right pronunciation.'],
  '7.3-1': ['An image has no alternative text', 'Add alternative text to the figure, or mark it as an artifact if it is decorative.'],
  '7.4.2-1': ['A heading level is skipped', 'Use levels in order, for example H2 after H1 and not H3.'],
  '7.5-1': ['A table cell isn’t linked to a header', 'Mark header cells as TH and set their scope to row or column.'],
  '7.18.1-2': ['An annotation has no description', 'Add a description to the annotation or alternative text to its tag.'],
  '7.18.1-3': ['A form field has no label', 'Fill in the field’s tooltip with its label.'],
  '7.18.3-1': ['The tab order doesn’t follow the structure', 'Set the page’s tab order to “Use document structure”.'],
  '7.18.4-1': ['A form field isn’t in a Form tag', 'Place the field inside a Form tag.'],
  '7.18.5-1': ['A link isn’t in a Link tag', 'Place the link inside a Link tag.'],
  '7.18.5-2': ['A link has no description', 'Fill in the link’s Contents entry with its purpose.'],
  '7.21.4.1-1': ['A font isn’t embedded', 'Switch on font embedding when exporting.'],
  '7.21.7-1': ['Characters can’t be read as text', 'Export again with another font or PDF generator, so that characters map to Unicode.'],
};

const FALLBACK = ['other', 'Other', 'See the technical details for this rule.'];

export function guidanceFor(profile, clause, testNumber, tags = []) {
  const [id, label, hint] = CATEGORIES.find(([tag]) => tags.includes(tag)) ?? FALLBACK;
  const known = profile === 'ua1' ? UA1[`${clause}-${testNumber}`] : undefined;
  return { category: id, categoryLabel: label, title: known?.[0] ?? null, fix: known?.[1] ?? hint };
}
