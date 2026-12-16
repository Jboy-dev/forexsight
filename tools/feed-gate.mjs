// feed-gate — the last check before the signal feed is saved to GitHub.
//
//   node tools/feed-gate.mjs        # run in a workflow just before `git add data/`
//
// It compares data/latest-signals.json (what this run produced) with the copy
// already committed (HEAD). If the new one should not replace the old one, the
// committed copy is put back and the reason printed; everything else this run
// produced is still saved. It never fails the job itself.
//
// Refused, and why:
//   - not JSON, or no timestamp: a torn or foreign file.
//   - fails tools/validate-signals.mjs: untradeable geometry, banned tier...
//   - OLDER than the committed feed: a stale copy must never overwrite a newer
//     one (it happened on 6 Dec: old output overwrote fixed signals).
//   - EMPTY because the scan broke, replacing a feed that had signals. An empty
//     feed is a true statement when the market has nothing (Quorum: "no signal
//     is the market, not a fault"), so it is kept when the scan says it ran:
//     the offline generator reports how many instruments it scanned and how
//     many failed; the live scanner reports its state.
import { readFileSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { pathToFileURL } from 'url';

const FILE = 'data/latest-signals.json';
const HEALTHY_STATES = new Set(['firing', 'watching', 'validating', 'quiet-session', 'weekend']);

export function scanRan(feed) {
  if (feed.source === 'offline-generator') {
    const scanned = Number(feed.scanned), faults = Number(feed.faults);
    return Number.isFinite(scanned) && scanned > 0 && Number.isFinite(faults) && faults * 2 < scanned;
  }
  const st = feed.scannerStatus && feed.scannerStatus.state;
  return HEALTHY_STATES.has(st);
}

// Pure: (new feed or null if unparseable, committed feed or null, validator ok?) -> verdict
export function judgeFeed(next, prev, validatorOk) {
  if (!next || typeof next !== 'object') return { keep: false, why: 'the new feed is not valid JSON' };
  if (!Number.isFinite(Number(next.ts)) || Number(next.ts) <= 0) return { keep: false, why: 'the new feed has no timestamp' };
  if (!validatorOk) return { keep: false, why: 'the new feed fails tools/validate-signals.mjs' };
  if (!prev) return { keep: true, why: 'no committed feed to compare with' };
  if (Number(prev.ts) > Number(next.ts)) return { keep: false, why: `the new feed (${new Date(+next.ts).toISOString()}) is OLDER than the committed one (${new Date(+prev.ts).toISOString()})` };
  const nNew = (next.signals || []).length, nOld = (prev.signals || []).length;
  if (nNew === 0 && nOld > 0 && !scanRan(next))
    return { keep: false, why: `the new feed is empty and does not show a working scan (${next.source || 'unknown source'}: scanned ${next.scanned ?? '?'}, faults ${next.faults ?? '?'}, state ${next.scannerStatus?.state ?? '?'}); keeping the ${nOld} committed signal(s)` };
  return { keep: true, why: `${nNew} signal(s), ${nNew === 0 ? 'empty because nothing qualifies — the scan ran' : 'valid'}` };
}

function main() {
  let next = null, prev = null, committed = null;
  try { next = JSON.parse(readFileSync(FILE, 'utf8')); } catch {}
  try { committed = execFileSync('git', ['show', `HEAD:${FILE}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); prev = JSON.parse(committed); } catch {}
  let validatorOk = false;
  try { execFileSync(process.execPath, ['tools/validate-signals.mjs', FILE], { stdio: 'inherit' }); validatorOk = true; } catch {}
  const v = judgeFeed(next, prev, validatorOk);
  if (v.keep) { console.log(`feed-gate: KEEP — ${v.why}`); return; }
  if (committed != null) {
    writeFileSync(FILE, committed);
    console.log(`feed-gate: REFUSED — ${v.why}. The committed feed was put back; the rest of this run is still saved.`);
  } else {
    console.log(`feed-gate: REFUSED — ${v.why}. There is no committed feed to put back.`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main();
