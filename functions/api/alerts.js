// /api/alerts — the only thing that tells a phone about a signal.
//
// The clock (engine-clock/) calls this every 15 minutes. It reads the moves in
// the published record (data/open-now.json), checks each against current hourly
// prices with the same function that writes the record (shared/walk.mjs), and
// sends one notification when a new setup is published, a target is reached, or
// the setup ends.
//
// Before 20 Dec 2026 alerts came from three places that disagreed: a GitHub
// step, the second engine in check-signals, and a target monitor whose code
// parsed an already-parsed list and swallowed the error; its live tracker held
// no signals when it was removed.
import { broadcast } from './_push-lib.js';
import { readPublished, json } from './_published.js';
import { MARKETS, hourlyBarsUrl, parseBars } from '../../shared/markets.mjs';
import { walk } from '../../shared/walk.mjs';

const STATE = 'alerts-v1';
// Nothing older than this is announced. An alert about a price from this
// morning is worse than none.
export const FRESH_MS = 2 * 3600000;

const fmt = (v) => {
  const a = Math.abs(v);
  return v.toFixed(a >= 10000 ? 1 : a >= 1000 ? 2 : a >= 100 ? 3 : a >= 10 ? 4 : 5);
};
const rText = (r) => `${r > 0 ? '+' : ''}${r.toFixed(2)}R before costs`;

/**
 * Pure. Given one move, what the walk says, and what was already announced,
 * returns { next, push }: the state to remember, and a message or null.
 * r is null when no bar has closed since it was published.
 */
export function decide(m, r, seen, now) {
  const tp = r ? r.tpReached : 0, ended = r && r.status !== 'open' ? r.status : null;
  const next = { tp, end: ended };
  const name = `${m.pair} ${m.direction}`;
  const fresh = (t) => Number.isFinite(t) && now - t < FRESH_MS;
  const say = (title, body, kind) => ({ next, push: { title, body, tag: `${m.key}|${kind}`, data: { url: '/', pair: m.pair, direction: m.direction } } });

  if (!seen && fresh(Date.parse(m.firedAt))) {
    // Already finished or past a target before anyone was told: nothing to act on.
    if (ended || tp > 0) return { next, push: null };
    return say(`${name}${m.proven ? '' : ' · unproven'}`,
      `New setup. Entry ${fmt(m.entry)} · Stop ${fmt(m.sl)} · TP1 ${fmt(m.tp1)}`, 'new');
  }
  const was = seen || { tp: 0, end: null };
  if (ended && !was.end) {
    if (!fresh(r.endedAt)) return { next, push: null };
    if (ended === 'lost') return say(`${name} · stopped out`, `Price reached the stop at ${fmt(m.sl)}. Result ${rText(r.resultR)}.`, 'end');
    if (tp === 3) return say(`${name} · TP3 reached`, `All three targets done. Result ${rText(r.resultR)}.`, 'end');
    if (ended === 'won') return say(`${name} · finished after TP${tp}`, `Price came back to the entry at ${fmt(m.entry)}. Result ${rText(r.resultR)}.`, 'end');
    return say(`${name} · time ran out`, `Closed after 10 days. Result ${rText(r.resultR)}.`, 'end');
  }
  if (!ended && tp > was.tp) {
    if (!fresh(r.reachedAt[tp])) return { next, push: null };
    const at = fmt([m.tp1, m.tp2, m.tp3][tp - 1]);
    return say(`${name} · TP${tp} reached`, tp === 1
      ? `Price touched ${at}. The plan: close a third and move your stop to your entry, ${fmt(m.entry)}.`
      : `Price touched ${at}. The plan: close another third.`, `tp${tp}`);
  }
  return { next, push: null };
}

async function barsFor(pair, fromMs, now) {
  for (const host of ['query2.finance.yahoo.com', 'query1.finance.yahoo.com']) {
    try {
      const r = await fetch(hourlyBarsUrl(MARKETS[pair], fromMs, now, host), { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) continue;
      const b = parseBars(await r.json());
      if (b && b.length) return b;
    } catch { /* next host */ }
  }
  return null;
}

export async function onRequest(context) {
  const { request, env } = context;
  // Only the clock. It can make phones buzz, so it fails closed.
  if (!env.CLOCK_KEY) return json({ ok: false, error: 'alerts locked: no CLOCK_KEY is configured on this site' }, 503);
  if (request.headers.get('x-clock-key') !== env.CLOCK_KEY) return json({ ok: false, error: 'unauthorized' }, 401);
  const kv = env.TRADES_KV;
  if (!kv) return json({ ok: false, error: 'KV not bound' }, 500);

  const now = Date.now();
  const list = await readPublished('open-now', context);
  if (!list || !Array.isArray(list.j.moves)) return json({ ok: false, error: 'the published list of open moves could not be read' }, 502);
  const moves = list.j.moves.filter((m) => MARKETS[m.pair]);

  const oldest = {};
  for (const m of moves) oldest[m.pair] = Math.min(oldest[m.pair] ?? Infinity, Date.parse(m.firedAt));
  const bars = {};
  await Promise.all(Object.keys(oldest).map(async (p) => { bars[p] = await barsFor(p, oldest[p] - 7 * 86400000, now); }));

  const before = (await kv.get(STATE, 'json').catch(() => null)) || {};
  const after = {}, events = [], noPrice = [];
  let subscribers = null;
  for (const m of moves) {
    const b = bars[m.pair];
    // No prices: say nothing, remember nothing, try again next time.
    if (!b) { if (!noPrice.includes(m.pair)) noPrice.push(m.pair); if (before[m.key]) after[m.key] = before[m.key]; continue; }
    const { next, push } = decide(m, walk(m, b, now), before[m.key], now);
    after[m.key] = next;
    if (!push) continue;
    const res = await broadcast(env, push);
    subscribers = res.subscribers;
    events.push({ key: m.key, title: push.title, sent: res.sent, failed: res.failed });
    // Every send failed: forget it happened, so the next run tries again.
    if (res.failed > 0 && res.sent === 0) { if (before[m.key]) after[m.key] = before[m.key]; else delete after[m.key]; }
  }
  if (JSON.stringify(after) !== JSON.stringify(before)) await kv.put(STATE, JSON.stringify(after), { expirationTtl: 30 * 86400 });

  return json({ ok: true, moves: moves.length, priced: moves.filter((m) => bars[m.pair]).length, noPrice,
    listAgeMinutes: Math.round((now - (Number(list.j.ts) || 0)) / 60000), events, subscribers });
}
