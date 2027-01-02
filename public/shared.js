// File names and PDF contents are untrusted, so text only ever goes in through textContent.
export function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((child) => child != null));
  return node;
}

export const plural = (n, one, many) => `${n.toLocaleString('en')} ${n === 1 ? one : many}`;

export function formatSize(bytes) {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// [1,2,3,7] -> "1–3, 7"
function formatPages(pages) {
  const ranges = [];
  for (const page of pages) {
    const last = ranges.at(-1);
    if (last && page === last[1] + 1) last[1] = page;
    else ranges.push([page, page]);
  }
  const shown = ranges.slice(0, 12).map(([a, b]) => (a === b ? `${a}` : `${a}–${b}`)).join(', ');
  return ranges.length > 12 ? `${shown} and more` : shown;
}

export function formatDate(iso) {
  const date = new Date(iso);
  const text = date.toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
  return el('time', { dateTime: iso, textContent: text });
}

export function resultBadge(passed) {
  return el('span', { className: `badge ${passed ? 'pass' : 'fail'}`, textContent: passed ? 'Passed' : 'Issues found' });
}

export function summarise(report) {
  return report.passed
    ? 'No issues found by the automated checks'
    : `${plural(report.failedRules, 'issue', 'issues')} found, in ${plural(report.failedChecks, 'place', 'places')}`;
}

// JSON request that turns every failure into an Error with a readable message.
export async function api(path, options) {
  let response, data;
  try {
    response = await fetch(path, options);
    data = await response.json();
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new Error('Couldn’t reach the server. Check that it is running.');
  }
  if (!response.ok) throw new Error(data.error);
  return data;
}

const pdfUrl = (id) => `/api/scans/${id}/pdf`;

const list = (items) => el('ul', {}, ...items.map((item) => el('li', {}, item)));

export function languageName(code) {
  try { return new Intl.DisplayNames('en', { type: 'language' }).of(code); } catch { return code; }
}

export function languageSelect(current) {
  const codes = new Set([current ?? '', 'nl', 'en', 'de', 'fr', 'es', 'it', 'pt', 'pl', 'tr', 'ar', 'uk']);
  const select = el('select');
  select.append(...[...codes].map((code) => el('option', { value: code, textContent: code ? languageName(code) : 'Choose a language' })));
  return select;
}

function changesOf({ title, lang, changes }) {
  const all = [
    title.changed && `Title set to “${title.value}”`,
    lang.changed && `Language set to ${languageName(lang.value)}`,
    ...changes,
  ].filter(Boolean);
  return all.length ? all : ['Nothing yet.'];
}

// Runs a slow action from a button: one at a time, with progress and errors in `message`.
export async function runAction(button, message, busy, action) {
  if (button.getAttribute('aria-disabled') === 'true') return;
  button.setAttribute('aria-disabled', 'true'); // unlike `disabled`, this keeps the focus
  message.className = 'action-status';
  message.textContent = busy;
  try {
    await action();
  } catch (error) {
    message.className = 'action-status error';
    message.textContent = error.message;
  }
  button.removeAttribute('aria-disabled');
}

// What a person judged in the WCAG checklist.
function renderChecklist({ checklist }, level, criteria = []) {
  const judged = criteria.filter((item) => checklist?.[item.id]?.result);
  if (!judged.length) return '';
  const count = (wanted) => judged.filter((item) => checklist[item.id].result === wanted).length;
  const noted = criteria.filter((item) => checklist[item.id] && (checklist[item.id].result === 'fail' || checklist[item.id].note));
  return el('section', { className: 'repair' },
    el(`h${level}`, { textContent: 'WCAG checklist' }),
    el('p', {}, `Judged by a person: ${judged.length} of ${criteria.length} points. ${count('pass')} pass, ${count('fail')} fail, ${plural(count('na'), 'doesn’t', 'don’t')} apply.`),
    noted.length ? list(noted.map(({ id: key, title }) => el('span', {},
      el('strong', { textContent: `${title} (${key})${{ pass: ': pass', fail: ': fail', na: ': doesn’t apply' }[checklist[key].result] ?? ''}` }), checklist[key].note ? `. ${checklist[key].note}` : ''))) : null);
}

// What was changed in this version and the ones before it, and what still needs a person.
function renderChanges(report, level) {
  const { before, warnings, sameLook, imagesWithout } = report.repair;
  const heading = (textContent) => el(`h${level + 1}`, { textContent });
  const review = [...warnings];
  if (imagesWithout) review.push(`${plural(imagesWithout, 'image still needs', 'images still need')} a description, or should be marked as decoration.`);
  return el('section', { className: 'repair' },
    el(`h${level}`, { textContent: 'What was changed' }),
    before.profile === report.profile ? el('p', {}, 'Failed checks: ', el('strong', { textContent: `${before.failedChecks.toLocaleString('en')} → ${report.failedChecks.toLocaleString('en')}` }),
      ` · Issues: ${before.failedRules} → ${report.failedRules}`) : null,
    sameLook ? el('p', { textContent: 'The pages look the same as in the PDF that was uploaded.' }) : null,
    list(changesOf(report.repair)),
    ...(review.length ? [heading('Check this yourself'), list(review)] : []));
}

const STANDARD_NAMES = { ua1: 'PDF/UA-1', ua2: 'PDF/UA-2', wt1a: 'WTPDF 1.0 Accessibility' };

// The standard that suits this PDF: the one it claims to follow, or else the one for its version.
const suitedTo = ({ claims, version }) => ['ua2', 'wt1a', 'ua1'].find((claim) => claims.includes(claim)) ?? (Number(version) >= 2 ? 'ua2' : 'ua1');

function describePdf({ version, tagged, claims }) {
  const names = claims.map((claim) => STANDARD_NAMES[claim] ?? claim);
  return `This PDF: version ${version} · ${tagged ? 'has tags' : 'has no tags'} · ${names.length
    ? `says it follows ${names.join(' and ')}` : 'doesn’t say which standard it follows'}`;
}

// Why another standard than the one just used would suit the PDF better, or null.
function betterStandard({ about, profile }) {
  const best = suitedTo(about);
  if (best === profile) return null;
  if (about.claims.includes(best)) {
    return about.claims.includes(profile) ? null : { best, why: `This PDF says it follows ${STANDARD_NAMES[best]}, but it was checked against ${STANDARD_NAMES[profile]}.` };
  }
  if (best === 'ua1') return { best, why: `${STANDARD_NAMES[profile]} is only for PDF 2.0, so this file always fails it. PDF/UA-1 suits it better.` };
  return profile === 'ua1' ? { best, why: 'This is a PDF 2.0 file. PDF/UA-1 is for older versions, so PDF/UA-2 suits it better.' } : null;
}

// Everything below the file name, for a new scan and for one from the history.
// `level` is the heading level for the issue groups; `onNew` shows the scan that scanning again makes.
export function renderReport(report, level, { config = {}, onNew }) {
  const statusLine = () => {
    const line = el('p', { className: 'action-status' });
    line.setAttribute('role', 'status');
    return line;
  };
  const message = statusLine();
  const nodes = [
    el('p', { className: 'summary', textContent: summarise(report) }),
    el('p', { className: 'muted' }, 'Scanned ', formatDate(report.scannedAt),
      ` · ${report.profileLabel} · ${plural(report.passedRules, 'rule', 'rules')} passed · ${formatSize(report.size)}`),
    report.about ? el('p', { className: 'muted', textContent: describePdf(report.about) }) : '',
    report.made === 'edit' && !report.repair ? el('p', { className: 'muted', textContent: 'This version was edited by hand in Darkline.' }) : '',
    report.sourceUrl ? el('p', { className: 'muted source', textContent: `From ${report.sourceUrl}` }) : '',
  ];
  const download = el('button', { type: 'button', className: 'quiet', textContent: 'Download report (JSON)' });
  download.setAttribute('aria-label', `Download report (JSON): ${report.name}`);
  download.addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
    const link = el('a', { href: URL.createObjectURL(blob), download: `${report.name.replace(/\.pdf$/i, '')}-accessibility.json` });
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  });
  const actions = el('div', { className: 'actions' }, download);
  let rescan = '';
  const current = report.file?.current === report.id;
  if (report.hasPdf) {
    const work = el('a', { className: 'button', href: `/edit?file=${report.file.id}${current ? '' : `&version=${report.id}`}`, textContent: current ? 'Open and fix' : 'Open this older version' });
    work.setAttribute('aria-label', `${work.textContent}: ${report.name}`);
    actions.prepend(...(config.darkline === false ? [] : [work]), el('a', { href: `/api/scans/${report.id}/pdf?download`, textContent: 'Download PDF' }));
    if (current) {
      const standard = el('select', { id: `standard-${report.id}` });
      standard.append(...Object.entries(config.profiles ?? { [report.profile]: report.profileLabel })
        .map(([value, textContent]) => el('option', { value, textContent, selected: value === report.profile })));
      const again = el('button', { type: 'button', className: 'quiet', textContent: 'Scan again' });
      again.setAttribute('aria-label', `Scan again: ${report.name}`);
      again.addEventListener('click', () => runAction(again, message, 'Scanning…',
        async () => onNew(await api(`/api/scans/${report.id}/rescan?profile=${standard.value}`, { method: 'POST' }))));
      rescan = el('div', { className: 'actions rescan' },
        el('label', { htmlFor: standard.id, textContent: 'Standard' }), standard, again);
      const better = report.about && betterStandard(report);
      if (better) {
        standard.value = better.best;
        nodes.push(el('p', { className: 'advice' }, el('strong', { textContent: 'Another standard suits this file better. ' }),
          `${better.why} It is already chosen below: use Scan again.`));
      }
    }
  } else if (report.id) {
    actions.append(el('span', { className: 'muted', textContent: 'The PDF of this scan isn’t stored.' }));
  }
  nodes.push(actions, rescan, message);
  const others = report.file?.versions.filter((scan) => scan.id !== report.id) ?? [];
  if (others.length) {
    nodes.push(el('p', { className: 'versions-title' }, el('strong', { textContent: 'Other versions of this file' })), list(others.map((scan) =>
      el('span', {}, el('a', { href: `/scan?id=${scan.id}` }, formatDate(scan.scannedAt)),
        `, ${plural(scan.failedChecks, 'failed check', 'failed checks')} (${scan.profileLabel})`))));
  }
  if (report.repair) nodes.push(renderChanges(report, level));
  nodes.push(renderChecklist(report, level, config.criteria));

  for (const [label, issues] of Map.groupBy(report.issues, (issue) => issue.categoryLabel)) {
    nodes.push(el(`h${level}`, { className: 'group', textContent: label }), ...issues.map(renderIssue));
  }
  return nodes;
}

