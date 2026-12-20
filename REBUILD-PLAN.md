# ForexSight rebuild — the Quorum way, on free hosting

Owner's brief (16 Dec 2026): rebuild ForexSight like Quorum, with its own engine. Very high
standard, miss nothing, signals in and out non-stop, always learning, easy to use, a strong
back end with backups, foundation first, Apple-style design, a first-class phone web app, and
**no paid hosting**.

The rules every stage follows:
- An item is ticked only with **proof on the live site** and a **control that must fail** when the fix is undone.
- No strategy has a proven edge on this site or on Quorum. Nothing may be shown as proven, and nothing promises results.
- Every lesson Quorum already taught is applied without being asked again (see the memory note `forexsight-rebuild-brief`).

Source: a read-only study of both codebases on 16 Dec (five readers, one planner, one adversarial
checker). The study estimated the full rebuild in **months**, not days. The foundation stages are a few days each.

---

## Hosting (free)

| Part | Where | Cost | Limit that matters |
|---|---|---|---|
| Engine: scan, watch trades, grade, learn | GitHub Actions jobs (the repo is public, so minutes are unlimited) | free | Short jobs only. GitHub's terms bar using Actions as a general server, so no 24/7 loop |
| Clock and watchdog | Cloudflare cron Worker that dispatches the GitHub job every 15 min, re-runs a failed or late one, and records a heartbeat | free (5 cron triggers, 10 ms CPU, enough to send a request) | Needs a GitHub token the **owner** creates |
| Site and data | Cloudflare Pages (university account) plus the GitHub mirror as fallback | free | Deploys need the university login |
| Live price, running R, "can I still enter" | Computed in the browser, second by second | free | — |

---

## Stage 0 — Unblock and secure (some steps are the owner's)

- [x] ~~Owner: sign in to the university account~~ — instead the owner chose to MOVE the site to their personal account. **Live at https://forexsight.pages.dev** (16 Dec, build 20261216-181022-5f996066c). Phones must re-add the app.
- [x] Published the 16 Dec honesty fixes. Proof on the live page: 9 of 9 cards UNPROVEN, 8 timing boxes reading NEAR ENTRY, no ENTER; the Ledger verdict is "Counted once per real move … includes zero"; History opens on Everything with a total of +33.2R once per move ("+193.7R if every repeat is counted") and 6 REPEAT tags on the first page.
- [x] **Security: push-fire was open — now locked** (live: an unsigned POST gets 503). Pushes from the GitHub job need the **owner** to set PUSH_KEY on Cloudflare and GitHub. Was: `/api/push-fire` only checks a key `if (env.CRON_KEY && …)`, and CRON_KEY is not set on preview (probed 16 Dec with a payload that cannot send; the answer was "payload must include title", not 401). Anyone can push a notification to every subscriber. Fix: fail closed when no key is configured.
- [ ] **Security: the VAPID private key is in public code** (functions/api/_push-lib.js:14). Move it to a secret and rotate it (**owner** sets the secret). Rotation means subscribers turn alerts on again.
- [x] deploy.sh: pins the account, refuses a wrong login, a dirty or unpushed tree, or a red suite; restores its stamps on any exit; proves the build is being served (it printed "LIVE: … serves build …").
- [ ] Old account: `forexsight-cron` (cron-worker/, original account) still fires the scan chain at both sites every 5 minutes, and forexsight-justice still runs the old engine. **Owner** decides whether to retire them, since they are on an account this Mac cannot reach.

## Stage 1 — A clock that keeps time

