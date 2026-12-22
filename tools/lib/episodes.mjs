// v469 — ONE MOVE IS ONE OBSERVATION.
//
// The engine republishes a setup on every scan while its conditions still
// hold, and the watcher banks each publication as its own row. A trending
// instrument therefore produces a long run of near-identical rows that all
// resolve together — 28 ETH BUY rows inside a nine-dollar entry band on the
// 19th, every one of them a full winner.
//
// Treating those as independent samples inflates every statistic computed
// from them. Measured on this book: 247 resolved rows collapse to 35 real
// episodes, a factor of 7. Uncorrected it moved the average from -0.221R to
// -0.005R and promoted three slices to "positive edge, interval clears zero"
// that a correct count does not support.
//
// Shared by the brain and the self-evaluator so the two can never disagree
// about what counts as a sample.
//
// The rule is the one the Ledger and the page use: the same market and direction
// within 12 hours of the previous signal is the same move (MOVE_GAP_MS). Until
// 22 Dec 2026 this file kept a move open for as long as its first trade could
// run, up to 240 hours, so the brain counted 72 "episodes" where the Ledger
// counted far more on the same rows, and the two could not be compared.
import { MOVE_GAP_MS } from '../../shared/walk.mjs';

export function toEpisodes(rows) {
  const sorted = rows.slice().sort((a, b) => String(a.firedAt).localeCompare(String(b.firedAt)));
  const eps = [], running = new Map();
  for (const x of sorted) {
    const t = Date.parse(x.firedAt);
    if (!Number.isFinite(t)) continue;
    const k = `${x.pair}|${x.direction}`, e = running.get(k);
    if (e && t - e.lastAt < MOVE_GAP_MS) { e.members.push(x); e.lastAt = t; continue; }
    const fresh = { pair: x.pair, direction: x.direction, firedAt: x.firedAt, lastAt: t, members: [x] };
    running.set(k, fresh); eps.push(fresh);
  }
  return eps.map(e => {
    const rs = e.members.map(m => m.resultR).filter(v => typeof v === 'number');
    const rep = { ...e.members[0] };
    if (rs.length) rep.resultR = rs.reduce((a, b) => a + b, 0) / rs.length;
    const maes = e.members.map(m => m.maeR).filter(v => typeof v === 'number');
    const mfes = e.members.map(m => m.mfeR).filter(v => typeof v === 'number');
    if (maes.length) rep.maeR = maes.reduce((a, b) => a + b, 0) / maes.length;
    if (mfes.length) rep.mfeR = mfes.reduce((a, b) => a + b, 0) / mfes.length;
    rep._episodeSize = e.members.length;
    return rep;
  });
}
