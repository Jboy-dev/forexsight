// The whole record: the working book plus the archive, one row per key.
//
// The working book (data/open-setups.json) keeps only the newest 400 signals;
// tools/watch-setups.mjs moves finished ones older than that into
// data/signal-archive.json. Until 22 Dec 2026 three of the four tools that
// study the record read the book alone, so the Ledger tab showed the full
// record (2,313 trades since September) beside a "record" of the last 17 days
// (228 trades), with nothing to say they were different periods.
import { readFileSync } from 'fs';

const read = (p) => { try { const d = JSON.parse(readFileSync(p, 'utf8')); return Array.isArray(d) ? d : []; } catch { return []; } };

export function readRecord(dir = 'data') {
  const byKey = new Map();
  for (const s of [...read(`${dir}/signal-archive.json`), ...read(`${dir}/open-setups.json`)]) {
    if (s && s.key) byKey.set(s.key, s);           // the book's copy wins: it is the more recent
  }
  return [...byKey.values()].sort((a, b) => (Date.parse(a.firedAt) || 0) - (Date.parse(b.firedAt) || 0));
}