- [x] **Started 16 Dec:** `engine-clock/` (Worker `forexsight-clock`, personal account, free) asks the site to scan and check open trades every 15 minutes. First tick proven at 19:30:20 UTC: its own log read `check-signals:200 2250ms tp-monitor:200 137ms`, and /api/cron-heartbeat showed it from London. The heartbeat moved from the per-data-centre cache to KV, which is why the old clock always looked dead.
- [x] Heartbeat cannot be faked: it needs the CLOCK_KEY secret and fails closed. Live: a forged POST got 401; the 20:30:20 signed beat was accepted. Five beats were exactly 15 minutes apart, 19:30–20:30.
- [x] Restarting late jobs is built (engine-clock/dispatch.js, tested). It is OFF until the owner adds GH_TOKEN; the heartbeat currently reports "no GH_TOKEN — restarting late jobs is off".
- [ ] **Owner (waiting):** create a fine-grained GitHub token (this repo only, "Actions: read and write") and paste it into the Worker's secret. Click-by-click steps will be given.
- [x] The page shows "Engine ran N m ago · runs every 15 minutes" under Live signals (seen on a phone-sized screen), amber after two missed runs, red after eight, "no heartbeat" if unreadable.
- Proof: 24 hours of runs at 15-minute spacing (count them). Control: disable the Worker, and the page must show "late" within 30 minutes.

## Stage 2 — One engine, one writer

- [x] One engine writes the list (20 Dec, b66d05303). tools/generate-signals.mjs on GitHub is the only thing that looks for signals; both jobs share one concurrency lock. Removed: the second engine in check-signals, the page's own live scan, the phone worker's signal check, ensure-signals, merge-proven, ping-scanner. Check: the engine's output was identical before and after the cut on 1,746 comparisons.
- [x] One market list (shared/markets.mjs) and one grader (shared/walk.mjs), used by the generator, the chart publisher, the record keeper and the alerts. 1,005 signals in nine markets had never been graded since 28 Sep; 956 had finished, and a separate Python grader agreed on all 956 (same Yahoo prices, so it checks the rules, not the prices).
- [x] One alert sender, /api/alerts, called by the clock and locked with its key.
- [x] The page takes the newest list even when it is truthfully empty, and shows the age of the last market scan separately from the clock.
- [ ] GitHub starts scans hours late. Needs the owner: a token for the clock (GH_TOKEN), or a yes to a job that restarts itself.
- [x] Atomic saves with a `.bak` (tools/_atomic.mjs) for both feed writers. Other tools still write directly; convert them as they are touched.
- [x] tools/feed-gate.mjs runs before every save: it refuses a torn, invalid, OLDER, or empty-because-broken feed and keeps a true empty one. Proven on GitHub, run 49895818075: "feed-gate: KEEP — 10 signal(s), valid" (scanned 19, faults 0).
- [x] The save step in both jobs runs even when a research step crashed (`if: !cancelled()`); the job still shows as failed.

## Stage 3 — Data that does not break

- [ ] Quorum's price-source chain with circuit breakers and back-off (providers.js, util.js). Today ForexSight uses Yahoo only. GitHub runners are in the US: check each source's geo-blocking from a runner before relying on it (Binance blocks the UK and the US).
- [ ] The bar-history archive kept in the repo or a seed pack, not only in the Actions cache, which can be evicted.
- [ ] Freshness checks that repair (re-fetch) and report. Three stale sweeps mark the engine offline on the page.

## Stage 4 — Honest grading, Quorum's way

