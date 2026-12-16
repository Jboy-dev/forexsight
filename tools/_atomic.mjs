// Atomic JSON saves — the Quorum store pattern.
//
// writeFileSync straight onto the real file leaves it half-written if the
// process dies mid-write, and the next reader gets a JSON parse error. Here the
// new content goes to a temporary file first, is flushed to disk, the previous
// good copy is kept as <file>.bak, and only then is the temporary file renamed
// over the real one. A rename on the same disk is all-or-nothing, so a reader
// sees either the old file or the new one, never a torn one.
import { writeFileSync, renameSync, copyFileSync, existsSync, openSync, fsyncSync, closeSync, mkdirSync } from 'fs';
import { dirname } from 'path';

export function writeJsonAtomic(file, value, { pretty = true, backup = true } = {}) {
  // Serialise BEFORE touching the disk: if this throws, nothing changes.
  const text = pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value);
  if (typeof text !== 'string') throw new Error(`writeJsonAtomic(${file}): value is not serialisable`);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  const fd = openSync(tmp, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  if (backup && existsSync(file)) copyFileSync(file, `${file}.bak`);
  renameSync(tmp, file);
}
