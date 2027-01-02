import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createFiles } from './files.js';

// Keeps scan results in a database and each scanned PDF as a file next to it.
export function createStore(dataDir) {
  const pdfDir = join(dataDir, 'pdfs');
  mkdirSync(pdfDir, { recursive: true });
  const pdfPath = (id) => join(pdfDir, `${id}.pdf`);
  const db = new DatabaseSync(join(dataDir, 'scans.db'));
  // secure_delete overwrites deleted rows, so a deleted scan is really gone from the database.
  db.exec(`
    PRAGMA secure_delete = ON;
    PRAGMA temp_store = MEMORY;
    CREATE TABLE IF NOT EXISTS scans (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      size INTEGER NOT NULL,
      scanned_at TEXT NOT NULL,
      profile_label TEXT NOT NULL,
      passed INTEGER NOT NULL,
      failed_rules INTEGER NOT NULL,
      failed_checks INTEGER NOT NULL,
      report BLOB NOT NULL,
      original_id TEXT,
      checklist TEXT,
      file_id TEXT,
      made TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS sessions (
      fingerprint TEXT PRIMARY KEY,
      expires INTEGER NOT NULL
    ) STRICT;
  `);
  // Older databases don't have these columns yet.
  const columns = db.prepare('PRAGMA table_info(scans)').all().map((column) => column.name);
  for (const name of ['original_id', 'checklist', 'file_id', 'made']) {
    if (!columns.includes(name)) db.exec(`ALTER TABLE scans ADD COLUMN ${name} TEXT`);
  }
  const files = createFiles(db, pdfPath);
  const COLUMNS = `seq, id, name, size, scanned_at AS scannedAt, profile_label AS profileLabel,
    passed, failed_rules AS failedRules, failed_checks AS failedChecks, original_id AS originalId`;
  const insert = db.prepare(`INSERT INTO scans (id, name, size, scanned_at, profile_label, passed, failed_rules, failed_checks, report, original_id, checklist, file_id, made)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const page = db.prepare(`SELECT ${COLUMNS} FROM scans WHERE seq < ? ORDER BY seq DESC LIMIT ?`);
  const count = db.prepare('SELECT COUNT(*) AS total FROM scans');
  const one = db.prepare('SELECT id, name, size, scanned_at AS scannedAt, original_id AS originalId, file_id AS fileId, checklist, report FROM scans WHERE id = ?');
  const setChecklist = db.prepare('UPDATE scans SET checklist = ? WHERE id = ?');
  const remove = db.prepare('DELETE FROM scans WHERE id = ?');
  const removeAll = db.prepare('DELETE FROM scans');
  const addSession = db.prepare('INSERT INTO sessions VALUES (?, ?)');
  const session = db.prepare('SELECT 1 FROM sessions WHERE fingerprint = ? AND expires > ?');
  const removeSession = db.prepare('DELETE FROM sessions WHERE fingerprint = ?');
  const removeExpired = db.prepare('DELETE FROM sessions WHERE expires <= ?');

  return {
    files,
    // `originalId` is the scan that a changed PDF was made from; `report.made` says how: auto, edit, scan or restored. `checklist` holds what a person judged, see lib/wcag.js.
    // `place` is { fileId } for a new version of a file, or { folderId } for a new file.
    async add(name, pdf, report, originalId = null, checklist = {}, place = {}) {
      const scan = { id: randomUUID(), size: pdf.length, scannedAt: new Date().toISOString() };
      const path = pdfPath(scan.id);
      try {
        await writeFile(path, pdf, { flag: 'wx' });
      } catch (error) {
        // Without room for the PDF, the result is still worth keeping.
        console.error('Saving the PDF failed:', error);
        rmSync(path, { force: true });
      }
      db.exec('BEGIN');
      try {
        const file = files.forScan(name, place);
        insert.run(scan.id, file.name, scan.size, scan.scannedAt, report.profileLabel, report.passed ? 1 : 0,
          report.failedRules, report.failedChecks, gzipSync(JSON.stringify(report)), originalId, JSON.stringify(checklist), file.id, report.made ?? null);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        rmSync(path, { force: true });
        throw error;
      }
      return this.get(scan.id);
    },
    // Newest first. `before` is the seq of the last scan already shown.
    list({ before = Number.MAX_SAFE_INTEGER, limit = 50 } = {}) {
      return {
        total: count.get().total,
        scans: page.all(before, limit).map((scan) => ({ ...scan, passed: scan.passed === 1 })),
      };
    },
    get(id) {
      const row = one.get(id);
      if (!row) return null;
      const { report, originalId, fileId, checklist, ...scan } = row;
      const file = files.file(fileId);
      const original = originalId && one.get(originalId);
      return {
        ...JSON.parse(gunzipSync(report)),
        ...scan,
        checklist: JSON.parse(checklist ?? '{}'),
        hasPdf: existsSync(pdfPath(id)),
        // Null when the original was deleted.
        original: original ? { id: originalId, name: original.name, hasPdf: existsSync(pdfPath(originalId)) } : null,
        originalId,
        file: { ...file, folder: files.folderName(file.folderId), versions: files.versions(fileId), current: files.open(fileId).scanId },
      };
    },
    saveChecklist: (id, checklist) => Number(setChecklist.run(JSON.stringify(checklist), id).changes),
    // Path of the PDF, or null for scans from before PDFs were stored.
    pdf(id) {
      const row = one.get(id);
      return row && existsSync(pdfPath(id)) ? { name: row.name, path: pdfPath(id) } : null;
    },
    async readPdf(id) {
      return existsSync(pdfPath(id)) ? readFile(pdfPath(id)) : null;
    },
    // Files go first: if that fails the scan stays visible, and deleting can be tried again.
    remove(id) {
      rmSync(pdfPath(id), { force: true });
      const removed = Number(remove.run(id).changes);
      files.removeUnused();
      return removed;
    },
    // A file goes with all its versions.
    removeFile(id) {
      const versions = files.versions(id);
      for (const scan of versions) this.remove(scan.id);
      return versions.length;
    },
    removeAll() {
      rmSync(pdfDir, { recursive: true, force: true });
      mkdirSync(pdfDir, { recursive: true });
      const removed = Number(removeAll.run().changes);
      files.removeUnused();
      return removed;
    },
    // See lib/auth.js.
    addSession(fingerprint, expires) {
      removeExpired.run(Date.now());
      addSession.run(fingerprint, expires);
    },
    hasSession: (fingerprint) => Boolean(session.get(fingerprint, Date.now())),
    removeSession: (fingerprint) => { removeSession.run(fingerprint); },
    close: () => db.close(),
  };
}