export function renderIssue(issue) {
  const where = issue.pages.length
    ? `${issue.pages.length === 1 ? 'Page' : 'Pages'} ${formatPages(issue.pages)}${issue.truncated ? ' and possibly more' : ''}`
    : null;
  const details = el('details', {},
    el('summary', {},
      el('span', { className: 'issue-title', textContent: issue.title }),
      el('span', { className: 'issue-meta', textContent: [plural(issue.count, 'place', 'places'), where].filter(Boolean).join(' · ') }),
    ),
  );
  // Long reports have thousands of locations, so build them only when opened.
  details.addEventListener('toggle', () => {
    if (details.childElementCount > 1) return;
    const shown = issue.locations.slice(0, 50);
    details.append(el('div', { className: 'issue-body' },
      el('p', {}, el('strong', { textContent: 'How to fix: ' }), issue.fix),
      el('p', {}, el('strong', { textContent: 'Requirement: ' }), `${issue.requirement} (${issue.specification}, clause ${issue.clause}, test ${issue.testNumber})`),
      el('p', {}, el('strong', { textContent: shown.length < issue.count ? `First ${shown.length} of ${issue.count.toLocaleString('en')} places:` : 'Places:' })),
      el('ul', {}, ...shown.map((location) => el('li', {},
        `${location.page ? `Page ${location.page}: ` : ''}${location.message}`,
        el('code', { textContent: location.context }),
      ))),
      // In a new tab, because leaving the start page clears its results.
      issue.category && issue.category !== 'other' ? el('p', { className: 'more' }, el('a', {
        href: `/help#${issue.category}`, target: '_blank', rel: 'noopener', textContent: `About ${issue.categoryLabel.toLowerCase()} (opens in a new tab)`,
      })) : null,
    ));
  });
  return details;
}
