// forexsight-clock — the free always-on clock for https://forexsight.pages.dev
// Every 15 minutes it has the site check open trades and send alerts, restarts
// late GitHub scans, and records a heartbeat. It does not look for signals:
// tools/generate-signals.mjs on GitHub is the only thing that does. This Worker
// only waits on the network, so it fits the free plan's 10 ms CPU limit.

import { restartLateJobs } from './dispatch.js';

const CALLS = ['/api/alerts'];

async function call(base, path, key) {
  const t0 = Date.now();
  try {
    const res = await fetch(base + path, { headers: { 'user-agent': 'forexsight-clock', 'x-clock-key': key || '' } });
    await res.text().catch(() => '');
    return { path, status: res.status, ok: res.ok, ms: Date.now() - t0 };
  } catch (e) {
    return { path, status: 0, ok: false, ms: Date.now() - t0, error: String(e && e.message || e).slice(0, 100) };
  }
}

export default {
  async scheduled(event, env, ctx) {
    const base = env.TARGET_BASE;
    const ts = Date.now();
    const [results, jobs] = await Promise.all([
      Promise.all(CALLS.map((p) => call(base, p, env.CLOCK_KEY))),
      restartLateJobs(env.GH_TOKEN, ts).catch((e) => [{ error: String(e && e.message || e).slice(0, 80) }]),
    ]);
    console.log(`[clock] ${results.map((r) => `${r.path.slice(5)}:${r.status} ${r.ms}ms`).join(' ')} | jobs ${JSON.stringify(jobs)}`);
    ctx.waitUntil(fetch(`${base}/api/cron-heartbeat`, {
      method: 'POST',
      // Signed: the site refuses beats without the shared CLOCK_KEY secret.
      headers: { 'content-type': 'application/json', 'user-agent': 'forexsight-clock', 'x-clock-key': env.CLOCK_KEY || '' },
      body: JSON.stringify({ ts, source: 'forexsight-clock', results, jobs }),
    }).catch(() => {}));
  },
};
