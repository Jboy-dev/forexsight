// Restarting late GitHub engine jobs.
//
// GitHub's own schedule is unreliable: in the week to 16 Dec the market-watch
// job ran 13 times out of 336 scheduled. Each clock tick looks at the newest
// run of each engine job; if none has started within MAX_AGE_MIN and none is
// queued or running, it starts one. It needs a GitHub token with
// "Actions: read and write" on this repository only, stored as the Worker
// secret GH_TOKEN. Without the token it does nothing at all.

export const REPO = 'Jboy-dev/forexsight';
export const JOBS = [
  { file: 'watch-offset.yml', maxAgeMin: 35 },   // asks for :07 and :37
  { file: 'mirror-signals.yml', maxAgeMin: 35 },
];

// Pure: should a new run be started, given the newest run (or null)?
export function needsDispatch(latest, now, maxAgeMin) {
  if (!latest) return { go: true, why: 'no run found' };
  if (latest.status === 'queued' || latest.status === 'in_progress' || latest.status === 'waiting' || latest.status === 'pending')
    return { go: false, why: `a run is already ${latest.status}` };
  const t = Date.parse(latest.created_at);
  if (!Number.isFinite(t)) return { go: true, why: 'newest run has no start time' };
  const age = (now - t) / 60000;
  return age > maxAgeMin
    ? { go: true, why: `newest run started ${Math.round(age)} min ago (limit ${maxAgeMin})` }
    : { go: false, why: `ran ${Math.round(age)} min ago` };
}

export async function restartLateJobs(token, now = Date.now(), fetchFn = fetch) {
  if (!token) return [{ skipped: 'no GH_TOKEN — restarting late jobs is off' }];
  const h = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'forexsight-clock', 'x-github-api-version': '2022-11-28' };
  const out = [];
  for (const job of JOBS) {
    try {
      const r = await fetchFn(`https://api.github.com/repos/${REPO}/actions/workflows/${job.file}/runs?per_page=1&branch=main`, { headers: h });
      if (!r.ok) { out.push({ job: job.file, error: `list ${r.status}` }); continue; }
      const latest = ((await r.json()).workflow_runs || [])[0] || null;
      const d = needsDispatch(latest, now, job.maxAgeMin);
      if (!d.go) { out.push({ job: job.file, started: false, why: d.why }); continue; }
      const p = await fetchFn(`https://api.github.com/repos/${REPO}/actions/workflows/${job.file}/dispatches`, {
        method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body: JSON.stringify({ ref: 'main' }),
      });
      out.push({ job: job.file, started: p.status === 204, status: p.status, why: d.why });
    } catch (e) {
      out.push({ job: job.file, error: String(e && e.message || e).slice(0, 80) });
    }
  }
  return out;
}
