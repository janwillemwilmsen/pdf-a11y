import { api, el, plural } from './shared.js';

const $ = (id) => document.getElementById(id);
const REPAIR = { true: 'Fix automatically can often fix this.', untagged: 'Fix automatically can often fix this in PDFs without tags.' };

try {
  const guide = await api('/api/guide');
  $('guide').append(...guide.flatMap(({ id, label, about, rules }) => [
    el('h3', { id, textContent: label }),
    el('p', { textContent: about }),
    el('details', {},
      el('summary', {}, el('span', { className: 'issue-title', textContent: plural(rules.length, 'issue', 'issues') })),
      el('ul', { className: 'rules' }, ...rules.map(({ rule, title, fix, repair }) => el('li', {},
        el('strong', { textContent: title }), ' ', el('span', { className: 'muted', textContent: `(${rule})` }),
        el('br'), fix, repair ? ` ${REPAIR[repair]}` : null))),
    ),
  ]));
  $('status').textContent = `${plural(guide.reduce((sum, { rules }) => sum + rules.length, 0), 'issue', 'issues')} in ${guide.length} subjects.`;
  // The subjects didn't exist yet when the browser looked for the address's anchor.
  const target = location.hash && $(location.hash.slice(1));
  if (target) {
    target.scrollIntoView();
    if (target.nextElementSibling?.nextElementSibling?.matches('#guide details')) target.nextElementSibling.nextElementSibling.open = true;
  }
} catch (error) {
  $('status').textContent = error.message;
}
