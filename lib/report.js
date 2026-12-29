import { guidanceFor } from './guidance.js';

export const PROFILES = {
  ua1: 'PDF/UA-1 (ISO 14289-1)',
  ua2: 'PDF/UA-2 (ISO 14289-2, PDF 2.0)',
  wt1a: 'WTPDF 1.0 Accessibility (PDF 2.0)',
};

export class ReportError extends Error {}

// Contexts look like root/document[0]/pages[3](12 0 obj PDPage)/annots[0](...); pages are 0-based.
export function pageOf(context = '') {
  const match = /\/pages\[(\d+)\]/.exec(context);
  return match ? Number(match[1]) + 1 : null;
}

// veraPDF answers HTTP 200 even when it could not read the file, so failures are detected here.
export function normaliseReport(raw, profile) {
  const job = raw?.report?.jobs?.[0];
  if (!job) throw new ReportError('veraPDF returned no result for this file.');

  const result = job.validationResult?.[0];
  if (job.taskException || !result?.details) {
    const detail = job.taskException?.exceptionMessage ?? '';
    throw new ReportError(
      /encrypt|password/i.test(detail)
        ? 'This PDF is password-protected. Remove the password and try again.'
        : 'veraPDF couldn’t read this file. It may be damaged or not a real PDF.',
    );
  }

  const issues = (result.details.ruleSummaries ?? [])
    .filter((rule) => rule.status === 'failed')
    .map((rule) => {
      const locations = (rule.checks ?? []).map((check) => ({
        page: pageOf(check.context),
        context: check.context,
        message: check.errorMessage ?? rule.description,
      }));
      const guidance = guidanceFor(profile, rule.clause, rule.testNumber, rule.tags);
      return {
        ...guidance,
        id: `${rule.clause}-${rule.testNumber}`,
        title: guidance.title ?? locations[0]?.message ?? rule.description,
        requirement: rule.description,
        specification: rule.specification,
        clause: rule.clause,
        testNumber: rule.testNumber,
        count: rule.failedChecks,
        pages: [...new Set(locations.map((l) => l.page).filter(Boolean))].sort((a, b) => a - b),
        locations,
        truncated: rule.failedChecks > locations.length,
      };
    })
    .sort((a, b) => a.clause.localeCompare(b.clause, 'en', { numeric: true }) || a.testNumber - b.testNumber);

  return {
    profile,
    profileLabel: PROFILES[profile],
    passed: result.compliant === true,
    passedRules: result.details.passedRules,
    failedRules: result.details.failedRules,
    failedChecks: result.details.failedChecks,
    issues,
  };
}
