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

// Everything below the file name, for a new scan and for one from the history.
// `level` is the heading level for the issue groups.
export function renderReport(report, level) {
  const nodes = [
    el('p', { className: 'summary', textContent: summarise(report) }),
    el('p', { className: 'muted' }, 'Scanned ', formatDate(report.scannedAt),
      ` · ${report.profileLabel} · ${plural(report.passedRules, 'rule', 'rules')} passed · ${formatSize(report.size)}`),
    report.sourceUrl ? el('p', { className: 'muted source', textContent: `From ${report.sourceUrl}` }) : '',
  ];
  for (const [label, issues] of Map.groupBy(report.issues, (issue) => issue.categoryLabel)) {
    nodes.push(el(`h${level}`, { className: 'group', textContent: label }), ...issues.map(renderIssue));
  }

  const download = el('button', { type: 'button', className: 'quiet', textContent: 'Download report (JSON)' });
  download.setAttribute('aria-label', `Download report (JSON): ${report.name}`);
  download.addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
    const link = el('a', { href: URL.createObjectURL(blob), download: `${report.name.replace(/\.pdf$/i, '')}-accessibility.json` });
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  });
  nodes.push(el('div', { className: 'actions' }, download));
  return nodes;
}

function renderIssue(issue) {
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
    ));
  });
  return details;
}
