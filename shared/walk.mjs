// What happened to a signal after it was published. One function, used by the
// record (tools/watch-setups.mjs) and by the phone alerts (functions/api/
// alerts.js), so an alert can never say something the record does not.
//
// The rule the record uses: a third is banked at each target, and the stop
// moves to entry once TP1 is banked. Within one hourly bar that touches both
// the stop and a target, the STOP is taken as first.
const HOUR = 3600000;

// How long a setup is watched before it is closed at market. Why 240 and not
// 48: tools/hold-window-test.mjs, and the note in tools/watch-setups.mjs.
export const EXPIRY_HOURS = 240;
// Bars older than this cannot close anything: a feed outage must never
// manufacture a result.
export const STALE_BARS_MS = 6 * 3600000;

/**
 * s:    { direction, entry, sl, tp1, tp2, tp3, firedAt }
 * bars: hourly, oldest first, reaching back to BEFORE the signal fired.
 * Returns null when nothing can be said yet, otherwise
 *   { status: open|won|lost|expired, tpReached, resultR, maeR, mfeR, bars,
 *     reachedAt: {1: ms, 2: ms, 3: ms}, endedAt: ms | null }
 */
export function walk(s, bars, now = Date.now()) {
  const isBuy = s.direction === 'BUY';
  const slDist = Math.abs(s.entry - s.sl);
  const fired = Date.parse(s.firedAt);
  if (!(slDist > 0) || !Number.isFinite(fired) || !bars || !bars.length) return null;
  // Bars that start after the signal fired would hide a stop touched in the
  // gap, so the outcome is unknown, not a win.
  if (bars[0].t > fired) return null;

  // Only bars inside the watch window count. Without the upper limit a setup
  // first graded weeks later would be credited with targets reached long after
  // it should have been closed, so the answer would depend on when it was asked.
  const deadline = fired + EXPIRY_HOURS * HOUR;
  const seen = bars.filter((b) => b.t > fired && b.t < deadline);
  if (!seen.length) return null;

  const rOf = (px) => (typeof px === 'number' && Number.isFinite(px)) ? Math.abs(px - s.entry) / slDist : null;
  const r1 = rOf(s.tp1), r2 = rOf(s.tp2), r3 = rOf(s.tp3);
  let tp = 0, banked = 0, open = 1, stop = s.sl, mae = 0, mfe = 0, lastClose = null;
  const reachedAt = {};
  const done = (status, i, endedAt, extra) => ({ status, tpReached: tp, resultR: banked,
    maeR: mae / slDist, mfeR: mfe / slDist, bars: i + 1, reachedAt, endedAt: Math.min(endedAt, now), ...extra });

  for (let i = 0; i < seen.length; i++) {
    const b = seen[i];
    lastClose = b.c;
    const adv = isBuy ? s.entry - b.l : b.h - s.entry;
    const fav = isBuy ? b.h - s.entry : s.entry - b.l;
    if (adv > mae) mae = adv;
    if (fav > mfe) mfe = fav;

    const stopHit = isBuy ? b.l <= stop : b.h >= stop;
    let reached = 0;
    if (r1 != null && (isBuy ? b.h >= s.tp1 : b.l <= s.tp1)) reached = 1;
    if (r2 != null && (isBuy ? b.h >= s.tp2 : b.l <= s.tp2)) reached = 2;
    if (r3 != null && (isBuy ? b.h >= s.tp3 : b.l <= s.tp3)) reached = 3;

    if (stopHit) {
      banked += open * (tp === 0 ? -1 : 0);
      return done(tp > 0 ? 'won' : 'lost', i, b.t + HOUR);
    }
    while (reached > tp) {
      const nx = tp + 1, rh = nx === 1 ? r1 : nx === 2 ? r2 : r3;
      if (rh == null) break;
      tp = nx; banked += rh / 3; open = Math.max(0, open - 1 / 3);
      reachedAt[tp] = Math.min(b.t + HOUR, now);
      if (tp === 1) stop = s.entry;          // from here the trade cannot lose
    }
    if (tp === 3) return done('won', i, b.t + HOUR);
  }

  const ageH = (now - fired) / HOUR;
  const newest = bars[bars.length - 1].t;
  // Either the bars run past the deadline (so the closing price is known for
  // good), or the newest one is current.
  const freshEnough = newest >= deadline || (now - newest) < STALE_BARS_MS;
  if (ageH >= EXPIRY_HOURS && lastClose != null && freshEnough) {
    const moved = isBuy ? lastClose - s.entry : s.entry - lastClose;
    banked += open * (moved / slDist);
    return done('expired', seen.length - 1, deadline, { closedAtMarket: true });
  }
  return { status: 'open', tpReached: tp, resultR: null, maeR: mae / slDist, mfeR: mfe / slDist,
           bars: seen.length, reachedAt, endedAt: null };
}

/* Same pair and direction within 12 hours is one move, the rule the Ledger and
   History already use. Returns the FIRST row of each move: the one a person
   could have acted on. Later rows are the same setup being republished. */
export const MOVE_GAP_MS = 12 * HOUR;
export function firstOfEachMove(rows) {
  const last = new Map(), out = [];
  const dated = rows.filter((x) => x && Number.isFinite(Date.parse(x.firedAt)))
    .sort((a, b) => Date.parse(a.firedAt) - Date.parse(b.firedAt));
  for (const x of dated) {
    const k = `${x.pair}|${x.direction}`, t = Date.parse(x.firedAt), prev = last.get(k);
    last.set(k, t);
    if (prev != null && t - prev < MOVE_GAP_MS) continue;
    out.push(x);
  }
  return out;
}
