// /api/health — single-page system status. Use this to verify the website
// is fully operational from any browser.
//
// Visit https://forexsight.pages.dev/api/health

import { readPublished } from './_published.js';

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const origin = `${url.protocol}//${url.host}`;
  const checks = {};
  let allGreen = true;

  // 1) How old is the published signal list? GitHub is asked to scan about every
  // 15 to 30 minutes and is often hours late, so this says which it is.
  if (!env.TRADES_KV) { checks.kv = { ok: false, msg: 'KV not bound' }; allGreen = false; }
  try {
    const got = await readPublished('latest-signals', context);
    const ts = got ? Number(got.j.ts) || 0 : 0;
    if (!ts) { checks.signals = { ok: false, msg: 'the published signal list could not be read' }; allGreen = false; }
    else {
      const ageMin = Math.round((Date.now() - ts) / 60000), isFresh = ageMin <= 60;
      checks.signals = { ok: isFresh, count: (got.j.signals || []).length, ageMinutes: ageMin, fresh: isFresh, readFrom: got.src,
        msg: isFresh ? 'fresh' : `the last market scan was ${ageMin} minutes ago — GitHub is starting the scan job late` };
      if (!isFresh) allGreen = false;
    }
  } catch (e) { checks.signals = { ok: false, error: e.message }; allGreen = false; }

  // 1b) Is the 15-minute clock running, and did its last alert check work?
  try {
    const hb = env.TRADES_KV ? await env.TRADES_KV.get('cron-heartbeat-v2', 'json') : null;
    const last = hb && hb.latest;
    const ageMin = last ? Math.round((Date.now() - last.ts) / 60000) : null;
    const bad = last ? (last.results || []).filter((r) => r.status !== 200) : [];
    const ok = ageMin != null && ageMin <= 30 && bad.length === 0;
    checks.clock = { ok, ageMinutes: ageMin, msg: last == null ? 'no heartbeat received'
      : bad.length ? `its last run failed: ${bad.map((r) => `${r.path} ${r.status}`).join(', ')}` : ok ? 'running' : 'it has missed at least two runs' };
    if (!ok) allGreen = false;
  } catch (e) { checks.clock = { ok: false, error: e.message }; allGreen = false; }

  // The price probe is opt-in (?deep=1) so that polling this page costs nothing.
  const deep = url.searchParams.get('deep') === '1';
  const [pricesRes] = deep
    ? await Promise.allSettled([fetch(`${origin}/api/prices?symbol=EURUSD=X`).then(async r => ({ r, data: await r.json() }))])
    : [{ status: 'skipped' }];

  // 3) Prices endpoint
  if (pricesRes.status === 'skipped') {
    checks.prices = { ok: true, skipped: true, msg: 'price probe not run — add ?deep=1' };
  } else if (pricesRes.status === 'fulfilled') {
    const { r, data } = pricesRes.value;
    checks.prices = {
      ok: r.ok && Array.isArray(data.ohlc) && data.ohlc.length > 50,
      status: r.status,
      bars: data.ohlc ? data.ohlc.length : 0,
    };
    if (!checks.prices.ok) allGreen = false;
  } else {
    checks.prices = { ok: false, error: pricesRes.reason?.message || String(pricesRes.reason) };
    allGreen = false;
  }

  // v354 — Workers AI binding check
  checks.workersAI = {
    ok: !!(env.AI && typeof env.AI.run === 'function'),
    msg: (env.AI && typeof env.AI.run === 'function')
      ? 'AI binding attached — chart bot fallback via Llama 3.3 70B fp8-fast'
      : 'AI binding NOT attached — enable it in Cloudflare Pages dashboard: Settings → Functions → Bindings → Add binding → AI · Variable name: AI',
    anthropicKeySet: !!env.ANTHROPIC_API_KEY,
  };

  // 4) Push subscriptions count
  try {
    if (env.TRADES_KV) {
      const list = await env.TRADES_KV.list({ prefix: 'pushsub:' });
      checks.pushSubscriptions = { ok: true, count: list.keys.length };
    } else {
      checks.pushSubscriptions = { ok: false, msg: 'KV not bound' };
    }
  } catch (e) {
    checks.pushSubscriptions = { ok: false, error: e.message };
  }

  // 5) Math/version sanity — v404: updated ranges for v395 TP multipliers.
  //   v395 raised TP1 mult 1.5→2, TP2 3→4, TP3 5→7 (40% more pips)
  //   Real signals now show R:R ~4.5 on TP3. TP1 is ~1.5R+ on tight-SL
  //   setups (structure SL wins) or ~1.3R on ATR SL. Just require:
  //     TP1 ≥ 1R (break-even at ≥50% WR)
  //     TP3 ≥ 2R (real edge)
  //     TP1 < TP3 (correct ordering)
  try {
    if (!deep) throw { _skip: true };
    const got = await readPublished('latest-signals', context);
    const data = got ? got.j : {};
    const s = (data.signals || [])[0];
    if (s && s.entry && s.sl && s.tp1) {
      const slDist = Math.abs(s.entry - s.sl);
      const tp1Dist = Math.abs(s.entry - s.tp1);
      const tp3Dist = s.tp3 ? Math.abs(s.entry - s.tp3) : null;
      const tp1Ratio = tp1Dist / slDist;
      const tp3Ratio = tp3Dist ? tp3Dist / slDist : null;
      const tp1Ok = tp1Ratio >= 1.0;
      const tp3Ok = tp3Ratio == null || tp3Ratio >= 2.0;
      const orderOk = tp3Dist == null || tp1Dist < tp3Dist;
      const correct = tp1Ok && tp3Ok && orderOk;
      checks.math = {
        ok: correct,
        sampleSignal: `${s.pair} ${s.direction}`,
        slDist: slDist.toFixed(5),
        tp1Dist: tp1Dist.toFixed(5),
        tp1Ratio: tp1Ratio.toFixed(2),
        tp3Ratio: tp3Ratio == null ? 'n/a' : tp3Ratio.toFixed(2),
        expected: 'TP1 ≥ 1R, TP3 ≥ 2R, TP1 < TP3',
      };
      if (!correct) allGreen = false;
    } else {
      checks.math = { ok: true, msg: 'no signals currently — math check skipped' };
    }
  } catch (e) {
    checks.math = e && e._skip
      ? { ok: true, skipped: true, msg: 'math check not run — add ?deep=1' }
      : { ok: false, error: e.message };
  }

  return new Response(JSON.stringify({
    status: allGreen ? 'GREEN' : 'YELLOW',
    timestamp: new Date().toISOString(),
    version: 'one-list',
    summary: allGreen ? 'All systems operational' : 'Some checks need attention',
    checks,
  }, null, 2), {
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    },
  });
}
