// v499 — fetch the deepest DAILY history available per instrument.
//
// Yahoo silently downsamples when asked for range=max: a request for daily bars
// over twenty years comes back as 275 monthly ones. Explicit period1/period2
// returns the real series — 5,900 daily bars instead of 275. Worth knowing,
// because a backtest run on monthly bars mislabelled as daily would look fine
// and mean nothing.
import { writeFileSync, mkdirSync, existsSync, statSync, readdirSync, readFileSync } from 'fs';
import { MARKETS as PAIRS, isCrypto } from '../shared/markets.mjs';

// A copy is fresh when it already holds the last FINISHED day, judged from the
// prices inside it. This used to be "the file is under 72 hours old", but file
// times say when a copy was made, not what is in it, so the Market tab sat on
// prices through 20 Dec until the 23rd. A re-fetch that brings nothing new
// (a holiday) is not repeated for 6 hours.
const RETRY_H = 6;
export function lastFinishedDay(pair, nowMs) {
  const d = new Date(nowMs); d.setUTCHours(0, 0, 0, 0); d.setUTCDate(d.getUTCDate() - 1);
  if (!isCrypto(pair)) while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
// The trading day a daily bar belongs to. Yahoo stamps them anywhere from 23:00
// the evening before (currencies, London midnight in summer) to 14:30 (US
// indices, the open), so six hours on puts every one on its own date.
export const barDay = (t) => new Date(t + 6 * 3600000).toISOString().slice(0, 10);
export function needsFetch(path, pair, nowMs) {
  if (!existsSync(path)) return true;
  let last = null;
  try { const b = JSON.parse(readFileSync(path, 'utf8')); last = b.length ? barDay(b[b.length - 1].t) : null; } catch {}
  if (last && last >= lastFinishedDay(pair, nowMs)) return false;
  return (nowMs - statSync(path).mtimeMs) / 3600000 >= RETRY_H;
}
if (process.argv[1] && !import.meta.url.endsWith(process.argv[1].split('/').pop())) { /* imported */ } else {
mkdirSync('data/deep', { recursive: true });
const p1 = Math.floor(new Date('1970-01-01').getTime()/1000), p2 = Math.floor(Date.now()/1000);
let fetched=0, reused=0;
for (const [pair, sym] of Object.entries(PAIRS)) {
  const path = `data/deep/${pair.replace('/','-')}.json`;
  if (!needsFetch(path, pair, Date.now())) { reused++; continue; }
  try {
    const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&period1=${p1}&period2=${p2}`,
      { headers:{'User-Agent':'Mozilla/5.0'}, signal: AbortSignal.timeout(45000) });
    if (!r.ok) { console.log(`  ${pair}: HTTP ${r.status}`); continue; }
    const d = await r.json(); const res = d?.chart?.result?.[0];
    const t = res?.timestamp||[], q = res?.indicators?.quote?.[0];
    if (!q) continue;
    const bars=[];
    for (let i=0;i<t.length;i++){
      if (q.open[i]==null||q.high[i]==null||q.low[i]==null||q.close[i]==null) continue;
      bars.push({t:t[i]*1000,o:q.open[i],h:q.high[i],l:q.low[i],c:q.close[i]});
    }
    if (bars.length < 600) { console.log(`  ${pair}: only ${bars.length} bars`); continue; }
    writeFileSync(path, JSON.stringify(bars)); fetched++;
  } catch(e){ console.log(`  ${pair}: ${e.message.slice(0,45)}`); }
}
const have = readdirSync('data/deep').filter(f=>f.endsWith('.json')).length;
console.log(`deep history: ${fetched} fetched, ${reused} still fresh — ${have} instruments`);
}
