import { api, renderReport } from './shared.js';

const $ = (id) => document.getElementById(id);
const id = new URLSearchParams(location.search).get('id') ?? '';

try {
  const [report, config] = await Promise.all([api(`/api/scans/${encodeURIComponent(id)}`), api('/api/config')]);
  $('name').textContent = report.name;
  $('folder').textContent = report.file.folderId ? `Folder: ${report.file.folder}` : 'All files';
  if (report.file.folderId) $('folder').href = `/files?folder=${report.file.folderId}`;
  document.title = `${report.name} – PDF accessibility checker`;
  $('report').replaceChildren(...renderReport(report, 2, {
    config,
    onNew: (scan) => { location.href = `/scan?id=${scan.id}`; },
  }));
  $('report').hidden = false;
  $('status').textContent = '';
} catch (error) {
  $('status').textContent = error.message;
}
