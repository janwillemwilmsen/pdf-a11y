import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';

// Keeps scan results. The PDFs themselves are never stored.
export function createStore(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  // secure_delete overwrites deleted rows, so a deleted scan is really gone from the file.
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
      report BLOB NOT NULL
    ) STRICT;
  `);
  const COLUMNS = `seq, id, name, size, scanned_at AS scannedAt, profile_label AS profileLabel,
    passed, failed_rules AS failedRules, failed_checks AS failedChecks`;
  const insert = db.prepare(`INSERT INTO scans (id, name, size, scanned_at, profile_label, passed, failed_rules, failed_checks, report)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const page = db.prepare(`SELECT ${COLUMNS} FROM scans WHERE seq < ? ORDER BY seq DESC LIMIT ?`);
  const count = db.prepare('SELECT COUNT(*) AS total FROM scans');
  const one = db.prepare('SELECT id, name, size, scanned_at AS scannedAt, report FROM scans WHERE id = ?');
  const remove = db.prepare('DELETE FROM scans WHERE id = ?');
  const removeAll = db.prepare('DELETE FROM scans');

  return {
    add(name, size, report) {
      const scan = { id: randomUUID(), name, size, scannedAt: new Date().toISOString() };
      insert.run(scan.id, name, size, scan.scannedAt, report.profileLabel, report.passed ? 1 : 0,
        report.failedRules, report.failedChecks, gzipSync(JSON.stringify(report)));
      return scan;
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
      const { report, ...scan } = row;
      return { ...JSON.parse(gunzipSync(report)), ...scan };
    },
    remove: (id) => Number(remove.run(id).changes),
    removeAll: () => Number(removeAll.run().changes),
    close: () => db.close(),
  };
}
