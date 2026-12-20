// Sends one hand-written notification to every subscribed phone, for testing
// that alerts arrive. Signal alerts do NOT come through here: /api/alerts is the
// only thing that announces signals.
//
// Body schema (POST JSON):
//   {
//     "title": "📐 SMC A+ EUR/USD BUY — 87%",
//     "body":  "Entry 1.0823 · SL 1.0810 · TP1 1.0846",
//     "tag":   "smc-EUR/USD-2026-05-09T22",   (optional, dedup hint)
//     "url":   "/",                            (where tap should navigate)
//     "vibrate": [60, 40, 60, 40, 60]          (optional)
//   }
//
// Requires the PUSH_KEY secret, sent as the x-push-key header. With no
// PUSH_KEY configured it refuses everything (503) rather than sending to anyone.

import { broadcast } from './_push-lib.js';

function bad(msg, status = 400) {
  return new Response(JSON.stringify({ error: msg }), {
    status, headers: { 'Content-Type': 'application/json' },
  });
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== 'POST') return bad('POST only', 405);
  if (!env.TRADES_KV) return bad('KV not bound', 500);

  // Auth. Until 16 Dec 2026 this read `if (env.CRON_KEY && auth !== env.CRON_KEY)`
  // and CRON_KEY was never set, so the check was skipped entirely: anyone on the
  // internet could POST a title and every subscriber's phone would show it
  // (probed that day with a payload that could not send — the reply was
  // "payload must include title", not 401). It now fails CLOSED: with no
  // PUSH_KEY configured, nothing is sent at all. Its own name, not CRON_KEY,
  // because setting CRON_KEY also locks /api/check-signals, which the page calls
  // without a key. Header only: a ?key= in a URL ends up in logs.
  const want = env.PUSH_KEY;
  if (!want) return bad('push sending is locked: no PUSH_KEY is configured on this site', 503);
  if (request.headers.get('x-push-key') !== want) return bad('unauthorized', 401);

  let payload;
  try { payload = await request.json(); }
  catch (e) { return bad('JSON body required: ' + e.message); }
  if (!payload.title) return bad('payload must include title');

  // Apply unified vibrate pattern by default
  const pushPayload = {
    title: payload.title,
    body: payload.body || '',
    tag: payload.tag || ('signal-' + Date.now()),
    icon: payload.icon || '/icon-192.png',
    badge: payload.badge || '/icon-192.png',
    vibrate: payload.vibrate || [30, 50, 30, 50, 30],
    url: payload.url || '/',
    requireInteraction: payload.requireInteraction !== false,
    silent: false,
    data: payload.data || { url: payload.url || '/' },
  };

  const { sent, failed, removed, errors } = await broadcast(env, pushPayload);
  return new Response(JSON.stringify({ ok: true, sent, failed, removed, errors: errors.slice(0, 10) }), {
    headers: { 'Content-Type': 'application/json' },
  });
}