- [ ] Stop checked before targets within a bar; spread and swap charged; hand closes stamped. One record.
- [ ] Four places describe the stop rule differently. The card: stop to entry at TP2, stop to TP1 at TP3. The knowledge page: to entry at TP2. The engine text: to entry after TP1, to TP1 after TP2. The record: to entry after TP1, nothing more. Choose one, test it, use it everywhere.
- [ ] The part-hour in which a signal fires is not looked at by the grader, so a stop hit inside it is missed.
- [ ] Rows graded before 20 Dec have `resolvedAt` = when the job noticed. Later rows have the time the market ended them (`gradedAt` is when it was noticed).
- [ ] The grading must use the same ladder the card and calculator describe (FS: stop to entry after TP1, stop to TP1 after TP2. Quorum moves the stop to entry after TP1 for shorts only, so do not copy Quorum's rule blindly).
- [ ] The labels follow Quorum's rule: WIN only when all three targets are hit, PART WIN for 1 or 2, then loss, break-even, and closed by hand, ran out of time, replaced or closed early, each with its R.
- [ ] **Owner decision:** freeze the 2,213-row ledger as a dated archive and start the new record from the rebuild, or carry the old rows on.

## Stage 5 — It knows what it is doing

- [ ] Decision layer: TAKE — UNPROVEN or DON'T TAKE per timeframe, from ForexSight's own held-out record, with the losing-timeframe rule pre-registered (Quorum's expect.js and decide.js). Expect UNPROVEN or DON'T TAKE everywhere: ForexSight's own research found no edge.
- [ ] An odds line on every card, after costs and worded as luck, never a promise. Port it **with Quorum's three wording bugs fixed**.
- [ ] Empty state: "none of the N watched markets has a passing setup", never fault words.
- [ ] Runtime self-checks and a Trust panel: what it last scanned, which sources work, what has stopped.
- [ ] Remove hard-coded statistics that have gone stale (e.g. "21,143 signals" and "t = −0.75" in v2/base.js and v2/commands.js, while the data now says 3,731).

## Stage 6 — Always learning, safely

- [ ] Re-test about every 3 days (Quorum runs every ~70 h, not nightly). Apply only learned tables that pass, never code, with a change budget and a rollback (cloud-apply, decision-diff).
- [ ] Rebuild the six research files that have not run since October, or retire them with dates.

## Stage 7 — Ship gates

- [ ] A preflight before every deploy: suite green, account correct, pushed, build ID proven on a phone through the PWA update.
- [ ] Re-run every regression-audit case after each stage, and re-check that its canary is still reported unguarded.

## Stage 8 — Apple-style design and a first-class phone app

- [ ] A calm, spacious layout: one clear thing to read per screen, restrained colour, smooth motion that stops under reduced-motion.
- [ ] Apply the Quorum phone lessons: the iOS translucent short-viewport trap, safe areas, inputs of 16 px or more, pointer-based (not width-based) layout, browser floor 13.1, the manifest key, immutable caching.
- [ ] Fix the known front-end bugs:
  - the Research × button does nothing;
  - the chart reverts to 1h after 30 s;
  - no timeframe button shows as selected;
  - 4H/1D candles are grouped by bar count;
  - the alerts regex turns alerts on for any text;
  - `reset` shares default objects by reference;
  - the service-worker cache grows without limit, and the offline precache never matches;
  - the calculator rule order and the JPY pip hint;
  - SOL and XRP are missing from the order codes.

## Stage 9 — Prove it by replay and forced failures, not by waiting

The owner, 16 Dec: "just test it based on backtest; it shouldn't take two whole months of my time."
- [ ] **Replay:** run years of past bars through the finished engine (grading, decisions, odds, learning), using held-out data the rules never saw. This takes minutes to hours, not weeks.
- [ ] **Forced-failure drills**, each of which must recover with no help and show on the page: kill a run mid-save; corrupt a data file; cut the main price source; stop the timer; publish an empty feed.
- [ ] **A 48-hour live check** (it replaces the 7-day soak). This is the one thing a replay cannot prove: that it keeps running on real days.
- [ ] Show the checklist with proof for every tick, and a reason for anything not done.

Revised estimate: about 2 to 4 weeks in total, most of it build work that needs nothing from the owner.

---

## Decisions only the owner can make

1. Retire the old account's cron worker and forexsight-justice? (Stage 0)
2. Rotate the push key, which means subscribers re-enable alerts? (Stage 0)
3. Freeze the old ledger as an archive, or carry it on? (Stage 4)
4. Which markets: today's 19, or more?
5. Keep "TAKE — UNPROVEN" wording, as chosen for Quorum on 2 Dec?

The study's own recommendation was to run ForexSight on Quorum's engine rather than rebuild,
because the rebuild is months of work and leaves two engines that can disagree. The owner chose
the rebuild, with free hosting. This plan follows that choice.
