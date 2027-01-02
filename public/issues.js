// What veraPDF found, sorted by who can solve it: the automatic fixes, a person here, or the source document.
import { el, plural, resultBadge, summarise } from './shared.js';
import { isClaim, setCurrent, solvedIn } from './tagging.js';

export function createIssues({ root, model, config, post, currentPage, describe, fixAll, goTo, rescan, restore }) {
  let chosen = null; // { issue, place } that is framed on the page
  let started = null; // the result this visit began with

  const automatic = (issue) => model.scan.profile === 'ua1' && !model.scan.repair?.method
    && (config.automatic.any.includes(issue.id) || (model.scan.about?.tagged === false && config.automatic.untagged.includes(issue.id)));
  const placesOf = (issue) => model.places[issue.id] ?? issue.locations.slice(0, 50).map(({ page }) => (page ? { page, boxes: null } : null));
  const keyOf = (issue, i) => `issue:${issue.id}:${i}`;

  // ---- On the page: a red mark at every place that a person has to look at ----

  function sendMarks() {
    const page = currentPage();
    const marks = new Map(); // one for each spot, also if several things are wrong there
    for (const issue of model.scan.issues.filter((one) => !automatic(one))) {
      placesOf(issue).forEach((place, i) => {
        const spot = place?.page === page && place.box && place.box.map((value) => value.toFixed(2)).join();
        if (spot && !marks.has(spot)) marks.set(spot, { key: keyOf(issue, i), box: place.box, name: '!', state: 'issue' });
      });
    }
    post('names', { page, names: [...marks.values()].slice(0, 300) });
  }

  const rowOf = (id, i) => root.querySelector(`details[data-issue="${id}"] .place[data-places~="${i}"]`);

  function show(issue, i) {
    const place = placesOf(issue)[i];
    const row = rowOf(issue.id, i);
    chosen = row?.dataset.key ?? keyOf(issue, i);
    for (const other of root.querySelectorAll('.place')) setCurrent(other, other === row);
    post('show', { page: place.page, boxes: place.box ? [place.box] : null });
  }

  // ---- The list ----

  function placeRow(issue, place, i, times, text) {
    const go = el('button', { type: 'button', className: 'quiet', textContent: `Page ${place.page}` });
    go.setAttribute('aria-label', `Show on page ${place.page}: ${issue.title}`);
    go.addEventListener('click', () => show(issue, i));
    const row = el('li', { className: 'place' }, go, el('span', { className: 'muted', textContent: `${text ?? ''}${times > 1 ? ` (${times} times)` : ''}` }));
    if (solvedIn(issue, model.scan.profile) && (place.box || place.tags?.length)) {
      const fix = el('button', { type: 'button', className: 'quiet', textContent: 'Fix' });
      fix.setAttribute('aria-label', `Fix: ${issue.title}, page ${place.page}`);
      fix.addEventListener('click', () => { show(issue, i); goTo(solvedIn(issue, model.scan.profile), place); });
      row.append(fix);
    }
    row.dataset.key = keyOf(issue, i);
    setCurrent(row, row.dataset.key === chosen);
    return row;
  }

  function issueCard(issue, open) {
    const numbers = [...new Set([...issue.pages, ...placesOf(issue).map((place) => place?.page)])].filter(Boolean).sort((a, b) => a - b);
    const pages = numbers.length ? `page ${numbers.slice(0, 6).join(', ')}${numbers.length > 6 ? ' and more' : ''}` : 'whole file';
    const body = el('div', { className: 'issue-body' });
    const node = el('details', { className: 'issue', open: open.has(issue.id) },
      el('summary', {}, el('span', { className: 'issue-title', textContent: issue.title }), el('span', { className: 'issue-meta', textContent: `${plural(issue.count, 'place', 'places')} · ${pages}` })), body);
    node.dataset.issue = issue.id;
    const fill = () => {
      if (!node.open || body.childElementCount) return;
      const places = placesOf(issue), where = solvedIn(issue, model.scan.profile);
      // Several places in one item are one row.
      const found = new Map();
      places.forEach((place, i) => {
        if (!place) return;
        const item = describe(place), key = item?.key ?? `${place.page} ${place.box?.map((value) => value.toFixed(2)) ?? i}`;
        if (found.has(key)) found.get(key).all.push(i);
        else found.set(key, { place, all: [i], text: item?.text });
      });
      const rows = [...found.values()].map(({ place, all, text }) => {
        const row = placeRow(issue, place, all[0], all.length, text);
        row.dataset.places = ` ${all.join(' ')} `;
        return row;
      });
      const fixHere = where && !rows.some((row) => row.childElementCount > 2)
        && el('button', { type: 'button', className: 'quiet', textContent: `Open ${where}` });
      if (fixHere) fixHere.addEventListener('click', () => goTo(where));
      body.append(where || automatic(issue) ? '' : el('p', { textContent: issue.fix }),
        rows.length ? el('ul', { className: 'places' }, ...rows) : el('p', { className: 'muted', textContent: 'This is about the whole file, so there is no place to show.' }),
        issue.count > places.length ? el('p', { className: 'muted', textContent: `The first ${places.length} of ${issue.count.toLocaleString('en')} places.` }) : '', fixHere || '',
        el('details', { className: 'technical' }, el('summary', { textContent: 'Technical details' }),
          el('p', { textContent: `${issue.requirement} (${issue.specification}, clause ${issue.clause}, test ${issue.testNumber})` }),
          issue.category !== 'other' ? el('p', {}, el('a', { href: `/help#${issue.category}`, target: '_blank', rel: 'noopener', textContent: `About ${issue.categoryLabel.toLowerCase()} (opens in a new tab)` })) : ''));
    };
    node.addEventListener('toggle', fill);
    fill();
    return node;
  }

  function autoCard(count) {
    const { scan } = model;
    if (!config.repair) return '';
    const again = Boolean(scan.repair?.method);
    if (again && scan.passed) return '';
    const untagged = scan.about?.tagged === false;
    const button = el('button', { type: 'button', className: again ? 'quiet' : 'button', textContent: again ? 'Run the automatic fixes again' : untagged ? 'Add tags and fix automatically' : 'Fix automatically' });
    button.addEventListener('click', fixAll);
    if (again) return el('p', {}, button);
    return el('div', { className: 'auto' },
      el('p', { textContent: untagged ? 'This PDF has no tags, so screen readers can’t use its structure. Software can make a first proposal, which you then check under Content. Or tag everything there yourself.'
        : count ? `Software can solve ${count} of these ${scan.failedRules === 1 ? 'issue' : 'issues'}, without changing how the pages look.`
          : 'Software can fill in a missing title, language, link descriptions and bookmarks, without changing how the pages look.' }),
      button,
      el('p', { className: 'muted', textContent: 'Nothing is changed until you choose this. The PDF as it is now stays under Versions.' }));
  }

  function draw() {
    const { scan } = model;
    started ??= scan;
    const open = new Set([...root.querySelectorAll('details.issue[open]')].map((node) => node.dataset.issue));
    const groups = { auto: [], here: [], source: [], last: [] };
    for (const issue of scan.issues) groups[isClaim(issue) ? 'last' : automatic(issue) ? 'auto' : config.repair && solvedIn(issue, scan.profile) ? 'here' : 'source'].push(issue);
    const standard = el('select', { id: 'standard' }, ...Object.entries(config.profiles).map(([value, textContent]) => el('option', { value, textContent, selected: value === scan.profile })));
    const again = el('button', { type: 'button', className: 'quiet', textContent: 'Scan again' });
    again.addEventListener('click', () => rescan(standard.value));
    const older = scan.file.current !== scan.id;
    const back = el('button', { type: 'button', className: 'button', textContent: 'Make this the current version' });
    back.addEventListener('click', restore);
    const section = (title, about, issues) => (issues.length ? [el('h3', { textContent: `${title} (${issues.length})` }), el('p', { className: 'muted', textContent: about }), ...issues.map((issue) => issueCard(issue, open))] : []);
    const done = scan.repair && (scan.repair.changes.length || scan.repair.warnings.length);
    root.replaceChildren(
      older ? el('div', { className: 'auto' }, el('p', { textContent: 'You’re looking at an older version. If you change it, the result becomes the current version.' }), back) : '',
      el('div', { className: 'result' }, resultBadge(scan.passed), el('strong', { textContent: summarise(scan) })),
      started !== scan ? el('p', { className: 'muted', textContent: `It was ${plural(started.failedRules, 'issue', 'issues')} in ${plural(started.failedChecks, 'place', 'places')} when you started.` }) : '',
      autoCard(groups.auto.length),
      ...section('Solved by the automatic fixes', 'You don’t have to do these yourself.', groups.auto),
      ...section('Fix these here', 'Open an issue, and choose Fix at a place.', groups.here),
      ...section('Fix these in the source document', 'For example in Word or InDesign; then export the PDF again.', groups.source),
      ...section('For last', 'Only when everything else is right, and a person has checked the file.', groups.last),
      el('p', { className: 'muted', textContent: 'veraPDF can’t judge everything. Also go through Other checks.' }),
      done ? el('details', { className: 'technical' }, el('summary', { textContent: 'What was changed so far' }),
        el('ul', {}, ...scan.repair.changes.map((textContent) => el('li', { textContent }))),
        scan.repair.warnings.length ? el('p', {}, el('strong', { textContent: 'Check this yourself' })) : '',
        el('ul', {}, ...scan.repair.warnings.map((textContent) => el('li', { textContent })))) : '',
      older ? '' : el('div', { className: 'choice' }, el('label', { htmlFor: 'standard', textContent: 'Standard' }), standard, again));
  }

  return {
    draw,
    sendMarks,
    // The issues at a tag or piece of untagged content, for its row under Content.
    async reveal(id, i) {
      const node = root.querySelector(`details[data-issue="${id}"]`);
      if (!node) return;
      node.open = true;
      await new Promise((resolve) => { setTimeout(resolve); }); // filled when it opens
      show(model.scan.issues.find((issue) => issue.id === id), i);
      const row = rowOf(id, i);
      (row ?? node).scrollIntoView({ block: 'center' });
      (row?.querySelector('button') ?? node.querySelector('summary')).focus({ preventScroll: true });
    },
    picked(key) {
      const [, id, i] = key.split(':');
      this.reveal(id, Number(i));
    },
  };
}
