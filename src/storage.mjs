import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function readRecords(file) {
  try {
    const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(rows)) throw new Error('Invalid record store');
    return rows;
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

// The CLI and the running console can both change tokens. Serialize their
// read-modify-write operations so a concurrent edit cannot undo revocation.
export function updateRecords(file, edit) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = file + '.lock';
  const fd = fs.openSync(lock, 'wx', 0o600);
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    const rows = edit(readRecords(file));
    fs.writeFileSync(tmp, JSON.stringify(rows, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.closeSync(fd);
    fs.rmSync(lock, { force: true });
    fs.rmSync(tmp, { force: true });
  }
}
