import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

// Folders and files for the explorer. A file is one document; its scans and repaired copies are its versions.
export class FileError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const TOP = 'Files';
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

function cleanName(name, what, max = 200) {
  const clean = typeof name === 'string' ? name.replace(/\p{Cc}/gu, '').trim() : '';
  if (!clean) throw new FileError(400, `Enter a name for the ${what}.`);
  if (clean.length > max) throw new FileError(400, `Use a name of at most ${max} characters.`);
  return clean;
}

const baseName = (name) => name.replace(/\.pdf$/i, '');
// Every version carries the name of its file, so downloads and the history follow a new name.
export const versionName = (fileName, repaired) => (repaired ? `${baseName(fileName)}-repaired.pdf` : fileName);

export function createFiles(db, pdfPath) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS folders (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      name TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS files (
      id TEXT PRIMARY KEY,
      folder_id TEXT,
      name TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS scans_file ON scans (file_id);
  `);
  const allFolders = db.prepare('SELECT id, parent_id AS parentId, name FROM folders');
  const oneFolder = db.prepare('SELECT id, parent_id AS parentId, name FROM folders WHERE id = ?');
  const insertFolder = db.prepare('INSERT INTO folders (id, parent_id, name) VALUES (?, ?, ?)');
  const updateFolder = db.prepare('UPDATE folders SET parent_id = ?, name = ? WHERE id = ?');
  const deleteFolder = db.prepare('DELETE FROM folders WHERE id = ?');
  const oneFile = db.prepare('SELECT id, folder_id AS folderId, name FROM files WHERE id = ?');
  const namesIn = db.prepare('SELECT id, name FROM files WHERE folder_id IS ?');
  const insertFile = db.prepare('INSERT INTO files (id, folder_id, name) VALUES (?, ?, ?)');
  const updateFile = db.prepare('UPDATE files SET folder_id = ?, name = ? WHERE id = ?');
  const renameScans = db.prepare('UPDATE scans SET name = CASE WHEN original_id IS NULL THEN ? ELSE ? END WHERE file_id = ?');
  const deleteUnused = db.prepare('DELETE FROM files WHERE id NOT IN (SELECT file_id FROM scans WHERE file_id IS NOT NULL)');
  const fileScans = db.prepare(`SELECT id, name, scanned_at AS scannedAt, profile_label AS profileLabel, failed_checks AS failedChecks, original_id AS originalId
    FROM scans WHERE file_id = ? ORDER BY seq DESC`);
  // What the explorer shows of a file is its newest repaired version, or else its newest scan.
  const listFiles = (where) => db.prepare(`SELECT f.id, f.name, f.folder_id AS folderId, s.id AS scanId, s.size, s.scanned_at AS scannedAt,
      s.profile_label AS profileLabel, s.passed, s.failed_rules AS failedRules, s.original_id IS NOT NULL AS repaired,
      (SELECT COUNT(*) FROM scans WHERE file_id = f.id) AS scans
    FROM files f JOIN scans s ON s.seq = (SELECT seq FROM scans WHERE file_id = f.id ORDER BY original_id IS NOT NULL DESC, seq DESC LIMIT 1)
    WHERE ${where}`);
  const filesIn = listFiles('f.folder_id IS ?');
  const allFiles = listFiles('TRUE');
  const fileById = listFiles('f.id = ?');

  const shown = (row) => ({ ...row, passed: row.passed === 1, repaired: row.repaired === 1, hasPdf: existsSync(pdfPath(row.scanId)) });

  function needFolder(id) {
    const folder = id === null ? { id: null, parentId: null, name: TOP } : typeof id === 'string' && oneFolder.get(id);
    if (!folder) throw new FileError(404, 'This folder doesn’t exist. It may have been deleted.');
    return folder;
  }

  // From the top down to the folder itself.
  function pathOf(id) {
    const path = [];
    for (let folder = needFolder(id); ; folder = needFolder(folder.parentId)) {
      path.unshift({ id: folder.id, name: folder.name });
      if (folder.id === null) return path;
    }
  }

  function refuseTaken(siblings, id, name, what) {
    if (siblings.some((other) => other.id !== id && same(other.name, name))) throw new FileError(409, `There is already a ${what} called “${name}” there.`);
  }
  const foldersIn = (parentId) => allFolders.all().filter((folder) => folder.parentId === parentId);

  // "report.pdf", then "report (2).pdf" and so on.
  function freeName(folderId, name) {
    const taken = new Set(namesIn.all(folderId).map((file) => file.name.toLowerCase()));
    const base = baseName(name).slice(0, 190);
    let free = name;
    for (let n = 2; taken.has(free.toLowerCase()); n++) free = `${base} (${n}).pdf`;
    return free;
  }

  function newFile(name, folderId = null) {
    const place = folderId !== null && oneFolder.get(folderId) ? folderId : null; // the folder can be deleted during a scan
    const file = { id: randomUUID(), folderId: place, name: freeName(place, name) };
    insertFile.run(file.id, file.folderId, file.name);
    return file;
  }

  // Scans from before the explorer become files: a repaired copy belongs to its original, and the same PDF
  // scanned again is one file.
  function adoptOldScans() {
    const old = db.prepare('SELECT seq, id, name, size, original_id AS originalId FROM scans WHERE file_id IS NULL ORDER BY seq').all();
    if (!old.length) return;
    const assign = db.prepare('UPDATE scans SET file_id = ? WHERE seq = ?');
    const key = ({ name, size }) => JSON.stringify([name, size]);
    const alike = Map.groupBy(old.filter((scan) => !scan.originalId), key);
    const hash = ({ id }) => (existsSync(pdfPath(id)) ? createHash('sha256').update(readFileSync(pdfPath(id))).digest('hex') : id);
    const byContent = new Map(), byScan = new Map();
    db.exec('BEGIN');
    try {
      for (const scan of old) {
        let file;
        if (scan.originalId) {
          file = byScan.get(scan.originalId) ?? newFile(scan.name.replace(/-repaired\.pdf$/i, '.pdf'));
          byScan.set(scan.originalId, file);
        } else {
          const content = alike.get(key(scan)).length > 1 ? key(scan) + hash(scan) : scan.id;
          file = byContent.get(content) ?? newFile(scan.name);
          byContent.set(content, file);
        }
        byScan.set(scan.id, file);
        assign.run(file.id, scan.seq);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  adoptOldScans();

  return {
    needFolder,
    // The file a new scan belongs to.
    forScan: (name, { fileId = null, folderId } = {}) => oneFile.get(fileId) ?? newFile(name, folderId),
    versions: (fileId) => fileScans.all(fileId),
    file: (id) => oneFile.get(id),
    folderName: (id) => needFolder(id).name,
    removeUnused: () => deleteUnused.run(),

    list(folderId) {
      const path = pathOf(folderId);
      const tree = allFolders.all();
      const counts = Map.groupBy(db.prepare('SELECT folder_id AS folderId FROM files').all(), (file) => file.folderId);
      const folders = tree.filter((folder) => folder.parentId === folderId).map(({ id, name }) => ({
        id, name, files: counts.get(id)?.length ?? 0, folders: tree.filter((folder) => folder.parentId === id).length,
      }));
      return { path, tree, folders, files: filesIn.all(folderId).map(shown) };
    },
    search(words) {
      const wanted = words.toLowerCase().split(/\s+/).filter(Boolean);
      const files = allFiles.all().filter((file) => wanted.every((word) => file.name.toLowerCase().includes(word)));
      return { tree: allFolders.all(), folders: [], files: files.slice(0, 200).map((file) => ({ ...shown(file), path: pathOf(file.folderId) })), total: files.length };
    },
    // One file with its current version.
    open(id) {
      const row = fileById.get(id);
      if (!row) throw new FileError(404, 'This file doesn’t exist. It may have been deleted.');
      return shown(row);
    },
    addFolder(name, parentId = null) {
      const clean = cleanName(name, 'folder');
      needFolder(parentId);
      refuseTaken(foldersIn(parentId), null, clean, 'folder');
      const id = randomUUID();
      insertFolder.run(id, parentId, clean);
      return { id, name: clean };
    },
    changeFolder(id, { name, parent }) {
      const folder = needFolder(id);
      const parentId = parent === undefined ? folder.parentId : parent;
      const clean = name === undefined ? folder.name : cleanName(name, 'folder');
      if (pathOf(parentId).some((step) => step.id === id)) throw new FileError(409, 'A folder can’t be moved into itself.');
      refuseTaken(foldersIn(parentId), id, clean, 'folder');
      updateFolder.run(parentId, clean, id);
      return { id, name: clean };
    },
    changeFile(id, { name, folder }) {
      const file = oneFile.get(id);
      if (!file) throw new FileError(404, 'This file doesn’t exist. It may have been deleted.');
      const folderId = folder === undefined ? file.folderId : needFolder(folder).id;
      const clean = name === undefined ? file.name : `${baseName(cleanName(name, 'file'))}.pdf`;
      if (clean === '.pdf') throw new FileError(400, 'Enter a name for the file.');
      refuseTaken(namesIn.all(folderId), id, clean, 'file');
      db.exec('BEGIN');
      try {
        updateFile.run(folderId, clean, id);
        if (clean !== file.name) renameScans.run(clean, versionName(clean, true), id);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return { id, name: clean };
    },
    removeFolder(id) {
      needFolder(id);
      if (foldersIn(id).length || namesIn.all(id).length) throw new FileError(409, 'This folder isn’t empty. Move or delete what’s in it first.');
      return Number(deleteFolder.run(id).changes);
    },
  };
}
