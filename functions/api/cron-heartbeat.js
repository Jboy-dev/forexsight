// /api/cron-heartbeat — proof the always-on clock (engine-clock/) is running.
//
// The clock POSTs here after every tick; GET shows the last beats.
//
// 16 Dec 2026: this used to keep the beat in the Cache API. That cache is per
// Cloudflare data centre: the clock's POST landed in one city and every GET
// was answered from another, so it said "No heartbeat received yet" whether
// or not the clock ran. Probably why the old preview clock always looked
// dead. It is now ONE KV key holding the latest beat plus the last 20: one
// read and one write per tick, 96 writes a day at 15 minutes, inside the
// free plan's 1,000.

const KEY = 'cron-heartbeat-v2';
const EXPECTED_SEC = 15 * 60;

export async function onRequest(context) {
  const { request, env } = context;
  const kv = env.TRADES_KV;
  if (!kv) return _json({ ok: false, error: 'no KV binding' }, 500);

  if (request.method === 'POST') {
    let body = null;
    try { body = await request.json(); } catch {}
    const ts = Number(body && body.ts) || Date.now();
    const record = {
      ts,
      isoTime: new Date(ts).toISOString(),
      receivedAt: new Date().toISOString(),
      source: String((body && body.source) || 'unknown').slice(0, 40),
      results: Array.isArray(body && body.results) ? body.results.slice(0, 10) : [],
    };
    let prev = null;
    try { prev = await kv.get(KEY, 'json'); } catch {}
    const history = [record, ...((prev && prev.history) || [])].slice(0, 20);
    await kv.put(KEY, JSON.stringify({ latest: record, history }), { expirationTtl: 7 * 24 * 3600 });
    return _json({ ok: true, stored: record });
  }

  let saved = null;
  try { saved = await kv.get(KEY, 'json'); } catch {}
  const latest = saved && saved.latest;
  if (!latest) {
    return _json({ ok: true, isFresh: false, note: 'No heartbeat received yet: the clock has not run, or has not reached this site.', history: [] });
  }
  const ageSec = Math.round((Date.now() - latest.ts) / 1000);
  return _json({
    ok: true,
    version: 'v463-kv-heartbeat',
    lastFired: latest.isoTime,
    source: latest.source,
    ageSeconds: ageSec,
    ageMinutes: Math.round(ageSec / 60),
    isFresh: ageSec < 2 * EXPECTED_SEC,   // fresh if it beat within two intervals
    expectedIntervalSec: EXPECTED_SEC,
    lastResults: latest.results,
    history: (saved.history || []).slice(0, 10).map((h) => ({
      isoTime: h.isoTime,
      ageMinutes: Math.round((Date.now() - h.ts) / 60000),
      results: (h.results || []).map((r) => `${String(r.path || '').replace('/api/', '')}:${r.status}`).join(' '),
    })),
  });
}

function _json(payload, status = 200) {
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    },
  });
}
