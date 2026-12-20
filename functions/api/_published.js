// The published files, read by the site's own functions.
//
// There is ONE signal list: data/latest-signals.json, written by
// tools/generate-signals.mjs on GitHub and checked by tools/feed-gate.mjs. The
// functions here only ever READ it. Until 20 Dec 2026 a second engine lived in
// /api/check-signals with 15 markets and different filters, and the two kept
// overwriting each other (18 Dec: 1 signal at 16:39, 9 at 16:42). Worse, the
// page showed the second engine's signals whenever GitHub was late, and those
// were never written to the record.
const RAW = 'https://raw.githubusercontent.com/Jboy-dev/forexsight/main/data/';

// GitHub's copy is newest; the deployed copy is the fallback. Newest wins.
export async function readPublished(name, context) {
  const origin = new URL(context.request.url).origin;
  const asset = new Request(`${origin}/data/${name}.json`);
  const get = async (src, p) => {
    try { const r = await p; if (!r.ok) return null; const j = await r.json(); return j && typeof j === 'object' ? { src, j } : null; } catch { return null; }
  };
  const got = (await Promise.all([
    get('github', fetch(`${RAW}${name}.json`, { cf: { cacheTtl: 60 }, signal: AbortSignal.timeout(8000) })),
    get('deployed', context.env.ASSETS ? context.env.ASSETS.fetch(asset) : fetch(asset)),
  ])).filter(Boolean);
  got.sort((a, b) => (Number(b.j.ts) || 0) - (Number(a.j.ts) || 0));
  return got[0] || null;
}

export function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

export async function publishedSignals(context) {
  const got = await readPublished('latest-signals', context);
  if (!got) return json({ ok: false, error: 'the published signal list could not be read', ts: 0, count: 0, signals: [] }, 503);
  return json({ ...got.j, readFrom: got.src });
}
