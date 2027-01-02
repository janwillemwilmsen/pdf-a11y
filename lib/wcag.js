// The WCAG 2.1 and 2.2 criteria, levels A and AA, that matter most for PDFs and need a person to judge.
// `tab` is the part of the workspace that helps with it, see PLACES in public/tagging.js.
export const CRITERIA = [
  { id: '1.1.1', level: 'A', title: 'Text alternatives', tab: 'Images', question: 'Does every image that matters have a description that tells what it means, and are the others marked as decoration?' },
  { id: '1.2.2', level: 'A', title: 'Captions and transcripts', question: 'Do videos have captions and an audio description, and do sound recordings have a transcript?' },
  { id: '1.3.1', level: 'A', title: 'Structure', tab: 'This page', question: 'Is everything tagged as what it looks like: headings, lists, tables with header cells, paragraphs?' },
  { id: '1.3.2', level: 'A', title: 'Reading order', tab: 'This page', question: 'Does the text make sense when read in the order of the numbers on the page?' },
  { id: '1.3.3', level: 'A', title: 'Not by position or shape alone', question: 'Are instructions clear without seeing the page? “The box on the right” or “the round button” isn’t enough.' },
  { id: '1.4.1', level: 'A', title: 'Not by colour alone', question: 'Is everything clear without colour? Think of charts, required fields marked in red, and links that only differ in colour.' },
  { id: '1.4.3', level: 'AA', title: 'Contrast of text', tab: 'Contrast', question: 'Does text have a contrast of at least 4.5 to 1, or 3 to 1 if it is large? Logos and pure decoration don’t count.' },
  { id: '1.4.5', level: 'AA', title: 'No text in images', question: 'Is text real text instead of part of a picture? Logos are fine.' },
  { id: '1.4.11', level: 'AA', title: 'Contrast of icons and charts', tab: 'Contrast', question: 'Do icons, form fields and the parts of charts have a contrast of at least 3 to 1 with what is next to them? Pick the colours from the page.' },
  { id: '2.1.1', level: 'A', title: 'Keyboard', question: 'Can links, form fields and buttons be used with only a keyboard?' },
  { id: '2.3.1', level: 'A', title: 'No flashing', question: 'Does nothing flash more than three times per second?' },
  { id: '2.4.2', level: 'A', title: 'Title', tab: 'Title and language', question: 'Does the document title say what the document is about?' },
  { id: '2.4.3', level: 'A', title: 'Tab order', question: 'Does the Tab key go through links and form fields in a logical order?' },
  { id: '2.4.4', level: 'A', title: 'Link texts', tab: 'Links', question: 'Is it clear from each link, or the text around it, where it goes?' },
  { id: '2.4.6', level: 'AA', title: 'Clear headings and labels', tab: 'Headings', question: 'Do headings and the labels of form fields describe what they belong to?' },
  { id: '3.1.1', level: 'A', title: 'Language of the document', tab: 'Title and language', question: 'Is the right language set?' },
  { id: '3.1.2', level: 'AA', title: 'Text in another language', tab: 'Other languages', question: 'Are parts in another language marked? Names, technical terms and common loanwords don’t count.' },
  { id: '3.3.2', level: 'A', title: 'Form instructions', question: 'Does every form field have a label, and is it clear what to fill in, what is required and what went wrong?' },
  { id: '4.1.2', level: 'A', title: 'Form fields for screen readers', question: 'Does a screen reader say the name, kind and value of every form field?' },
];

const RESULTS = ['pass', 'fail', 'na'];

// Keeps only known criteria and results. Returns null for anything that isn't a checklist.
export function cleanChecklist(input) {
  if (typeof input !== 'object' || !input || Array.isArray(input)) return null;
  const checked = {};
  for (const { id } of CRITERIA) {
    const { result, note } = input[id] ?? {};
    const answer = {
      ...(RESULTS.includes(result) && { result }),
      ...(typeof note === 'string' && note.trim() && { note: note.trim().slice(0, 1000) }),
    };
    if (Object.keys(answer).length) checked[id] = answer;
  }
  return checked;
}
