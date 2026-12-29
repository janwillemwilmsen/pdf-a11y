import { api, renderReport } from './shared.js';

const $ = (id) => document.getElementById(id);
const id = new URLSearchParams(location.search).get('id') ?? '';

try {
  const report = await api(`/api/scans/${encodeURIComponent(id)}`);
  $('name').textContent = report.name;
  document.title = `${report.name} – PDF accessibility checker`;
  $('report').replaceChildren(...renderReport(report, 2));
  $('report').hidden = false;
  $('status').textContent = '';
} catch (error) {
  $('status').textContent = error.message;
}
