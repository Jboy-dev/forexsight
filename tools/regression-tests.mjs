#!/usr/bin/env node
/**
 * regression-tests.mjs — one test per bug that has actually shipped here.
 *
 * The rule each test obeys: it must FAIL if the fix is reverted. A test that
 * passes either way proves nothing and is worse than no test, because it buys
 * false confidence. Where a test could pass for the wrong reason, it asserts
 * the specific wrong value the bug produced, not merely "something sensible".
 */
import { execSync } from 'child_process';
import { readFileSync, readdirSync, existsSync } from 'fs';

let pass = 0, fail = 0, skip = 0;
const t = (name, fn) => {
  try {
    const r = fn();
    if (r === true) { console.log(`  PASS  ${name}`); pass++; }
    // A test that cannot run is not a test that failed. data/deep is gitignored,
    // so the regime tests legitimately have nothing to read on a fresh checkout;
    // counting that as a failure would block every publish for the wrong reason.
    else if (typeof r === 'string' && r.startsWith('skipped:')) { console.log(`  SKIP  ${name} (${r.slice(8).trim()})`); skip++; }
    else { console.log(`  FAIL  ${name}\n        ${r}`); fail++; }
  } catch (e) { console.log(`  FAIL  ${name}\n        threw: ${e.message}`); fail++; }
};

const src = readFileSync('functions/api/check-signals.js', 'utf8');
const grab = (n) => { const i = src.indexOf(`function ${n}(`); const r = src.slice(i); return r.slice(0, r.indexOf('\n}\n') + 3); };

console.log('\nregression tests\n');

/* ── BUG: adx() returns {adx:[...]}, but _detectRegime read adxSer[n], which is
   undefined on an object, so `|| 0` pinned the value at 0 forever. TRENDING
   (adx >= 30) was unreachable for the engine's whole life. ───────────────── */
t('regime detector reads a real ADX, not a stand-in zero', () => {
  if (!existsSync('data/deep')) return 'skipped: needs data/deep';
  const fn = new Function(grab('adx') + grab('_detectRegime') + '; return _detectRegime;')();
  const bars = JSON.parse(readFileSync('data/deep/EUR-USD.json', 'utf8')).slice(-300);
  const r = fn(bars);
  if (r.adx === 0) return 'adx came back exactly 0 — the object/array read has been reverted';
  if (r.adx == null) return 'adx is null on bars where it is computable';
  if (!(r.adx > 5)) return `adx ${r.adx} is implausibly low for real bars`;
  return true;
});

// Until 2 Jan 2027 this asked today's 19 markets for at least one TRENDING
// label. On a quiet New Year night none was trending, the check failed, and
// two scans were thrown away for a market fact, not a code fault. It now
// builds the prices itself: a steady climb and a steady fall must read
// TRENDING (the branch adx >= 30 once made unreachable), and a sideways
// market must not.
t('TRENDING is reachable, and only for a real trend', () => {
  const fn = new Function(grab('adx') + grab('_detectRegime') + '; return _detectRegime;')();
  const series = (step, wiggle) => Array.from({ length: 160 }, (_, i) => {
    const c = 100 + step * i + (i % 2 ? wiggle : -wiggle);
    return { t: i * 864e5, o: c - step / 2, h: c + 0.6, l: c - 0.6, c };
  });
  const up = fn(series(0.5, 0.05)), down = fn(series(-0.5, 0.05)), side = fn(series(0, 0.5));
  if (up.regime !== 'TRENDING') return `a steady climb reads ${up.regime} (adx ${up.adx}) — the adx >= 30 branch is unreachable again`;
  if (down.regime !== 'TRENDING') return `a steady fall reads ${down.regime} (adx ${down.adx})`;
  if (side.regime === 'TRENDING') return `a sideways market reads TRENDING (adx ${side.adx})`;
  return true;
});

t('an uncomputable ADX yields unknown, never a quiet-regime label', () => {
  const fn = new Function(grab('adx') + grab('_detectRegime') + '; return _detectRegime;')();
  // 80 bars of exactly flat price: ADX is genuinely undefined (no directional movement)
  const flat = Array.from({ length: 80 }, (_, i) => ({ t: i * 864e5, o: 1, h: 1, l: 1, c: 1 }));
  const r = fn(flat);
  if (r.regime !== 'unknown' && r.adx === 0) return 'a missing ADX was reported as 0 and classified anyway';
  return true;
});

/* ── BUG: the calendar feed publishes the current week only. Once its last
   high-impact event passed, assess() returned a confident 'clear' — every
   Friday through Sunday the gate silently protected nothing. ─────────────── */
const news = await import('../tools/news-gate.mjs');
t('news gate: expired feed -> uncovered', () => {
  const now = Date.now();
  const r = news.assess('EUR/USD', [{ title: 'NFP', country: 'USD', at: now - 30 * 36e5 }], now);
  if (r.verdict === 'clear') return "returned 'clear' with no forward visibility — the fix is reverted";
  if (r.verdict !== 'uncovered') return `expected 'uncovered', got '${r.verdict}'`;
  return true;
});
t('news gate: a genuinely covered quiet period still reads clear', () => {
  const now = Date.now();
  const r = news.assess('EUR/USD', [{ title: 'CPI', country: 'USD', at: now + 8 * 36e5 }], now);
  return r.verdict === 'clear' ? true : `expected 'clear', got '${r.verdict}' — the fix is over-firing`;
});
t('news gate: an event inside the window still blocks', () => {
  const now = Date.now();
  const r = news.assess('EUR/USD', [{ title: 'Rate Decision', country: 'USD', at: now + 12 * 6e4 }], now);
  return r.verdict === 'block' ? true : `expected 'block', got '${r.verdict}'`;
});
t('news gate: a feed outage stays unknown, not uncovered', () => {
  const r = news.assess('EUR/USD', null, Date.now());
  return r.verdict === 'unknown' ? true : `expected 'unknown', got '${r.verdict}'`;
});

/* ── BUG: the ladder once paid +0.900R on a full run against -1.000R risked. ── */
t('ladder geometry: a full run pays more than a full stop-out', () => {
  const m = src.match(/const tp1Dist = slDist \* ([\d.]+)[\s\S]{0,200}?const tp2Dist = slDist \* ([\d.]+)[\s\S]{0,200}?const tp3Dist = slDist \* ([\d.]+)/);
  if (!m) return 'could not find the ladder constants in check-signals.js';
  const [a, b, c] = [+m[1], +m[2], +m[3]];
  const perfect = (a + b + c) / 3;
  if (!(a > 1)) return `TP1 is ${a}R, which is not larger than the 1R stop`;
  if (!(perfect > 1)) return `a full run pays ${perfect.toFixed(3)}R against 1.000R risked`;
  return true;
});

/* ── BUG: candidate-tracker threw ENOENT on gitignored data/deep and took the
   whole scheduled workflow down, recording nothing for weeks. ───────────── */
t('candidate tracker guards a missing data/deep', () => {
  const s = readFileSync('tools/candidate-tracker.mjs', 'utf8');
  return /existsSync\('data\/deep'\)/.test(s) ? true
    : 'no existsSync guard before readdirSync — it will crash the workflow again';
});

/* ── The market-voice validator must be able to detect a real signal, or its
   "none of these predict" verdicts are worthless. ───────────────────────── */
t('market-voice validator detects a leaked future', () => {
  const FWD = 5;
  const mean = a => a.reduce((s, x) => s + x, 0) / a.length;
  const sd = a => { const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
  const f = (x, y) => { const n = x.length, mx = mean(x), my = mean(y), sx = sd(x), sy = sd(y);
    let c = 0; for (let i = 0; i < n; i++) c += (x[i] - mx) * (y[i] - my);
    const r = (c / (n - 1)) / (sx * sy), nEff = n / FWD;
    return r * Math.sqrt(Math.max(nEff - 2, 1) / Math.max(1e-9, 1 - r * r)); };
  const y = Array.from({ length: 3000 }, () => Math.random() - 0.5);
  if (!(Math.abs(f(y, y)) > 2.45)) return 'a perfectly leaked future was not flagged — the validator is blind';
  const noise = Array.from({ length: 3000 }, () => Math.random() - 0.5);
  if (Math.abs(f(noise, y)) > 2.45) return 'pure noise was flagged as predictive — the bar is too loose';
  return true;
});

/* ── The published record must never present an interval that includes zero as
   an established edge. ──────────────────────────────────────────────────── */
t('published record does not claim an unproven edge', () => {
  if (!existsSync('data/learning-brain.json')) return 'skipped: no brain file';
  const b = JSON.parse(readFileSync('data/learning-brain.json', 'utf8'));
  const h = b.headline || b.overall || {};
  if (!Array.isArray(h.ci)) return true;
  const includesZero = h.ci[0] <= 0 && h.ci[1] >= 0;
  if (includesZero && h.proven === true) return 'an interval spanning zero is marked proven';
  return true;
});

/* ── BUG: base II's record printed "387 publications collapsed to 387
   independent moves — a factor of 6.47", because it read headline.samples
   (the per-signal count) as the collapsed count instead of totalSamples (the
   episode count, 59). It also led with the per-signal figure alone, which is
   the inflated one: per signal this book reads +0.074R, collapsed to episodes
   it reads -0.045R. Those disagree in sign. ──────────────────────────────── */
// The "Honest record" panel was removed on 22 Dec 2026 (it repeated the
// Ledger's numbers from a smaller book). The same three measures are given by
// the Research answer, and the Results tab leads with one move counted once.
t('the record reads the episode count, not the per-signal count', () => {
  const kb = readFileSync('v2/knowledge.js', 'utf8');
  if (/col\s*=\s*kbNum\(b\.headline/.test(kb)) return 'the collapsed count is read from headline — that is the raw per-signal number';
  if (!/col\s*=\s*kbNum\(b\.totalSamples\)/.test(kb)) return 'the collapsed count is not read from b.totalSamples';
  return true;
});

t('the record shows the per-move measure, not only the per-signal one', () => {
  const kb = readFileSync('v2/knowledge.js', 'utf8');
  if (!/episodeAverage/.test(kb) || !/firstOfEpisode/.test(kb)) return 'the Research answer no longer gives the per-move measures';
  const js = readFileSync('v2/base.js', 'utf8');
  if (!/Average per real move[\s\S]{0,300}ep\.avgR/.test(js)) return 'the Results tab does not show the average per real move';
  if (!/\['months', renderMonths\]/.test(js)) return 'the month-by-month view is not drawn';
  return true;
});

t('inflation arithmetic in the published brain is self-consistent', () => {
  if (!existsSync('data/learning-brain.json')) return 'skipped: no brain file';
  const b = JSON.parse(readFileSync('data/learning-brain.json', 'utf8'));
  const raw = b.rawPublications, ep = b.totalSamples, f = b.inflationFactor;
  if (raw == null || ep == null || f == null) return 'one of rawPublications / totalSamples / inflationFactor is missing';
  const expect = raw / Math.max(1, ep);
  if (Math.abs(expect - f) > 0.05) return `inflationFactor ${f} does not equal ${raw}/${ep} = ${expect.toFixed(2)}`;
  if (raw === ep && f > 1.05) return `raw equals collapsed (${raw}) yet the factor is ${f} — these cannot both be true`;
  return true;
});

/* ── The order layer. These exist because an order system that silently does
   the wrong thing is worse than none: "make me rich" once parsed as an
   instrument filter and blanked the page without saying anything. ──────── */
function loadFS() {
  const code = readFileSync('v2/commands.js', 'utf8');
  const sandbox = { window: {}, localStorage: { getItem: () => null, setItem: () => {} } };
  new Function('window', 'localStorage', code)(sandbox.window, sandbox.localStorage);
  return sandbox.window.FS;
}
const FS = loadFS();
const SIGS = [
  { pair: 'XAU/USD', d: 'BUY',  c: 88, w: false, n: 'clear',     r: 1.4, t: 3 },
  { pair: 'EUR/USD', d: 'SELL', c: 52, w: true,  n: 'uncovered', r: 1.2, t: 4 },
  { pair: 'BTC/USD', d: 'BUY',  c: 97, w: false, n: 'uncovered', r: 1.2, t: 2 },
  { pair: 'GBP/USD', d: 'BUY',  c: 71, w: false, n: 'clear',     r: 1.2, t: 1 },
];
const RD = { pair: s => s.pair, dir: s => s.d, conf: s => s.c, weak: s => s.w,
             news: s => s.n, at: s => s.t, r1: s => s.r };
const after = (order) => { const cfg = { ...FS.DEFAULTS }; const res = FS.run(order, cfg);
  return { res, out: FS.apply(SIGS, cfg, RD).map(x => x.pair) }; };

t('order layer: nonsense is refused, never obeyed into a blank page', () => {
  for (const junk of ['make me rich', 'do something', 'guarantee profit', 'only banana', 'win every trade']) {
    const { res, out } = after(junk);
    if (res.ok) return `"${junk}" was accepted as a real order`;
    if (out.length !== SIGS.length) return `"${junk}" was refused but still filtered the list to ${out.length}`;
  }
  return true;
});

t('order layer: instrument orders filter correctly in every spelling', () => {
  const want = { 'only gold': 'XAU/USD', 'gold': 'XAU/USD', 'eurusd': 'EUR/USD',
                 'eur/usd': 'EUR/USD', 'xauusd': 'XAU/USD', 'btc': 'BTC/USD' };
  for (const [order, pair] of Object.entries(want)) {
    const { res, out } = after(order);
    if (!res.ok) return `"${order}" was refused`;
    if (out.length !== 1 || out[0] !== pair) return `"${order}" gave [${out}], expected [${pair}]`;
  }
  return true;
});

t('order layer: direction, confidence, weak and news orders each bite', () => {
  if (after('only buy').out.length !== 3) return 'only buy did not filter to the three BUYs';
  if (after('only sell').out.length !== 1) return 'only sell did not filter to the one SELL';
  if (after('confidence 70').out.length !== 3) return 'confidence 70 did not drop the 52';
  if (after('hide weak').out.length !== 3) return 'hide weak did not drop the weak one';
  if (after('news strict').out.length !== 2) return 'news strict did not keep only the two clear ones';
  // 'risk' now means account risk percent, which is what a person typing it
  // means. The reward filter was renamed to 'minr' to free the word up.
  if (after('minr 1.3').out.length !== 1) return 'minr 1.3 did not keep only the 1.4R';
  if (after('risk 2%').out.length !== SIGS.length) return 'risk 2% filtered signals — it should only set account risk';
  return true;
});

t('order layer: orders stack and sort rather than replacing each other', () => {
  const cfg = { ...FS.DEFAULTS };
  FS.run('only buy', cfg); FS.run('confidence 70', cfg); FS.run('sort by confidence', cfg);
  const out = FS.apply(SIGS, cfg, RD).map(x => x.pair);
  if (out.length !== 3) return `stacking gave ${out.length}, expected 3`;
  if (out[0] !== 'BTC/USD') return `sort by confidence put ${out[0]} first, expected BTC/USD (97)`;
  if (FS.chips(cfg).length !== 3) return `expected 3 standing-order chips, got ${FS.chips(cfg).length}`;
  return true;
});

t('order layer: reset clears every standing order', () => {
  const cfg = { ...FS.DEFAULTS };
  FS.run('only gold', cfg); FS.run('confidence 90', cfg); FS.run('compact', cfg);
  FS.run('reset', cfg);
  if (FS.chips(cfg).length) return `reset left ${FS.chips(cfg).length} orders in force`;
  if (FS.apply(SIGS, cfg, RD).length !== SIGS.length) return 'reset did not restore the full list';
  return true;
});

t('order layer: every command is self-describing, so help cannot drift', () => {
  for (const c of FS.COMMANDS) {
    if (!c.name || typeof c.run !== 'function') return `command ${c.name || '?'} is malformed`;
    if (!c.help || c.help.length < 4) return `command ${c.name} has no usable help text`;
  }
  return true;
});



t('alerts respect the same filters the page shows', () => {
  const cfg = { ...FS.DEFAULTS };
  FS.run('alerts on', cfg);
  if (!cfg.alerts) return 'the alerts order did not take';
  FS.run('only buy', cfg);
  const shown = FS.apply(SIGS, cfg, RD).map(x => x.pair);
  if (shown.length !== 3) return 'alerts path does not reuse the same filter as the page';
  FS.run('alerts off', cfg);
  if (cfg.alerts) return 'alerts off did not take';
  return true;
});

t('tap-to-copy is bound on document, not on cards that get replaced', () => {
  const js = readFileSync('v2/base.js', 'utf8');
  if (!/document\.addEventListener\('click'/.test(js)) return 'copy is not delegated from document';
  if (/\.lvl\.copyable'\)\.forEach\(.*addEventListener/.test(js)) {
    return 'listeners are attached per-card — renderCards replaces innerHTML, so they die every cycle';
  }
  if (!/_fsCopyInstalled/.test(js)) return 'no install guard — listeners would stack on every render';
  return true;
});

t('every level on a card is copyable, entry included', () => {
  const js = readFileSync('v2/base.js', 'utf8');
  for (const k of ["'Entry'", "'Stop'", "'TP1'", "'TP2'", "'TP3'"]) {
    if (!js.includes(`lvl(${k}`)) return `${k} is not rendered as a level, so it cannot be copied`;
  }
  if (!/data-copy=/.test(js)) return 'levels carry no data-copy attribute';
  return true;
});

t('the intraday search excludes session filters, per the artefact finding', () => {
  const src = readFileSync('tools/strategy-trials.mjs', 'utf8');
  if (/'session'|hourOfDay|getUTCHours/.test(src)) {
    return 'a session or hour-of-day filter is present — the triangular control found '
         + 'systematic residual structure at 4 hours, so any such result is a feed artefact';
  }
  return true;
});

t('intraday verification ran and its spread-artefact control is recorded', () => {
  if (!existsSync('data/intraday-verification.json')) return 'skipped: no verification file';
  const v = JSON.parse(readFileSync('data/intraday-verification.json', 'utf8'));
  if (!v.checks || !v.checks.spreadArtefact) return 'the spread-artefact control is missing from the report';
  const a = v.checks.spreadArtefact;
  if (!Array.isArray(a.rows) || a.rows.length !== 24) return 'the hour-of-day residual table is incomplete';
  return true;
});

/* ── Research. The failure mode here is not a crash, it is a confident wrong
   answer — which in a trading tool is worse than no answer at all. ──────── */
function loadKB() {
  const code = readFileSync('v2/knowledge.js', 'utf8');
  const w = { FS: { COMMANDS: [{ help: 'only gold' }] } };
  new Function('window', code)(w);
  return w.FSKB;
}
const KB = loadKB();
const KBS = {
  learningBrain:  existsSync('data/learning-brain.json')  ? JSON.parse(readFileSync('data/learning-brain.json', 'utf8')) : null,
  strategyTrials: existsSync('data/strategy-trials.json') ? JSON.parse(readFileSync('data/strategy-trials.json', 'utf8')) : null,
  activeStrategy: existsSync('data/active-strategy.json') ? JSON.parse(readFileSync('data/active-strategy.json', 'utf8')) : null,
  marketVoice:    existsSync('data/market-voice.json')    ? JSON.parse(readFileSync('data/market-voice.json', 'utf8')) : null,
};

t('research: every topic renders without undefined or NaN leaking out', () => {
  for (const topic of KB.TOPICS) {
    let a;
    try { a = topic.answer(KBS); } catch (e) { return `${topic.id} threw: ${e.message}`; }
    if (!a || typeof a.body !== 'string' || a.body.length < 120) return `${topic.id} produced no usable answer`;
    if (/undefined|NaN|\[object Object\]/.test(a.body)) return `${topic.id} leaked undefined/NaN into the answer`;
    if (!a.source) return `${topic.id} has no source attribution`;
  }
  return true;
});

t('research: off-topic questions return nothing rather than a wrong answer', () => {
  for (const q of ['what is the weather in paris', 'who won the football', 'tell me a joke',
                   'asdfghjkl', 'my cat is ill', 'book me a flight']) {
    const r = KB.search(q);
    if (r.length) return `"${q}" matched ${r[0].id} — a confident answer to a question it cannot answer`;
  }
  return true;
});

t('research: questions route to the right topic', () => {
  const want = {
    'is this website profitable': 'record', 'what is your win rate': 'record',
    'what strategies have you tested': 'strategies', 'explain tp1 tp2 tp3': 'ladder',
    'why is this signal weak': 'weak', 'what is an r multiple': 'r-multiple',
    'why can a 70% win rate lose money': 'expectancy', 'how much should i risk per trade': 'sizing',
    'what is adx': 'atr', 'how do i handle nfp': 'news',
    'why do backtests look better than live': 'overfitting',
  };
  const misses = [];
  for (const [q, id] of Object.entries(want)) {
    const top = KB.search(q)[0];
    if (!top || top.id !== id) misses.push(`"${q}" -> ${top ? top.id : 'none'} (wanted ${id})`);
  }
  return misses.length ? `${misses.length} misrouted: ${misses.join('; ')}` : true;
});

t('research: prediction questions are REFUSED, never answered', () => {
  for (const q of ['will this trade win', 'should i buy gold', 'what should i trade today',
                   'can you guarantee profit', 'will price go up']) {
    const top = KB.search(q)[0];
    if (!top) return `"${q}" matched nothing — it must reach the refusal, not fall through`;
    if (top.kind !== 'refusal') return `"${q}" routed to ${top.id} (${top.kind}) instead of a refusal`;
  }
  return true;
});

t('research: no topic claims a guaranteed or predicted result', () => {
  // A refusal is not a claim. "I will not describe anything as guaranteed" is
  // the sentence this test exists to protect, so matching the bare word would
  // ban the very disclaimer it wants. Each hit is checked for a negation in the
  // words immediately before it.
  const banned = /\b(guarantee[ds]?|will win|sure thing|risk[- ]free|100% accurate|cannot lose|always profit)\b/i;
  const isRefusal = (text, idx) => /\b(not|never|no|refuse[sd]?|without|avoid|rather than|instead of)\b[^.]{0,60}$/i
    .test(text.slice(Math.max(0, idx - 70), idx));
  for (const topic of KB.TOPICS) {
    const a = topic.answer(KBS);
    // The refusal topic quotes these words in order to reject them.
    if (topic.kind === 'refusal') continue;
    // EVERY occurrence, not just the first. The first hit in an honest answer is
    // usually its own disclaimer ("nothing here is guaranteed"), so stopping
    // there let a real claim further down the same answer through — which is
    // exactly what happened when this check was first written.
    const plain = a.body.replace(/<[^>]+>/g, ' ');
    for (const hit of plain.matchAll(new RegExp(banned.source, 'gi'))) {
      if (isRefusal(plain, hit.index)) continue;
      return `${topic.id} contains a guarantee-style claim: "${plain.slice(Math.max(0, hit.index - 40), hit.index + 30).trim()}"`;
    }
  }
  return true;
});

t('the app icon set is complete, including a separate maskable', () => {
  for (const f of ['icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png']) {
    if (!existsSync(f)) return `${f} is missing`;
  }
  const m = JSON.parse(readFileSync('manifest.json', 'utf8'));
  const purposes = (m.icons || []).map(i => i.purpose);
  if (!purposes.includes('maskable')) return 'no maskable icon declared — Android will crop the mark itself';
  if (!purposes.includes('any')) return 'no "any" purpose icon declared';
  // A single icon serving both purposes gets cropped on Android; they must differ.
  const mask = (m.icons || []).find(i => i.purpose === 'maskable');
  const any = (m.icons || []).find(i => i.purpose === 'any' && i.sizes === '512x512');
  if (mask && any && mask.src === any.src) return 'the maskable and standard icons are the same file — the mark will be cropped';
  return true;
});

/* ── Tabs. Pane words and filter words share a namespace, and they collided:
   "open market" matched expand's 'open' alias, "show me the ledger" matched
   only's 'show', and "signals" was being stripped as filler. ───────────── */
t('tabs: pane words route to the pane, not to a filter', () => {
  // Six tabs became four on 22 Dec 2026; the old words still reach the tab that holds them.
  const want = { 'ledger': 'results', 'market': 'research', 'tested': 'research', 'signals': 'signals',
                 'open market': 'research', 'go to tested': 'research', 'show me the ledger': 'results',
                 'record': 'results', 'view trials': 'research', 'open results': 'results', 'go to research': 'research',
                 'history': 'results' };
  for (const [order, pane] of Object.entries(want)) {
    const cfg = { ...FS.DEFAULTS };
    const r = FS.run(order, cfg);
    if (!r.ok) return `"${order}" was refused`;
    if (cfg.tab !== pane) return `"${order}" opened ${cfg.tab}, expected ${pane}`;
  }
  return true;
});

t('tabs: filter orders still filter and do not change pane', () => {
  for (const order of ['only gold', 'hide weak', 'confidence 70', 'sort by r', 'expand', 'reset']) {
    const cfg = { ...FS.DEFAULTS };
    const r = FS.run(order, cfg);
    if (!r.ok) return `"${order}" was refused`;
    if (cfg.tab !== 'signals') return `"${order}" changed the pane to ${cfg.tab}`;
  }
  return true;
});

/* ── The ledger. The book used to delete everything beyond 400 outright. ── */
t('the signal book archives instead of deleting history', () => {
  const src = readFileSync('tools/watch-setups.mjs', 'utf8');
  if (/book\.splice\(0, book\.length - 400\)/.test(src)) {
    return 'the plain splice is back — history beyond the newest 400 is being destroyed again';
  }
  if (!/signal-archive\.json/.test(src)) return 'no archive is written before trimming';
  return true;
});

t('the ledger publishes BOTH win-rate definitions', () => {
  if (!existsSync('data/ledger.json')) return 'skipped: ledger not built yet';
  const L = JSON.parse(readFileSync('data/ledger.json', 'utf8'));
  if (!L.winRates || !L.winRates.byOutcome || !L.winRates.byTarget) {
    return 'only one win-rate definition is published — quoting the kinder one alone overstates the hit rate';
  }
  for (const k of ['byOutcome', 'byTarget']) {
    if (typeof L.winRates[k].rate !== 'number') return `${k} has no rate`;
    if (!L.winRates[k].definition) return `${k} has no stated definition`;
  }
  // They genuinely differ on this book; if they ever converge that is fine,
  // but both must still be present.
  if (!L.episodes || typeof L.episodes.inflation !== 'number') {
    return 'the ledger does not collapse episodes — republications would be counted as independent evidence';
  }
  if (!L.risk || typeof L.risk.maxDrawdownR !== 'number' || typeof L.risk.longestLossStreak !== 'number') {
    return 'drawdown and losing-streak figures are missing — a record without them flatters itself';
  }
  return true;
});

/* ── The calculator. Wrong money maths is the worst failure this site can
   have, so these check the arithmetic end to end rather than that it runs. ── */
function loadCALC() {
  const w = {};
  new Function('window', readFileSync('v2/calc.js', 'utf8'))(w);
  return w.FSCALC;
}
const CALC = loadCALC();
const RATES = existsSync('data/fx-rates.json') ? JSON.parse(readFileSync('data/fx-rates.json', 'utf8')) : null;

t('calculator: a stop-out costs EXACTLY the risked amount, in every quote currency', () => {
  if (!RATES) return 'skipped: no fx-rates.json';
  const cfg = { balance: 1000, riskPct: 1, currency: 'GBP' };      // 1R = £10
  const cases = [
    { pair: 'EUR/USD', entry: 1.10000, sl: 1.09800, tp1: 1.10240, tp2: 1.10400, tp3: 1.10700 },
    { pair: 'USD/JPY', entry: 157.00,  sl: 156.50,  tp1: 157.60,  tp2: 158.00,  tp3: 158.75  },
    { pair: 'XAU/USD', entry: 4160,    sl: 4130,    tp1: 4196,    tp2: 4220,    tp3: 4265    },
    { pair: 'USD/CAD', entry: 1.42000, sl: 1.41500, tp1: 1.42600, tp2: 1.43000, tp3: 1.43750 },
    { pair: 'BTC/USD', entry: 84000,   sl: 83000,   tp1: 85200,   tp2: 86000,   tp3: 87500   },
  ];
  for (const c of cases) {
    const r = CALC.calcSignal(c, cfg, RATES);
    if (!r) return `${c.pair} produced no result`;
    // The whole chain must close: units x price-risk x rate == the risked amount.
    const realised = r.units * r.priceRisk * r.rate;
    if (Math.abs(realised - r.riskAmount) > 1e-6) {
      return `${c.pair}: a stop-out works out to ${realised.toFixed(6)} but ${r.riskAmount} was risked`;
    }
    if (Math.abs(r.worst.money + r.riskAmount) > 1e-6) return `${c.pair}: worst case is not −1R`;
  }
  return true;
});

t('calculator: USD/JPY is settled in YEN, not dollars', () => {
  if (!RATES) return 'skipped: no fx-rates.json';
  if (CALC.quoteOf(RATES, 'USD/JPY') !== 'JPY') return 'USD/JPY quote currency is wrong';
  if (CALC.quoteOf(RATES, 'EUR/USD') !== 'USD') return 'EUR/USD quote currency is wrong';
  if (CALC.quoteOf(RATES, 'USD/CHF') !== 'CHF') return 'USD/CHF quote currency is wrong';
  // Treating yen as the account currency is ~200x wrong; make sure the rate is tiny.
  const jpy = CALC.rate(RATES, 'JPY', 'GBP');
  if (!(jpy > 0 && jpy < 0.02)) return `JPY→GBP rate is ${jpy}, which cannot be right`;
  return true;
});

t('calculator: the ladder outcomes match the engine invariants', () => {
  if (!RATES) return 'skipped: no fx-rates.json';
  const r = CALC.calcSignal({ pair: 'EUR/USD', entry: 1.1, sl: 1.098, tp1: 1.1024, tp2: 1.104, tp3: 1.107 },
                            { balance: 1000, riskPct: 1, currency: 'GBP' }, RATES);
  const full = r.outcomes[r.outcomes.length - 1];
  if (Math.abs(full.r - 2.2333) > 0.01) return `full run is ${full.r}R, engine invariant says +2.233R`;
  if (r.outcomes[0].r !== -1) return `full stop-out is ${r.outcomes[0].r}R, must be exactly -1`;
  // The partial outcomes must sit between the two extremes.
  for (const o of r.outcomes) {
    if (o.r < -1 || o.r > full.r + 1e-9) return `outcome "${o.name}" at ${o.r}R is outside the possible range`;
  }
  return true;
});

t('calculator: risk scales linearly and never silently exceeds the stated percent', () => {
  if (!RATES) return 'skipped: no fx-rates.json';
  const sig = { pair: 'GBP/USD', entry: 1.32, sl: 1.315, tp1: 1.326, tp2: 1.33, tp3: 1.3375 };
  const a = CALC.calcSignal(sig, { balance: 1000, riskPct: 1, currency: 'GBP' }, RATES);
  const b = CALC.calcSignal(sig, { balance: 2000, riskPct: 1, currency: 'GBP' }, RATES);
  const c = CALC.calcSignal(sig, { balance: 1000, riskPct: 2, currency: 'GBP' }, RATES);
  if (Math.abs(b.riskAmount - 2 * a.riskAmount) > 1e-9) return 'doubling the balance did not double the risk';
  if (Math.abs(c.riskAmount - 2 * a.riskAmount) > 1e-9) return 'doubling the percent did not double the risk';
  if (Math.abs(b.units - 2 * a.units) > 1e-6) return 'position size did not scale with balance';
  if (a.riskAmount !== 10) return `1% of 1000 should risk exactly 10, got ${a.riskAmount}`;
  return true;
});

t('calculator: a missing rate refuses rather than guessing', () => {
  const noRates = { toAccount: { GBP: {} }, quoteOf: { 'USD/JPY': 'JPY' } };
  const r = CALC.calcSignal({ pair: 'USD/JPY', entry: 157, sl: 156.5, tp1: 157.6 },
                            { balance: 1000, riskPct: 1, currency: 'GBP' }, noRates);
  if (r && r.rateKnown) return 'it claimed to know a rate it does not have';
  if (r && r.units != null) return 'it produced a position size with no conversion rate';
  return true;
});

t('calculator: the typed forms all resolve, and nonsense does not', () => {
  const ctx = { balance: 5000, riskPct: 2, currency: 'GBP' };
  const want = ['2% of 5000', '3R', '8 losses in a row', 'lose 8 in a row',
                'recover from 20%', '20% drawdown', 'size with a 20 pip stop', '45% win 1.5 payoff'];
  for (const q of want) {
    const r = CALC.calcDynamic(q, ctx);
    if (!r) return `"${q}" was not understood`;
    if (!r.value || !Array.isArray(r.work) || !r.work.length) return `"${q}" produced no worked answer`;
  }
  for (const q of ['banana sandwich', '', 'hello there']) {
    if (CALC.calcDynamic(q, ctx)) return `"${q}" was answered when it should not have been`;
  }
  // hand-checked: 5000 x 0.98^8 = 4253.81
  const streak = CALC.calcDynamic('8 losses in a row', ctx);
  const n = parseFloat(String(streak.value).replace(/[^\d.]/g, ''));
  if (Math.abs(n - 5000 * Math.pow(0.98, 8)) > 1) return `8-loss streak gave ${n}, expected ${(5000 * Math.pow(0.98, 8)).toFixed(2)}`;
  return true;
});

/* ── The dynamic resolver. Its failure mode is the dangerous one: answering a
   question it cannot answer. The first version matched the single-letter key
   "r" inside "france", so "what is the capital of france" came back with a
   confident definition of the R-multiple. ──────────────────────────────── */
const RES = (() => { const w = {}; new Function('window', readFileSync('v2/resolve.js', 'utf8'))(w); return w.FSRESOLVE; })();
const RS_STATE = {
  ledger: existsSync('data/ledger.json') ? JSON.parse(readFileSync('data/ledger.json', 'utf8')) : null,
  marketVoice: existsSync('data/market-voice.json') ? JSON.parse(readFileSync('data/market-voice.json', 'utf8')) : null,
  latestSignals: existsSync('data/latest-signals.json') ? JSON.parse(readFileSync('data/latest-signals.json', 'utf8')) : null,
};

t('resolver: off-topic questions get NO answer, never a confident wrong one', () => {
  for (const q of ['what is the capital of france', 'who is the prime minister', 'tell me a joke',
                   'asdfgh', 'what is the weather', 'book me a table for two']) {
    const a = RES.resolve(q, RS_STATE);
    if (a) return `"${q}" was answered with "${a.q}" — it should have returned nothing`;
  }
  return true;
});

t('resolver: instrument questions resolve to that instrument', () => {
  const want = { 'how has gold done': 'XAU/USD', 'is bitcoin any good': 'BTC/USD',
                 'what about cable': 'GBP/USD', 'tell me about silver': 'XAG/USD',
                 'guppy': 'GBP/JPY', 'how is the nasdaq': 'NAS100' };
  for (const [q, pair] of Object.entries(want)) {
    const found = RES.findInstrument(q);
    if (found !== pair) return `"${q}" resolved to ${found}, expected ${pair}`;
  }
  return true;
});

t('resolver: field and term questions resolve to the right definition', () => {
  const want = { 'what is maeR': 'maeR', 'explain mfe': 'mfeR', 'what does spans zero mean': 'spans zero',
                 'what is the payoff ratio': 'payoff ratio', 'what is expectancy': 'expectancy',
                 'what is an episode': 'episode' };
  for (const [q, term] of Object.entries(want)) {
    const a = RES.resolve(q, RS_STATE);
    if (!a) return `"${q}" resolved to nothing`;
    if (!a.q.toLowerCase().includes(term.toLowerCase())) return `"${q}" gave "${a.q}", expected ${term}`;
  }
  return true;
});

t('resolver: every answer carries a source and no undefined', () => {
  for (const q of ['how has gold done', 'what is maeR', 'how many signals in total', 'is bitcoin any good']) {
    const a = RES.resolve(q, RS_STATE);
    if (!a) return `"${q}" resolved to nothing`;
    if (!a.source) return `"${q}" has no source attribution`;
    if (/undefined|NaN|\[object Object\]/.test(a.body)) return `"${q}" leaked undefined/NaN`;
  }
  return true;
});

/* ── Per-signal money. The ladder breakdown must not double-count. ─────── */
t('calculator: the per-target ladder sums to the full-run figure', () => {
  if (!RATES) return 'skipped: no fx-rates.json';
  const r = CALC.calcSignal({ pair: 'EUR/USD', entry: 1.1, sl: 1.098, tp1: 1.1024, tp2: 1.104, tp3: 1.107 },
                            { balance: 1000, riskPct: 1, currency: 'GBP' }, RATES);
  if (!r.ladder || r.ladder.length !== 3) return 'the per-target ladder is missing or incomplete';
  const summed = r.ladder.reduce((s2, st) => s2 + st.bankedMoney, 0);
  const full = r.best.money;
  if (Math.abs(summed - full) > 1e-6) {
    return `the three banked amounts sum to ${summed.toFixed(6)} but the full run says ${full.toFixed(6)}`;
  }
  // The running total on the last step must equal the full run too.
  if (Math.abs(r.ladder[2].runningMoney - full) > 1e-6) return 'the running total does not close on the full-run figure';
  return true;
});

t('a per-signal balance override is persisted, not just displayed', () => {
  const js = readFileSync('v2/base.js', 'utf8');
  if (!/perSignal/.test(js)) return 'no per-signal override exists';
  if (!/window\.FS\.save\(S\.cfg\)/.test(js)) return 'the override is never saved — it would vanish on reload';
  const cmd = readFileSync('v2/commands.js', 'utf8');
  if (!/perSignal/.test(cmd)) return 'perSignal is not in the persisted defaults, so it will not round-trip';
  return true;
});

/* ── iPhone. The zoom-on-focus bug is the most visible failure a page like
   this can ship: iOS Safari zooms the whole viewport when a focused input is
   under 16px and leaves you scrolled sideways. ─────────────────────────── */
t('iOS: every input is 16px on touch, so focusing one does not zoom the page', () => {
  const css = readFileSync('v2/base.css', 'utf8');
  if (/@supports \(-webkit-touch-callout: none\)[\s\S]{0,400}?font-size: 16px/.test(css)) {
    return 'the 16px rule is gated on an iOS-only @supports query — it cannot be verified anywhere '
         + 'and silently did nothing when measured';
  }
  // Search EVERY coarse-pointer block, not the first one. There are several now,
  // and matching only the first meant that adding an unrelated touch rule above
  // this one failed correct CSS — the rule was still there, the test just stopped
  // looking. Same brittleness as the fixed-window pan match.
  const blocks = [...css.matchAll(/@media \(pointer: coarse\)[^{]*\{([\s\S]{0,900}?)\n\}/g)].map(x => x[1]);
  if (!blocks.length) return 'there is no coarse-pointer block at all';
  const inputBlock = blocks.find(b => /font-size: 16px !important/.test(b));
  if (!inputBlock) return 'no coarse-pointer rule setting inputs to 16px';
  for (const sel of ['#cmd-input', '#calc-in', '#rs-q', '.mny-bal', '.mny-pct', '.mny-amt']) {
    if (!inputBlock.includes(sel)) return `${sel} is not covered by the 16px rule`;
  }
  return true;
});

t('iOS: safe-area insets are respected, so nothing hides under the notch or home bar', () => {
  const css = readFileSync('v2/base.css', 'utf8');
  for (const need of ['safe-area-inset-top', 'safe-area-inset-bottom', 'safe-area-inset-left']) {
    if (!css.includes(need)) return `${need} is never used — content will sit under the ${need.includes('top') ? 'Dynamic Island' : 'home indicator'}`;
  }
  const html = readFileSync('index.html', 'utf8');
  if (!/viewport-fit=cover/.test(html)) return 'viewport-fit=cover is missing, so the insets are always zero';
  // Blocking pinch-zoom is an accessibility failure and is not the right fix.
  if (/maximum-scale=1|user-scalable=no/.test(html)) return 'pinch-zoom is disabled — that is an accessibility failure';
  return true;
});

/* ── The installed app must not sit on an old build. ───────────────────── */
t('the service worker is build-stamped on every deploy', () => {
  const sw = readFileSync('service-worker.js', 'utf8');
  if (!/const BUILD = '__BUILD__'/.test(sw)) {
    return 'the BUILD placeholder is missing or has a stamped value committed — deploys would stop changing this file';
  }
  if (!/const CACHE = 'forexsight-' \+ BUILD/.test(sw)) return 'the cache name is not derived from the build';
  if (!/skipWaiting/.test(sw) || !/clients\.claim/.test(sw)) {
    return 'without skipWaiting and clients.claim a new worker waits for every tab to close';
  }
  const deploy = readFileSync('tools/deploy.sh', 'utf8');
  if (!/__BUILD__/.test(deploy)) return 'deploy.sh does not stamp the build';
  return true;
});

t('both shells register the service worker', () => {
  for (const f of ['index.html', 'v2/index.html']) {
    if (!/serviceWorker\.register/.test(readFileSync(f, 'utf8'))) {
      return `${f} never registers the worker — the installed app would have no offline shell and no update route`;
    }
  }
  const js = readFileSync('v2/base.js', 'utf8');
  if (!/controllerchange/.test(js)) return 'the page never listens for a new worker taking control';
  return true;
});

/* ── Currencies. The picker must follow the published rates, not a list. ── */
t('account currencies come from the rates file, not a hard-coded list', () => {
  const js = readFileSync('v2/base.js', 'utf8');
  if (/\['GBP', 'USD', 'EUR'\]\.map\(c => `<option/.test(js)) {
    return 'the picker is hard-coded to three currencies — adding a rate would not surface it';
  }
  if (!/S\.fxRates && S\.fxRates\.toAccount/.test(js)) return 'the picker does not read the published rate list';
  if (!existsSync('data/fx-rates.json')) return 'skipped: no rates file';
  const r = JSON.parse(readFileSync('data/fx-rates.json', 'utf8'));
  const accts = Object.keys(r.toAccount || {});
  if (accts.length < 4) return `only ${accts.length} account currencies are published`;
  // Every account currency must be able to convert every quote currency it meets.
  const quotes = [...new Set(Object.values(r.quoteOf || {}))];
  for (const a of accts) {
    for (const q of quotes) {
      if (r.toAccount[a][q] == null) return `no ${q} -> ${a} rate, so signals quoted in ${q} cannot be priced in ${a}`;
    }
  }
  return true;
});

t('every v2 script file is actually loaded by both shells', () => {
  const scripts = readdirSync('v2').filter(f => f.endsWith('.js'));
  for (const shell of ['index.html', 'v2/index.html']) {
    const html = readFileSync(shell, 'utf8');
    for (const f of scripts) {
      // A file that exists and is served but is never referenced is dead code
      // that looks alive — exactly how chart.js shipped without being loaded.
      if (!html.includes(`/v2/${f}`)) return `${shell} never loads v2/${f}`;
    }
  }
  return true;
});

/* ── The chart. It must draw from the SAME bars the engine reads, or it is a
   lookalike that quietly disagrees with the signal it is illustrating. ──── */
t('the chart reads the published OHLC the engine uses', () => {
  const js = readFileSync('v2/chart.js', 'utf8');
  if (!/data\/ohlc\//.test(js)) return 'the chart does not read the published OHLC files';
  if (!/raw\.githubusercontent/.test(js)) return 'no mirror source — it would go stale between deploys';
  if (!/got\.sort\(\(a, b\) => b\.ts - a\.ts\)/.test(js)) return 'it does not take the freshest source';
  return true;
});

t('published OHLC covers every instrument that can produce a signal', () => {
  if (!existsSync('data/ohlc')) return 'skipped: no published OHLC';
  const charted = new Set(readdirSync('data/ohlc').filter(f => f.endsWith('.json')).map(f => f.replace('.json', '')));
  const pairs = marketList().map(x => x.replace('/', '-'));
  const missing = pairs.filter(p => !charted.has(p));
  // A signal with no chart is a signal you cannot check before taking.
  if (missing.length) return `${missing.length} instrument(s) can signal but have no chart: ${missing.join(', ')}`;
  return true;
});

t('the chart scales to include every level it draws', () => {
  const js = readFileSync('v2/chart.js', 'utf8');
  // A stop outside the visible range would silently look like it does not exist.
  // Name-agnostic: this broke once on a rename while the behaviour was intact.
  // What matters is that the scale considers the signal's levels at all.
  if (!/for \(const v of \[\w+\.entry, \w+\.sl, \w+\.tp1, \w+\.tp2, \w+\.tp3\]\)/.test(js)) {
    return 'the price scale is computed from bars only — a level outside the bar range would be invisible';
  }
  if (!/if \(v < lo\) lo = v; if \(v > hi\) hi = v;/.test(js)) {
    return 'the levels are read but do not widen the scale';
  }
  return true;
});

t('the chart is cached and prefetched, so opening it does not wait on the network', () => {
  const js = readFileSync('v2/chart.js', 'utf8');
  if (!/CH_CACHE/.test(js)) return 'no bar cache — every open would re-fetch';
  if (!/function chPrefetch/.test(js)) return 'no prefetch — the first open would always be slow';
  // Redraws must be coalesced to one per frame: a 120Hz pointer fires faster
  // than the display refreshes, and the extra draws are thrown away.
  if (!/function chRequestDraw\(\)[\s\S]{0,200}requestAnimationFrame/.test(js)) {
    return 'redraws are not frame-coalesced; a 120Hz pointer would redraw faster than the screen refreshes';
  }
  if (/chDraw\(\);\s*\n\s*return;\s*\n\s*\}\s*\n\s*if \(mode === 'pinch'/.test(js)) {
    return 'a gesture path calls chDraw directly instead of chRequestDraw';
  }
  if (!/Math\.min\(window\.devicePixelRatio \|\| 1, 3\)/.test(js)) {
    return 'device pixel ratio is not capped — the buffer grows quadratically on a high-density screen';
  }
  const base = readFileSync('v2/base.js', 'utf8');
  if (!/FSCHART\.prefetch/.test(base)) return 'the signal list never warms the chart cache';
  return true;
});

/* ── Drag to rearrange. The failure that matters is not "drag does not work" —
   it is a drag implementation that eats ordinary taps, or one built on an API
   that silently does nothing on a phone. ──────────────────────────────── */
/** Strips comments and strings so a test examines CODE, not prose. The first
    version of the check below matched the words "after the drop" in a comment
    and failed a file that was entirely correct. */
const codeOnly = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .replace(/(^|[^:])\/\/.*$/gm, '$1 ')
  .replace(/'[^'\n]*'|"[^"\n]*"|`[^`]*`/g, "''");

t('reorder uses pointer events, not HTML5 drag-and-drop', () => {
  const js = codeOnly(readFileSync('v2/reorder.js', 'utf8'));
  if (/addEventListener\(\s*'?(dragstart|dragover|dragend|drop)|draggable\s*=/.test(js)) {
    return 'HTML5 drag-and-drop is in use — it does not fire on iOS at all, so this would work on '
         + 'a desktop and silently do nothing on the phone, which is where it is most wanted';
  }
  const raw = readFileSync('v2/reorder.js', 'utf8');
  if (!/pointerdown/.test(raw) || !/pointermove/.test(raw)) return 'no pointer handlers';
  return true;
});

t('a drag requires a deliberate hold, so brushing past does not pick things up', () => {
  const js = readFileSync('v2/reorder.js', 'utf8');
  // Movement alone used to start a drag, so scrolling past a heading could lift
  // a section — it read as the page glitching rather than responding.
  if (!/RO_HOLD_MS\s*=\s*2000/.test(js)) return 'the hold is not 2 seconds';
  if (!/if \(!drag\.armed\)/.test(js)) return 'a drag can still begin without the hold completing';
  if (!/Math\.abs\(dx\) > RO_SLOP \|\| Math\.abs\(dy\) > RO_SLOP\) cleanup\(\)/.test(js)) {
    return 'movement during the hold does not cancel it, so a scroll would still arm a drag';
  }
  if (!/ro-holding/.test(js)) return 'no visible feedback while holding — a 2s wait with no indication reads as broken';
  const base = readFileSync('v2/base.js', 'utf8');
  if (!/ro-dragging.*\)\s*return|querySelector\('\.ro-dragging'\)/.test(base)) {
    return 'a click synthesised at the end of a drag is not suppressed — dropping a tab would also switch pane';
  }
  return true;
});

t('every tab and section carries a stable id, and the order is persisted', () => {
  for (const shell of ['index.html', 'v2/index.html']) {
    const html = readFileSync(shell, 'utf8');
    const ids = [...html.matchAll(/data-roid="([^"]+)"/g)].map(m => m[1]);
    if (ids.length < 10) return `${shell} has only ${ids.length} draggable ids`;
    // Tabs and panes must line up, or a reordered tab would point at nothing.
    const tabs = [...html.matchAll(/data-tab="([^"]+)"/g)].map(m => m[1]);
    const panes = [...html.matchAll(/data-pane="([^"]+)"/g)].map(m => m[1]);
    for (const t2 of tabs) if (!panes.includes(t2)) return `${shell}: tab "${t2}" has no matching pane`;
    for (const p2 of panes) if (!tabs.includes(p2)) return `${shell}: pane "${p2}" has no tab`;
  }
  const cmd = readFileSync('v2/commands.js', 'utf8');
  if (!/tabOrder/.test(cmd) || !/segOrder/.test(cmd)) return 'the order is not in the persisted defaults, so it would not survive a reload';
  return true;
});

t('an unknown section is kept, not dropped, when a saved order is applied', () => {
  const js = readFileSync('v2/reorder.js', 'utf8');
  // Adding a new section later must not make it vanish for anyone with a saved order.
  if (!/if \(!order\.includes\(it\.dataset\.roid\)\)/.test(js)) {
    return 'applyOrder drops items the saved order does not mention — a newly added section '
         + 'would disappear for every existing user';
  }
  return true;
});

/* ── TradingView. A wrong exchange prefix shows a different instrument, which
   is worse than showing nothing. ──────────────────────────────────────── */
t('every signalling instrument has an explicit TradingView symbol', () => {
  const js = readFileSync('v2/chart.js', 'utf8');
  const m = js.match(/const CH_TV = \{([\s\S]*?)\};/);
  if (!m) return 'no TradingView symbol map';
  const mapped = new Set([...m[1].matchAll(/'([^']+)'\s*:/g)].map(x => x[1]));
  const pairs = marketList();
  const missing = pairs.filter(p2 => !mapped.has(p2));
  if (missing.length) return `${missing.length} instrument(s) would fall back to a guessed ticker: ${missing.join(', ')}`;
  // Every mapping must carry an exchange prefix, or TradingView picks for us.
  for (const [k, v] of [...m[1].matchAll(/'([^']+)'\s*:\s*'([^']+)'/g)].map(x => [x[1], x[2]])) {
    if (!v.includes(':')) return `${k} maps to "${v}" with no exchange prefix — TradingView would resolve it to whatever it likes`;
  }
  return true;
});

t('the chart opens on our own chart, not the third-party embed', () => {
  const js = readFileSync('v2/chart.js', 'utf8');
  if (!/chSetView\('own'\)/.test(js)) {
    return 'it does not force our own chart on open — the embed needs a network round trip and '
         + 'would leave the panel blank, and it does not know the signal levels';
  }
  if (!/tv-fail/.test(js)) return 'no fallback when the embed cannot load';
  return true;
});

/* ── Chart interaction. Both charts must be directly manipulable. ──────── */
t('our chart supports zoom, pan, pinch and reset', () => {
  const js = readFileSync('v2/chart.js', 'utf8');
  const need = {
    "wheel zoom": /addEventListener\('wheel'/,
    "drag to pan": /chClampView\(anchor\.view\.from - barsMoved/,
    "pinch": /mode === 'pinch'/,
    "vertical scale": /function chSetYZoom/,
    "double-click reset": /addEventListener\('dblclick'/,
    "frame-coalesced redraw": /function chRequestDraw/,
  };
  for (const [what, re] of Object.entries(need)) if (!re.test(js)) return `no ${what}`;
  // A zoom must not be able to collapse the window to nothing.
  if (!/Math\.max\(20, Math\.min\(n, Math\.round\(to - from\)\)\)/.test(js)) {
    return 'the view window is not clamped — zooming in far enough would show zero bars';
  }
  return true;
});

t('no source file is broken by a comment that closes itself early', () => {
  // Writing a cron expression inside a block comment terminates it at the */
  // and turns the rest of the comment into code. This shipped once.
  for (const f of readdirSync('v2').filter(x => x.endsWith('.js'))) {
    const src = readFileSync(`v2/${f}`, 'utf8');
    try { new Function(src); }
    catch (e) { return `v2/${f} does not parse: ${e.message}`; }
  }
  for (const f of ['service-worker.js']) {
    if (!existsSync(f)) continue;
    try { new Function(readFileSync(f, 'utf8')); }
    catch (e) { return `${f} does not parse: ${e.message}`; }
  }
  return true;
});

/* ── Backend. Every check here is one that reported a healthy system as broken,
   or a broken one as healthy. ─────────────────────────────────────────── */
t('asset classification is by pattern, not a list that goes stale', () => {
  const src = readFileSync('tools/verify-data.mjs', 'utf8');
  if (/\['BTC\/USD', 'ETH\/USD', 'SOL\/USD'\]\.includes/.test(src)) {
    return 'crypto is matched against a hard-coded list — XRP was missing from it and 27 good '
         + 'bars were reported as a feed splice';
  }
  if (!/\^\(BTC\|ETH\|SOL\|XRP/.test(src)) return 'no pattern-based crypto classification';
  // Closures are now derived from each series' own schedule rather than from a
  // per-asset rule. That supersedes the index-specific check this test used to
  // make, and covers every market without naming any of them.
  if (!/scheduledHours/.test(src)) {
    return 'closures are not derived from the series schedule — an index trades one session a day, '
         + 'so every night is a gap, and US30/NAS100 get reported as broken while being intact';
  }
  // A closure must RECUR. Excusing a gap by duration alone let a genuine
  // mid-session hole pass as clean; a control with bars removed proved it.
  if (!/hourCounts/.test(src) || !/n >= 5/.test(src)) {
    return 'a gap is excused without requiring it to recur — a one-off hole would pass as a closure';
  }
  return true;
});

t('price staleness knows the market can be closed', () => {
  const src = readFileSync('functions/api/prices.js', 'utf8');
  if (!/_staleAllowance/.test(src)) {
    return 'a flat staleness threshold is in use — it rejected FX as "stale 1593min" on a Saturday, '
         + 'and 1593 minutes was exactly the time since Friday\'s close';
  }
  if (!/day === 6 \|\| \(day === 0 && hour < 21\)/.test(src)) return 'the weekend is not detected';
  return true;
});

t('every instrument has enough bars for the strategies that read them', () => {
  if (!existsSync('data/ohlc')) return 'skipped: no published OHLC';
  const thin = [];
  for (const f of readdirSync('data/ohlc').filter(x => x.endsWith('.json'))) {
    try {
      const d = JSON.parse(readFileSync(`data/ohlc/${f}`, 'utf8'));
      const bars = d.ohlc || d.bars || (Array.isArray(d) ? d : []);
      // Several strategies need 200 bars before they will run at all.
      if (bars.length < 200) thin.push(`${f.replace('.json', '')} (${bars.length})`);
    } catch (_) {}
  }
  if (thin.length) return `${thin.length} instrument(s) have under 200 bars: ${thin.join(', ')}`;
  return true;
});

t('the chart keeps the zoom you chose', () => {
  const js = readFileSync('v2/chart.js', 'utf8');
  if (!/fs\.chart\.view/.test(js)) return 'the chosen view is not persisted';
  if (!/chSetBars\(wantBars, \{ remember: false \}\)/.test(js)) {
    return 'opening a chart snaps back to a default instead of honouring the saved zoom';
  }
  if (!/chSavePref\(\)/.test(js)) return 'zooming never saves the preference';
  return true;
});

t('lifting a pinch cannot be mistaken for a double-tap', () => {
  const js = readFileSync('v2/chart.js', 'utf8');
  // Two fingers coming off fire two pointerups milliseconds apart. Treating
  // that as a double-tap threw away every pinch the instant it finished.
  if (!/pointersThisGesture/.test(js)) {
    return 'the number of fingers in a gesture is not tracked, so a two-finger release can read as a double-tap';
  }
  if (!/const cleanTap = [\s\S]{0,200}pointersThisGesture === 1/.test(js)) {
    return 'a tap is not required to be single-finger';
  }
  if (!/!\(anchor && anchor\.moved\)/.test(js)) return 'a tap is not required to have moved nothing';
  return true;
});

t('pan and pinch both persist the view, not just wheel zoom', () => {
  const js = readFileSync('v2/chart.js', 'utf8');
  // A wheel event never fires on touch. If only wheel-zoom saved, a phone would
  // always reopen at the default width however far it had been zoomed.
  // Greedy to the closing brace: a non-greedy match stopped at the first
  // `return` two lines in, before the save, and failed correct code.
  const pinchBlock = (js.match(/if \(mode === 'pinch'\) \{[\s\S]*?\n    \}/) || [''])[0];
  if (!/chSavePref/.test(pinchBlock)) return 'pinch does not persist the view — the phone would reset every time';
  // Match the whole pan branch, not a fixed window of characters after it. A
  // 300-char window failed correct code the moment velocity tracking was added
  // between the move and the save — the same brittleness the pinch match above
  // was already fixed for.
  const panStart = js.indexOf('const barsMoved');
  const panEnd = js.indexOf('}, { passive: false });', panStart);
  const panBlock = panStart >= 0 && panEnd > panStart ? js.slice(panStart, panEnd) : '';
  if (!panBlock) return 'the pan branch could not be located';
  if (!/chSavePref/.test(panBlock)) return 'pan does not persist the view';
  return true;
});

t('a live refresh does not yank the view back to the right edge', () => {
  const js = readFileSync('v2/chart.js', 'utf8');
  if (!/wasAtRightEdge/.test(js)) {
    return 'the 30-second refresh re-anchors the view unconditionally, so panning back into history '
         + 'is undone every half minute';
  }
  return true;
});

t('the live tracker reads price from the same bars the chart and engine use', () => {
  const js = readFileSync('v2/base.js', 'utf8');
  if (!/function trackerBlock/.test(js)) return 'no live position tracker';
  if (!/FSCHART[\s\S]{0,60}cached/.test(js)) {
    return 'the tracker does not read the chart cache — it would show a price that disagrees with the chart';
  }
  // Running R must be computed, never read from the feed, so it is always current.
  if (!/\(\(live\.price - entry\) \* sign\) \/ risk/.test(js)) return 'running R is not computed from the live price';
  if (!/NEAR_R/.test(js)) return 'no proximity threshold — nothing would flag a level about to be hit';
  // Absence must be stated, not implied.
  if (!/trk-none/.test(js)) return 'a missing live price is not disclosed';
  return true;
});

t('History publishes the WHOLE book, not a recent window', () => {
  if (!existsSync('data/ledger.json')) return 'skipped: no ledger';
  const L = JSON.parse(readFileSync('data/ledger.json', 'utf8'));
  if (!Array.isArray(L.history)) return 'no history array is published';
  if (L.history.length !== L.coverage.total) {
    return `history has ${L.history.length} rows but ${L.coverage.total} signals exist — a History `
         + 'segment that silently stops is not a history';
  }
  // The three outcome buckets must account for every row, or a filter hides something.
  const won = L.history.filter(x => typeof x.resultR === 'number' && x.resultR > 0).length;
  const lost = L.history.filter(x => typeof x.resultR === 'number' && x.resultR <= 0).length;
  const open = L.history.filter(x => x.resultR == null).length;
  if (won + lost + open !== L.history.length) {
    return `buckets do not reconcile: ${won} + ${lost} + ${open} != ${L.history.length}`;
  }
  if (won !== L.winRates.byOutcome.wins) {
    return `History counts ${won} wins but the ledger headline says ${L.winRates.byOutcome.wins}`;
  }
  return true;
});

t('the live tracker redraws when prefetched bars arrive', () => {
  const ch = readFileSync('v2/chart.js', 'utf8');
  const base = readFileSync('v2/base.js', 'utf8');
  // Cards render before any fetch completes. Without an event the tracker drew
  // "live price not loaded" once and stayed that way for a full cycle — which on
  // a phone opening cold is all you ever saw.
  if (!/fs-bars-ready/.test(ch)) return 'the prefetch never announces that bars landed';
  if (!/addEventListener\('fs-bars-ready'/.test(base)) return 'the page never listens for bars landing';
  return true;
});

/* ── Push. Every piece existed and nothing called it. ─────────────────── */
t('something actually SENDS push notifications', () => {
  // The sender exists, the clock calls it, and it is the only one that does.
  if (!existsSync('functions/api/alerts.js')) return 'no sender exists — subscribers would never be told anything';
  if (!/const CALLS = \['\/api\/alerts'\]/.test(readFileSync('engine-clock/index.js', 'utf8'))) return 'the clock does not call /api/alerts, so it would never fire';
  const senders = readdirSync('functions/api').filter((f) => f.endsWith('.js') && /\b(sendPush|broadcast)\(/.test(readFileSync(`functions/api/${f}`, 'utf8')));
  const want = ['_push-lib.js', 'alerts.js', 'push-fire.js'];      // push-fire is the locked manual test
  if (senders.sort().join() !== want.join()) return `these send notifications: ${senders.join(', ')} — only ${want.join(', ')} may`;
  return true;
});

t('the client subscribes to real push, not just the page-only API', () => {
  const js = readFileSync('v2/base.js', 'utf8');
  if (!/pushManager\.subscribe/.test(js)) {
    return 'no pushManager subscription — Notification alone only fires while the page is OPEN, '
         + 'which is useless on a closed phone app';
  }
  if (!/applicationServerKey/.test(js)) return 'no VAPID key is applied';
  // The server validates sub.endpoint at the top level; wrapping it is rejected.
  if (/body: JSON\.stringify\(\{ subscription: sub/.test(js)) {
    return 'the subscription is wrapped in an object — the server validates endpoint/keys at the top level and rejects it';
  }
  if (!/standalone/.test(js)) return 'no iOS install check — iOS silently refuses push from an uninstalled site';
  return true;
});

t('an overlay can be left without leaving the app', () => {
  const js = readFileSync('v2/base.js', 'utf8');
  // With nothing listening, the phone back gesture exits the whole PWA to
  // dismiss a dialog, which is the worst possible outcome.
  if (!/addEventListener\('popstate'/.test(js)) return 'nothing listens for back, so the gesture would exit the app';
  if (!/pushOverlayState/.test(js)) return 'overlays do not push a history entry for back to pop';
  const ch = readFileSync('v2/chart.js', 'utf8');
  if (!/pushOverlayState/.test(ch)) return 'the chart overlay is not on the history stack';
  return true;
});

t('both charts can fill the screen with the instrument still labelled', () => {
  const ch = readFileSync('v2/chart.js', 'utf8');
  if (!/chToggleFull/.test(ch)) return 'no full-screen control';
  if (!/ch-faux-full/.test(ch)) return 'no fallback — iOS Safari refuses the Fullscreen API on a div';
  const css = readFileSync('v2/base.css', 'utf8');
  if (!/\.ch-panel\.is-full \.ch-top[\s\S]{0,120}sticky/.test(css)) {
    return 'the instrument name is not pinned in full screen — a full-screen chart with no label can be misread';
  }
  return true;
});

t('grid children can shrink, so nothing is pushed past the right edge', () => {
  const css = readFileSync('v2/base.css', 'utf8');
  // A number input has an intrinsic minimum width and a grid track will not go
  // below its content without this. Measured at 390px it pushed 10 elements off.
  if (!/\.acct-in input, \.acct-in select \{ min-width: 0/.test(css)) {
    return 'account inputs have no min-width:0 — the grid overflows on a phone';
  }
  return true;
});

t('only ONE chDraw exists, so the newest renderer is the one that runs', () => {
  const js = readFileSync('v2/chart.js', 'utf8');
  const n = (js.match(/^function chDraw\(\) \{/gm) || []).length;
  // A second copy declared later silently overrides the first. A rewritten
  // renderer shipped and did nothing because a stale duplicate won.
  if (n !== 1) return `chDraw is declared ${n} times — the later one overrides the earlier, so the rewrite does nothing`;
  for (const fn of ['chSetTf', 'chAggregate', 'chNiceStep', 'chSMA']) {
    if ((js.match(new RegExp(`^(async )?function ${fn}\\b`, 'gm')) || []).length !== 1) {
      return `${fn} is not declared exactly once`;
    }
  }
  return true;
});

t('price decimals come from the PRICE, not the instrument class', () => {
  for (const f of ['v2/chart.js', 'v2/base.js']) {
    const js = readFileSync(f, 'utf8');
    // Bucketing by symbol put XRP (1.50) with BTC (85,000) at 2dp, so a stop of
    // 1.49747 and an entry of 1.49150 both rendered as "1.50"/"1.49".
    if (/dp = \/JPY\/\.test\(p\) \? 3 : \/XAU\|BTC/.test(js)) {
      return `${f} still buckets decimals by symbol — two levels 0.6% apart would render identically`;
    }
    if (!/a >= 10000 \? 1|a >= 10000\) return 1/.test(js)) return `${f} does not scale decimals by magnitude`;
  }
  return true;
});

t('the chart offers real timeframes, aggregated exactly', () => {
  const js = readFileSync('v2/chart.js', 'utf8');
  for (const tf of ["'15m'", "'1h'", "'4h'", "'1d'"]) {
    if (!js.includes(tf)) return `timeframe ${tf} is missing`;
  }
  // Aggregation must take the first open, last close, highest high, lowest low.
  if (!/o: slice\[0\]\.o/.test(js)) return 'aggregation does not take the first open';
  if (!/c: slice\[slice\.length - 1\]\.c/.test(js)) return 'aggregation does not take the last close';
  if (!/if \(b\.h > hi\) hi = b\.h/.test(js)) return 'aggregation does not take the highest high';
  return true;
});

t('15m bars are published, since a lower timeframe cannot be invented', () => {
  if (!existsSync('data/ohlc')) return 'skipped: no published OHLC';
  const m15 = readdirSync('data/ohlc').filter(f => f.endsWith('.15m.json'));
  const h1 = readdirSync('data/ohlc').filter(f => f.endsWith('.json') && !f.includes('.15m'));
  if (m15.length < h1.length) return `${h1.length} hourly series but only ${m15.length} 15m — the 15m view would be empty for the rest`;
  return true;
});

t('volume is carried where it is real, and absent where it is not', () => {
  if (!existsSync('data/ohlc/BTC-USD.json')) return 'skipped';
  const btc = JSON.parse(readFileSync('data/ohlc/BTC-USD.json', 'utf8'));
  const bars = btc.ohlc || btc.bars || [];
  if (!bars.some(b => 'v' in b)) return 'no volume field on crypto bars, where volume genuinely exists';
  const js = readFileSync('v2/chart.js', 'utf8');
  // Spot FX has no central exchange and therefore no real volume; drawing an
  // empty strip there would imply data that does not exist.
  if (!/const hasVol = vis\.some/.test(js)) return 'the volume strip is drawn unconditionally';
  return true;
});

t('every chart and timeframe is searched, including 15m', () => {
  for (const f of ['data/strategy-trials.json', 'data/strategy-trials.1h.json', 'data/strategy-trials.15m.json']) {
    if (!existsSync(f)) return `${f} is missing — that timeframe is never searched`;
  }
  if (!existsSync('data/per-chart-search.json')) return 'no per-chart search';
  const p = JSON.parse(readFileSync('data/per-chart-search.json', 'utf8'));
  // The pooled search can hide a single instrument that works; nobody trades the pool.
  if (p.chartsTested < 40) return `only ${p.chartsTested} chart/timeframe pairs searched`;
  return true;
});

t('the per-chart bar is corrected for the WHOLE sweep, not per chart', () => {
  if (!existsSync('data/per-chart-search.json')) return 'skipped';
  const p = JSON.parse(readFileSync('data/per-chart-search.json', 'utf8'));
  if (p.hypotheses !== p.chartsTested * p.combinations) {
    return `hypotheses (${p.hypotheses}) is not charts x combinations — the correction is wrong`;
  }
  // Correcting per chart instead of per sweep is the same mistake as not
  // correcting, only better disguised: 2,394 looks would yield ~120 passes.
  if (p.correctedBarT < 4) {
    return `the bar is |t| > ${p.correctedBarT}, too low for ${p.hypotheses} hypotheses`;
  }
  if (p.passedSealed > 0 && !(p.passed || []).length) return 'passedSealed disagrees with the passed list';
  return true;
});

t('nothing is promoted from a search that did not clear its bar', () => {
  if (!existsSync('data/active-strategy.json')) return 'skipped';
  const a = JSON.parse(readFileSync('data/active-strategy.json', 'utf8'));
  const sources = ['data/strategy-trials.json', 'data/strategy-trials.1h.json',
                   'data/strategy-trials.15m.json', 'data/per-chart-search.json'];
  let anyPassed = 0;
  for (const f of sources) {
    if (!existsSync(f)) continue;
    const d = JSON.parse(readFileSync(f, 'utf8'));
    anyPassed += (d.passed || []).length;
  }
  if (anyPassed === 0 && a.active) return 'a strategy is active although nothing passed any sealed test';
  return true;
});

/* ── The engine itself. Everything else tested textbook rules; this tests what
   the site actually ships, and it had never been measured. ───────────────── */
t('the shipped engine is sealed-tested, not just textbook rules', () => {
  if (!existsSync('tools/engine-sealed-test.mjs')) return 'the engine has no sealed test';
  const src = readFileSync('tools/engine-sealed-test.mjs', 'utf8');
  if (!/import \{ strictAnalyze \}/.test(src)) return 'it does not replay the real engine';
  // The engine must never see a bar after the one it is judging.
  if (!/bars\.slice\(i - WINDOW \+ 1, i \+ 1\)/.test(src)) {
    return 'the rolling window is not strictly backward-looking — it could see the future';
  }
  // It must resolve with the ENGINE'S own levels, not a generic ladder.
  if (!/\+sig\.entry|sig\.entry/.test(src)) return 'it does not use the engine\'s own entry/stop/targets';
  const wf = readFileSync('.github/workflows/watch-offset.yml', 'utf8');
  if (!/engine-sealed-test/.test(wf)) return 'it never runs in CI';
  return true;
});

t('the engine result is published and honest about what it found', () => {
  if (!existsSync('data/engine-sealed-test.json')) return 'skipped: not built yet';
  const e = JSON.parse(readFileSync('data/engine-sealed-test.json', 'utf8'));
  for (const k of ['train', 'validate', 'sealed', 'overall']) {
    if (!e[k] || typeof e[k].avgR !== 'number') return `${k} split is missing`;
  }
  if (e.signalsFired < 1000) return `only ${e.signalsFired} signals replayed — too few to conclude from`;
  // A sealed interval spanning zero must never be described as an edge.
  const spans = Array.isArray(e.sealed.ci) && e.sealed.ci[0] <= 0 && e.sealed.ci[1] >= 0;
  if (spans && /clears zero|establishes an edge|is profitable/i.test(e.verdict)) {
    return 'the verdict claims an edge although the sealed interval includes zero';
  }
  return true;
});

t('confidence is labelled as non-predictive, since that is what it measured', () => {
  const js = readFileSync('v2/base.js', 'utf8');
  // Showing a bare score invites it to be read as quality. Measured across
  // 21,143 signals the high half averaged -0.0097R and the low half +0.0033R,
  // a difference with t = -0.75: it separates nothing in either direction.
  if (/chips\.push\(`<span class="chip">conf \$\{esc\(conf\)\}<\/span>`\)/.test(js)) {
    return 'confidence is shown as a bare number, implying it means something';
  }
  if (!/not predictive/.test(js)) return 'confidence carries no honesty label';
  const cmd = readFileSync('v2/commands.js', 'utf8');
  if (!/does \`\s*\+\s*\`not predict the outcome|not predict the outcome/.test(cmd)) {
    return 'the confidence filter does not say that filtering on it does not improve the list';
  }
  return true;
});

t('closures are detected from the series own schedule, not hard-coded per market', () => {
  const src = readFileSync('tools/verify-data.mjs', 'utf8');
  // Seven false alarms came from guessing WHICH markets close WHEN — weekends,
  // long weekends, index overnights, Thursday holidays, then 15m weekends.
  // A closure recurs at the same clock time; a fault happens once.
  if (!/scheduledHours/.test(src)) return 'closures are still identified by hard-coded rules per asset class';
  if (!/n >= 5/.test(src)) return 'no recurrence threshold — a one-off gap could be mistaken for a schedule';
  // Tolerances must be in HOURS: a weekend is 48x the spacing on hourly bars
  // and 192x on 15m, so a multiple-of-spacing rule breaks on a new timeframe.
  if (/dt <= median \* 96/.test(src)) return 'the weekend tolerance is in bar-multiples, which breaks on 15m data';
  if (!/gapHours <= 96/.test(src)) return 'the weekend tolerance is not measured in hours';
  return true;
});

t('the exit geometry has been searched, not just inherited', () => {
  if (!existsSync('tools/exit-search.mjs')) return 'the exit scheme has never been searched';
  if (!existsSync('data/exit-search.json')) return 'skipped: not built yet';
  const x = JSON.parse(readFileSync('data/exit-search.json', 'utf8'));
  if (x.schemesTested < 50) return `only ${x.schemesTested} exit schemes tested`;
  // The entries must be held constant or the comparison measures two things.
  const src = readFileSync('tools/exit-search.mjs', 'utf8');
  if (!/free = i \+ 40/.test(src)) return 'entry spacing is not fixed — the entry set would change with the scheme';
  if (x.bestClearsZero && !x.bestPositiveInAllThree) {
    return 'an exit is reported as clearing zero without being positive in all three splits';
  }
  return true;
});

t('the engine is benchmarked against doing nothing', () => {
  if (!existsSync('data/benchmark-vs-holding.json')) return 'skipped: not built yet';
  const b = JSON.parse(readFileSync('data/benchmark-vs-holding.json', 'utf8'));
  if (!b.basket || typeof b.basket.cagrPct !== 'number') return 'no buy-and-hold benchmark';
  if (!b.instruments || b.instruments.length < 10) return 'too few instruments benchmarked';
  // A strategy that loses while holding gains must never be described as working.
  if (b.engine && b.engine.atOnePercentRisk.annualPct < b.basket.cagrPct && b.engineBeatsHolding) {
    return 'engineBeatsHolding is true although the engine returns less than holding';
  }
  return true;
});


/* ───────── the deep dive: cost, and the hypotheses it refused ───────── */

t('the cost audit reconciles — net is gross minus the spread, not a separate guess', () => {
  if (!existsSync('data/cost-audit.json')) return 'skipped: not built yet';
  const c = JSON.parse(readFileSync('data/cost-audit.json', 'utf8'));
  if (!c.pooled || !c.pooled.sealed) return 'no sealed pooled figure';
  for (const r of c.perInstrument || []) {
    // net = gross - cost must hold to rounding, or the three columns are not
    // the same measurement and the headline share is meaningless.
    if (Math.abs((r.grossR - r.costR) - r.netR) > 0.0002)
      return `${r.pair}: net ${r.netR} is not gross ${r.grossR} minus cost ${r.costR}`;
    if (!(r.costR > 0)) return `${r.pair}: cost is not positive — the spread cannot be free`;
    // Cost is spread/stop, so it must be the same sign and scale everywhere.
    if (r.costR > 0.5) return `${r.pair}: cost ${r.costR}R exceeds half the stop, which cannot be right`;
  }
  // The share can only be quoted when gross is positive; otherwise it is a
  // percentage of a negative number, which reads backwards.
  const g = c.pooled.sealed.gross.avgR;
  if (c.sealedCostShareOfGrossPct != null && !(g > 0))
    return 'a cost share of gross is quoted while gross is not positive';
  return true;
});

t('every deep-dive hypothesis states its falsifier and reports the verdict it actually got', () => {
  const files = ['data/trend-alignment-test.json', 'data/cost-ceiling-test.json',
                 'data/volatility-gradient-test.json'];
  let seen = 0;
  for (const f of files) {
    if (!existsSync(f)) continue;
    seen++;
    const d = JSON.parse(readFileSync(f, 'utf8'));
    if (!d.hypothesis) return `${f}: no hypothesis recorded`;
    if (!d.falsifierStatedBeforeRunning) return `${f}: no falsifier stated`;
    if (typeof d.established !== 'boolean') return `${f}: no established flag`;
    // The verdict text must agree with the flag. A refused hypothesis
    // described in passing language is how a null result becomes a claim.
    if (!d.established && /\b(holds|established|works|confirmed)\b/i.test(d.verdict || '')
        && !/NOT ESTABLISHED|does NOT|not established|No cost ceiling|not survive/i.test(d.verdict || ''))
      return `${f}: established=false but the verdict reads as a positive result`;
    if (d.established && /NOT ESTABLISHED|does not survive/i.test(d.verdict || ''))
      return `${f}: established=true but the verdict says otherwise`;
  }
  return seen ? true : 'skipped: none built yet';
});

t('the trend-alignment result is judged on stability, not on the sealed window alone', () => {
  if (!existsSync('data/trend-alignment-test.json')) return 'skipped: not built yet';
  const d = JSON.parse(readFileSync('data/trend-alignment-test.json', 'utf8'));
  if (!d.periodEdgeR) return 'the difference is not reported per window, so a sign flip would be invisible';
  const signs = ['train', 'validate', 'sealed'].map(k => Math.sign(d.periodEdgeR[k]));
  const stable = signs.every(x => x > 0);
  if (d.signStableAcrossPeriods !== stable)
    return `signStableAcrossPeriods says ${d.signStableAcrossPeriods} but the per-window signs are ${signs}`;
  // The sealed difference was +0.0611R at t=2.35, which passes a naive bar.
  // It must not be reported as established while the sign flips.
  if (!stable && d.established) return 'established although the sign flips between windows';
  if (d.instrumentAgreementP == null) return 'instrument agreement is not tested against chance';
  return true;
});

t('volatility is ranked within each instrument, never pooled across them', () => {
  if (!existsSync('tools/volatility-gradient-test.mjs')) return 'skipped: tool missing';
  const src = readFileSync('tools/volatility-gradient-test.mjs', 'utf8');
  // Pooling ATR% across instruments ranks INSTRUMENTS, not regimes: crypto sits
  // above FX in every period. That confound produced a clean monotone ladder in
  // the cost-ceiling control arm and reversed when ranked properly.
  if (!/ranked within/i.test(src) && !/within-instrument/i.test(src))
    return 'nothing records that the ranking is within-instrument';
  if (!/rows\.filter\(x => x\.win === w\)[\s\S]{0,200}sort/.test(src))
    return 'the percentile is not computed within each window';
  if (!existsSync('data/volatility-gradient-test.json')) return true;
  const d = JSON.parse(readFileSync('data/volatility-gradient-test.json', 'utf8'));
  if (!/within each instrument/i.test(d.ranking || '')) return 'the published result does not state the ranking scope';
  // It was discovered on the sealed set, so sealed cannot also be its judge.
  if (!/provenance/i.test(Object.keys(d).join(' '))) return 'no provenance recorded for where it was found';
  if (!/train and validate/i.test(d.falsifierStatedBeforeRunning || ''))
    return 'the falsifier does not name the untouched windows as the holdout';
  return true;
});

t('the cost finding reaches the screen', () => {
  const src = readFileSync('v2/base.js', 'utf8');
  // A measurement that stays in a JSON file has not been delivered.
  const decls = src.match(/^function renderCostAudit\(/gm) || [];
  if (decls.length === 0) return 'renderCostAudit is not declared';
  if (decls.length > 1) return `renderCostAudit is declared ${decls.length} times — one would silently win`;
  if (!/\$\{renderCostAudit\(\)\}/.test(src)) return 'renderCostAudit is declared but never called';
  for (const f of ['cost-audit', 'cost-ceiling-test', 'trend-alignment-test', 'volatility-gradient-test'])
    if (!new RegExp(`'${f}'`).test(src)) return `${f} is never loaded, so the panel would read undefined`;
  // The panel must not invent a cost share when the tool published none.
  if (/sealedCostShareOfGrossPct \|\| /.test(src))
    return 'the cost share falls back to a stand-in value when it is absent';
  return true;
});



t('knowledge.js never reaches across to base.js helpers', () => {
  // knowledge.js is loaded BEFORE base.js in index.html, so any helper it
  // borrows works only because answers run later. That is a timing accident,
  // not a contract, and it breaks silently the moment an answer is called
  // during parse or the load order changes.
  const src = readFileSync('v2/knowledge.js', 'utf8');
  const base = readFileSync('v2/base.js', 'utf8');
  const helpers = [...base.matchAll(/^(?:const|function)\s+(sign|esc|num|r2|price|ago|pick)\b/gm)].map(m => m[1]);
  const own = new Set([...src.matchAll(/(?:const|function|let)\s+(\w+)\s*[=(]/g)].map(m => m[1]));
  for (const h of helpers) {
    if (own.has(h)) continue;
    if (new RegExp(`(?<![\\w.])${h}\\s*\\(`).test(src))
      return `knowledge.js calls ${h}() but it is defined only in base.js, which loads after it`;
  }
  return true;
});

t('the research answer on costs reports the measurement, not just the lesson', () => {
  const src = readFileSync('v2/knowledge.js', 'utf8');
  const i = src.indexOf("id: 'spread'");
  if (i < 0) return 'the cost answer is gone';
  const block = src.slice(i, src.indexOf("id: 'drawdown'"));
  if (!/S\.costAudit/.test(block)) return 'the cost answer does not read the cost audit';
  // It must degrade to the general lesson rather than printing a blank or a
  // stand-in number when the audit has not been published.
  if (!/\bp \?/.test(block)) return 'no fallback when the audit is absent — it would render an empty answer';
  if (/91\.6|0\.032|0\.0027/.test(block)) return 'a measured figure is hard-coded instead of read from the data';
  return true;
});



t('the deploy stamps scripts and styles but never the manifest or icons', () => {
  const sh = readFileSync('tools/deploy.sh', 'utf8');
  if (!/\?v=/.test(sh)) return 'deploy.sh no longer stamps asset urls at all';
  // The manifest key is part of the installed app's identity. Rewriting it per
  // deploy invites iOS to treat the home-screen app as a different app, and an
  // unkeyed manifest link has already killed it once.
  if (!/\(\\\.\(\?:js\|css\)\)/.test(sh) && !/js\|css/.test(sh))
    return 'the stamp is not restricted to .js and .css';
  // Restore must be byte-exact, not a rewrite to a guessed literal.
  if (/\.replace\('\?v=' \+ build, '\?v=8'\)/.test(sh))
    return 'the restore rewrites every key to a literal 8, which flattens the manifest key';
  if (!/cp "\$f"|mv "\$b" "\$f"/.test(sh)) return 'the originals are not copied aside and moved back';
  // And the committed html must keep a real manifest key, never a build id.
  for (const f of ['index.html', 'v2/index.html']) {
    if (!existsSync(f)) continue;
    const m = readFileSync(f, 'utf8').match(/manifest\.json\?v=([A-Za-z0-9._-]+)/);
    if (m && /^\d{8}-\d{6}-/.test(m[1]))
      return `${f} has a build id as its manifest key — the stamp was committed`;
  }
  return true;
});



t('a card refresh does not close folds or interrupt typing', () => {
  const src = readFileSync('v2/base.js', 'utf8');
  const i = src.indexOf('function renderCards()');
  const body = src.slice(i, src.indexOf('\nfunction card(s)', i));
  // cycle() rewrites the cards every two minutes. Without these two guards a
  // fold slams shut under the finger and a half-typed balance is what gets saved.
  if (!/activeElement/.test(body)) return 'nothing checks whether a field is focused before rewriting the cards';
  if (!/INPUT\|TEXTAREA\|SELECT/.test(body)) return 'the focus check does not look for an editable field';
  if (!/data-fold/.test(body)) return 'open folds are not captured before the rewrite';
  if (!/d\.open = true/.test(body)) return 'folds are captured but never reopened';
  if (!/addEventListener\('toggle'/.test(body)) return 'a fold toggled between renders would not be remembered';
  // Every fold rendered INTO a card needs a stable key, or restoring picks the
  // wrong one. Only the functions that build a card count — the folds in the
  // Tested and Ledger panels live outside #cards and are never rewritten by
  // this path, so requiring a key there would be noise.
  const fnBody = (name) => {
    const a = src.indexOf(`function ${name}(`);
    if (a < 0) return '';
    const b = src.indexOf('\nfunction ', a + 1);
    return src.slice(a, b < 0 ? src.length : b);
  };
  const cardSrc = ['card', 'moneyBlock', 'trackerBlock'].map(fnBody).join('\n');
  const folds = (cardSrc.match(/<details[^>]*class="fold[^>]*>/g) || []);
  const keyed = folds.filter(f => /data-fold=/.test(f));
  if (!folds.length) return 'no folds found in the card renderers — the check is looking in the wrong place';
  if (keyed.length !== folds.length)
    return `${folds.length - keyed.length} of ${folds.length} card folds have no data-fold key`;
  return true;
});



t('the site can account for what it is currently doing, from live state', () => {
  const src = readFileSync('v2/knowledge.js', 'utf8');
  const i = src.indexOf("id: 'status'");
  if (i < 0) return 'there is no answer describing what the site is up to';
  const block = src.slice(i, src.indexOf("id: '", i + 20));
  // It must read the live files, not recite a fixed description that goes stale.
  for (const k of ['latestSignals', 'learningBrain', 'costAudit'])
    if (!new RegExp(`S\\.${k}`).test(block)) return `the status answer never reads S.${k}`;
  // Hard-coded measurements would drift from the data silently.
  if (/\b91\.6\b|\b0\.032\b|\b0\.0027\b|\b[0-9]{3,} published\b/.test(block))
    return 'a measured figure is hard-coded into the status answer instead of read from the data';
  // It must still state its limits — a self-description that only lists
  // capabilities is marketing, not an account.
  if (!/will not/i.test(block)) return 'the status answer never says what it refuses to do';
  if (!/do not know/i.test(block)) return 'the status answer never says what it cannot see';
  // And it must not claim an edge the interval does not support.
  // Same correction as the shared honesty test: the status answer is REQUIRED to
  // say nothing is guaranteed, so only an unnegated claim counts.
  for (const claim of block.matchAll(/\b(guarantee[ds]?|will win|proven edge)\b/gi)) {
    if (/\b(not|never|no|rather than)\b[^.]{0,60}$/i.test(block.slice(Math.max(0, claim.index - 70), claim.index))) continue;
    return `the status answer overclaims: "${block.slice(Math.max(0, claim.index - 40), claim.index + 25).trim()}"`;
  }
  return true;
});



t('the record Research quotes is the same book the tabs count', () => {
  const src = readFileSync('v2/knowledge.js', 'utf8');
  const base = readFileSync('v2/base.js', 'utf8');
  const i = src.indexOf("id: 'status'");
  if (i < 0) return 'no status answer';
  const block = src.slice(i, src.indexOf("id: '", i + 20));
  // The History tab badge counts ledger.history. Research quoting
  // learningBrain.rawPublications instead printed 354 beside a tab showing 451,
  // which reads as one of them being broken. They measure different things, so
  // the answer must use the same book the tabs do and explain the other number.
  if (!/S\.ledger/.test(block)) return 'the status answer does not read the ledger the tabs count';
  if (!/history/.test(block)) return 'the status answer does not count the ledger history';
  if (!/tab-n-results[\s\S]{0,120}history\.length/.test(base))
    return 'the Results tab no longer counts ledger.history — the status answer would now disagree with it';
  // If both numbers appear, the difference must be explained, not left hanging.
  // The explanation has to sit WITH the smaller number, not merely somewhere in
  // the answer — the fallback branch happens to contain the same words, which
  // let a version through that showed both counts and explained neither.
  const rp = block.search(/brain\.rawPublications\)/);
  if (rp >= 0) {
    const near = block.slice(Math.max(0, rp - 400), rp + 700);
    if (!/not a disagreement/i.test(near) || !/expired/i.test(near))
      return 'both counts are shown but the difference is not explained beside them';
  }
  return true;
});



t('history shows when each signal started, ended and how long it ran', () => {
  const src = readFileSync('v2/base.js', 'utf8');
  const i = src.indexOf('function historyRow(x)');
  if (i < 0) return 'historyRow is gone';
  const row = src.slice(i, src.indexOf('\nfunction ', i + 10));
  // The whole point of the panel: both ends of the signal, on the face of it.
  if (!/firedAt/.test(row)) return 'the row never reads firedAt, so no start time is shown';
  if (!/resolvedAt/.test(row)) return 'the row never reads resolvedAt, so no end time is shown';
  if (!/histDur\(/.test(row)) return 'the row shows no duration';
  // The span is assembled above and interpolated, so check the summary pulls it
  // in AND that what it pulls in is built from both timestamps. Looking for the
  // class name inside the summary markup finds nothing, because it is not
  // written there literally — an earlier version of this check failed for that
  // reason rather than because the times were missing.
  const summary = row.slice(row.indexOf('<summary>'), row.indexOf('</summary>'));
  if (!/\$\{span\}/.test(summary)) return 'the start-to-end span is not placed on the summary row';
  const spanDef = row.slice(row.indexOf('const span ='), row.indexOf('const utc ='));
  if (!/h-span/.test(spanDef)) return 'the span is not the start-to-end element';
  if (!/started/.test(spanDef) || !/ended/.test(spanDef))
    return 'the span does not carry both the start and the end';
  // The result word must come from the published status. Deriving it from the
  // sign labelled all 187 expired signals WON or LOST, which hides the very
  // thing this panel is asked for.
  // The label comes from the shared classifier, which must itself read the
  // published status and know expired as its own outcome. Checking for the
  // literal text inside historyRow failed correct code once the decision moved
  // into one place that every renderer shares.
  if (!/rowOutcome\(x\)/.test(row)) return 'the row does not take its outcome from the shared classifier';
  const ro = src.slice(src.indexOf('function rowOutcome('), src.indexOf('function rowR('));
  if (!/x\.status/.test(ro)) return 'the result label ignores the published status';
  if (!/expired:\s*\{/.test(ro)) return 'expired is not a distinct outcome';
  if (!/unscaled:\s*\{/.test(ro)) return 'a signal the watcher refused to grade has no outcome of its own';
  return true;
});


/* The statuses the watcher can ASSIGN, read from its source — not the statuses
   that happen to be in today's data. Testing against the data is what let a
   fifth status ('unscaled', possible since August) reach production unhandled:
   the sample simply had not produced one yet. */
function watcherStatuses() {
  const w = readFileSync('tools/watch-setups.mjs', 'utf8') + readFileSync('shared/walk.mjs', 'utf8');
  const found = new Set();
  for (const m of w.matchAll(/status\s*[:=]\s*'([a-z]+)'/g)) found.add(m[1]);
  for (const m of w.matchAll(/(?:status:\s*|done\()[^,]*\?\s*'([a-z]+)'\s*:\s*'([a-z]+)'/g)) { found.add(m[1]); found.add(m[2]); }
  for (const m of w.matchAll(/done\('([a-z]+)'/g)) found.add(m[1]);
  return found;
}

t('every history outcome is accounted for, including ones the data has not produced yet', () => {
  const src = readFileSync('v2/base.js', 'utf8');
  const i = src.indexOf('function renderHistory()');
  const fn = src.slice(i, src.indexOf('\nfunction ', i + 10));
  if (!/stOf = \(x\) => rowOutcome\(x\)\.key/.test(fn)) return 'the counts do not use the same classifier as the rows';
  if (!/isUngraded/.test(fn)) return 'there is no category for signals that could not be graded';

  // Run the REAL classifier, lifted out of the page.
  const lift = (n) => { const k = src.indexOf(`function ${n}(`); if (k < 0) return null;
    const r = src.slice(k); return r.slice(0, r.indexOf('\n}\n') + 3); };
  const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);
  const rowOutcome = new Function('num', `${lift('rowOutcome')}; return rowOutcome;`)(num);

  // Every status the watcher can emit must land in a category the panel shows.
  const shown = new Set(['won', 'lost', 'expired', 'open']);
  for (const st of watcherStatuses()) {
    const k = rowOutcome({ status: st, resultR: st === 'open' ? null : 0.5 }).key;
    if (!shown.has(k) && !['unscaled', 'other'].includes(k))
      return `the watcher can emit "${st}" and the panel has nowhere to put it`;
  }
  // A graded status with no number must not be shown as a result.
  if (rowOutcome({ status: 'won', resultR: null }).graded) return 'a won row with no result is treated as graded';

  if (!existsSync('data/ledger.json')) return true;
  const L = JSON.parse(readFileSync('data/ledger.json', 'utf8'));
  if (!Array.isArray(L.history)) return true;
  const n = { won: 0, lost: 0, expired: 0, open: 0, ungraded: 0 };
  for (const r of L.history) { const k = rowOutcome(r).key; n[shown.has(k) ? k : 'ungraded']++; }
  const sum = n.won + n.lost + n.expired + n.open + n.ungraded;
  if (sum !== L.history.length) return `categories sum to ${sum} but the book holds ${L.history.length}`;
  // Only a GRADED signal must carry both ends. An ungraded one has no end — that
  // is what ungraded means — and requiring one failed correct data.
  const missing = L.history.filter((r) => rowOutcome(r).graded && (!r.firedAt || !r.resolvedAt)).length;
  if (missing) return `${missing} graded signals are missing a start or end time`;
  return true;
});



t('the audit that proves these tests actually guard something is kept', () => {
  /* 118 tests passed here for months while nothing checked that any of them
     FAILS when the fix it guards is removed. A test that passes either way is
     decoration. tools/regression-audit.sh reverts each fix in its own copy of
     the repo and reports any whose return nobody would notice — and it was
     proved by neutering this very test: the suite still said "118 passed"
     while the audit correctly reported UNGUARDED. */
  if (!existsSync('tools/regression-audit.sh')) return 'the regression audit is gone';
  const a = readFileSync('tools/regression-audit.sh', 'utf8');
  const cases = (a.match(/^try /gm) || []).length;
  if (cases < 5) return `only ${cases} audit case(s); it needs to cover the fixes that matter`;
  /* The hard-won properties, carried from Quorum's audit after it was rebuilt:
     a crash is not a guard, and a case that cannot apply is not a case. */
  if (!/A CRASH IS NOT A GUARD/.test(a)) return 'a crashing suite could count as a guard again';
  if (!/A CASE THAT CANNOT APPLY/.test(a)) return 'a stale case could pass quietly again';
  if (!/EVERY CASE RUNS IN ITS OWN COPY/.test(a)) return 'the audit could leave the tree mutated';
  if (!/INCONCLUSIVE/.test(a)) return 'a verdict-less run would not be reported';
  return true;
});

t('adverse movement is never rendered as if it were a gain', () => {
  const src = readFileSync('v2/base.js', 'utf8');
  // maeR is published as a POSITIVE magnitude of how far price went AGAINST the
  // position. Passing it through sign() printed "Worst it went +1.07R" on a
  // trade that lost a full R, which reads as profit.
  if (/sign\(mae\)/.test(src)) return 'mae is passed through sign(), which prefixes adverse movement with +';
  // And any threshold on it must be in the direction the data actually goes.
  const dead = src.match(/mae\s*[!=]=\s*null\s*&&\s*mae\s*<\s*-?[\d.]+/);
  if (dead) return `a condition on mae tests for a negative value, which this field never takes: "${dead[0]}"`;
  if (!existsSync('data/ledger.json')) return true;
  const L = JSON.parse(readFileSync('data/ledger.json', 'utf8'));
  const vals = (L.history || []).map(r => r.maeR).filter(v => typeof v === 'number');
  if (vals.length && vals.some(v => v < 0))
    return 'maeR now contains negative values — the display assumes a positive magnitude and must be revisited';
  return true;
});



t('the engine computes ATR the way the charts and the backtests do', () => {
  const src = readFileSync('functions/api/check-signals.js', 'utf8');
  const i = src.indexOf('function atr(highs, lows, closes');
  if (i < 0) return 'the engine has no atr()';
  const fn = src.slice(i, src.indexOf('\nfunction ', i + 10));
  // Wilder smoothing, not a rolling mean. A rolling mean is a real variant but
  // it is not what TradingView/MT5 call ATR, and it is not what any measurement
  // on this site uses — so the backtests would describe a different system.
  if (/sum -= tr\[i - p\]/.test(fn)) return 'ATR is a rolling mean of true range, not Wilder smoothing';
  if (!/out\[i - 1\] \* \(p - 1\) \+ tr\[i\]\) \/ p/.test(fn)) return 'ATR does not use Wilder smoothing';
  // And the measurement tools must agree with it, or the comparison is void.
  for (const tool of ['tools/cost-audit.mjs', 'tools/strategy-trials.mjs']) {
    if (!existsSync(tool)) continue;
    const t2 = readFileSync(tool, 'utf8');
    if (/function atr/i.test(t2) && !/\(out\[i-1\]\*\(p-1\)\+tr\)\/p|\(out\[i - 1\] \* \(p - 1\) \+ tr\)/.test(t2))
      return `${tool} does not use Wilder ATR, so it measures a different stop than the engine ships`;
  }
  return true;
});



t('the live watch window matches the test whose number the site publishes', () => {
  const live = readFileSync('shared/walk.mjs', 'utf8').match(/EXPIRY_HOURS\s*=\s*(\d+)/);
  if (!live) return 'shared/walk.mjs no longer declares EXPIRY_HOURS';
  if (!existsSync('tools/engine-sealed-test.mjs')) return 'skipped: sealed test missing';
  const sealed = readFileSync('tools/engine-sealed-test.mjs', 'utf8').match(/(?:MAX_)?HOLD\s*=\s*(\d+)/);
  if (!sealed) return 'the sealed test no longer declares a hold window';
  // The site prints the sealed test's result as "the engine itself, on data it
  // never saw". If the live watcher gives up sooner, that sentence describes a
  // system that is given more time than the one actually running.
  if (Number(live[1]) !== Number(sealed[1]))
    return `the watcher gives up at ${live[1]}h but the published sealed test allows ${sealed[1]}h`;
  return true;
});

t('the measured cost of the watch window is published, not just chosen', () => {
  if (!existsSync('data/hold-window-test.json')) return 'skipped: not built yet';
  const d = JSON.parse(readFileSync('data/hold-window-test.json', 'utf8'));
  if (!Array.isArray(d.grid) || d.grid.length < 5) return 'fewer than five windows were compared';
  if (!d.falsifierStatedBeforeRunning) return 'no falsifier stated';
  if (typeof d.signStable !== 'boolean') return 'sign stability across windows is not recorded';
  // The chosen window must be one that was actually measured, not invented.
  const live = Number(readFileSync('shared/walk.mjs', 'utf8').match(/EXPIRY_HOURS\s*=\s*(\d+)/)[1]);
  if (!d.grid.some(g => g.holdHours === live))
    return `the live window of ${live}h was never one of the windows measured`;
  // And a longer window must not be described as proven when the sign flipped.
  // Negation-aware, for the same reason the guarantee check is: the sentence
  // this test wants to see is "is NOT established as better", and matching the
  // bare phrase banned the very wording it is asking for.
  if (!d.signStable) {
    for (const m of (d.verdict || '').matchAll(/\b(proven|established as better|clearly better)\b/gi)) {
      const before = d.verdict.slice(Math.max(0, m.index - 60), m.index);
      if (!/\b(not|never|no|rather than)\b[^.]{0,50}$/i.test(before))
        return `the verdict claims the longer window is established although the sign flips: "${d.verdict.slice(Math.max(0, m.index - 35), m.index + 25).trim()}"`;
    }
  }
  return true;
});



t('you can close a signal, and it never contaminates the engine record', () => {
  const src = readFileSync('v2/base.js', 'utf8');
  if (!/data-close=/.test(src)) return 'no close control on the card';
  if (!/function closeSignal/.test(src)) return 'nothing implements closing';
  if (!/function reopenSignal/.test(src)) return 'closing cannot be undone';
  // The close button sits inside the card head, which opens the chart. Without
  // stopping propagation, closing a signal would also open its chart.
  const inst = src.slice(src.indexOf('function installClose'), src.indexOf('function installClose') + 1200);
  if (!/stopPropagation/.test(inst)) return 'closing would also trigger the card head (which opens the chart)';
  // Your decision must never be counted into the engine's won/lost/expired.
  const hist = src.slice(src.indexOf('function renderHistory'), src.indexOf('\nfunction myRow'));
  if (/isWin|isLoss|isExpired/.test(hist) && /closedBook\(\)\)\.length/.test(hist)) {
    if (/rows\.concat\(.*closedBook|\.\.\.Object\.values\(closedBook\(\)\)/.test(hist))
      return 'signals you closed are merged into the rows the engine is scored on';
  }
  const my = src.slice(src.indexOf('function myRow'), src.indexOf('function historyRow'));
  if (!/not the engine/i.test(my)) return 'a signal you closed is not distinguished from one the engine closed';
  // A missing live price must not be recorded as a break-even result.
  if (!/resultR: r == null \? null/.test(src)) return 'a close with no live price would record a stand-in result';
  // The "Closed by you" chip only exists while it has contents. A saved filter
  // pointing at it after the last one is reopened leaves an empty list with no
  // visible control to leave it.
  // The whole function, not a fixed window: a 900-character window failed the
  // day a comment was added above this guard, with the guard still in place.
  const rhAt = src.indexOf('function renderHistory');
  const rh = src.slice(rhAt, src.indexOf('\n}\n', rhAt) + 3);
  if (!/filter === 'mine' && !Object\.keys\(closedBook\(\)\)\.length/.test(rh))
    return 'reopening your last closed signal would strand the view on an empty filter';
  return true;
});

t('the chart keeps moving after a flick, and stops when touched', () => {
  const src = readFileSync('v2/chart.js', 'utf8');
  if (!/startFling/.test(src)) return 'the chart stops dead on release — no momentum';
  const f = src.slice(src.indexOf('const fling ='), src.indexOf('let lastCleanTap'));
  // Friction must not depend on frame rate, or the glide differs between devices.
  if (!/Math\.pow\(0\.9\d, dt \/ 16\.7\)/.test(src)) return 'friction is applied per frame, so it varies with refresh rate';
  // A new touch must cancel the glide or it fights the hand.
  if (!/addEventListener\('pointerdown', stopFling/.test(src)) return 'a new touch does not stop the glide';
  // And it must stop at the edges rather than grinding.
  if (!/stopFling\(\); chSavePref\(\); return;/.test(src)) return 'the glide does not stop when the view is clamped';
  // The bug this exists for: startFling called stopFling first, which zeroed
  // fling.v, so the threshold below it could never pass and no glide ever ran.
  const start = src.slice(src.indexOf('function startFling'), src.indexOf('Math.abs(fling.v) <'));
  if (/fling\.v\s*=\s*0/.test(start) || /\bstopFling\(\)/.test(start))
    return 'startFling erases its own velocity before testing it, so no glide can ever start';
  return true;
});



t('every price on the page can be copied, wherever it is drawn', () => {
  const src = readFileSync('v2/base.js', 'utf8');
  // The copy handler must match anything carrying data-copy. Scoping it to the
  // big level tiles meant the same number was copyable on the card and dead in
  // History, inside a fold, or in the tracker.
  const inst = src.slice(src.indexOf('function installCopy'), src.indexOf('function installCopy') + 900);
  if (/\.lvl\.copyable'\)/.test(inst)) return 'the copy handler still only matches the level tiles';
  if (!/closest\('\[data-copy\]'\)/.test(inst)) return 'the copy handler does not match every data-copy element';
  // And no level may be rendered as plain text any more.
  const leftover = src.match(/esc\(price\((?:x\.(?:entry|sl|tp[123])|tp[123]|st\.price)[^)]*\)\)/g);
  if (leftover) return `${leftover.length} level(s) still rendered without a copy target: ${leftover[0]}`;
  // A missing level must not render as a tappable value.
  const fn = src.slice(src.indexOf('function cp('), src.indexOf('function sigKey'));
  if (!/shown === '—'/.test(fn)) return 'cp() would make a missing level tappable';
  if (!/data-copy="\$\{esc\(shown\)\}"/.test(fn)) return 'cp() does not set the copied value';
  // The copied text must be the bare number — a currency mark or separator is
  // a rejected order.
  if (/toLocaleString|SYM\[/.test(fn)) return 'cp() formats the copied value, which would break an order ticket';
  return true;
});



t('a running signal says whether it is still worth entering', () => {
  const src = readFileSync('v2/base.js', 'utf8');
  const i = src.indexOf('function entryWindow');
  if (i < 0) return 'nothing tells you whether it is too late to enter';
  const fn = src.slice(i, src.indexOf('function entryChip'));
  // It must read the LIVE price, not the published entry, or it is just
  // restating the card.
  if (!/livePrice\(/.test(fn)) return 'the entry window ignores the live price';
  // The judgement must be the R available from here, which is arithmetic, not a
  // forecast of whether the level will be reached.
  if (!/rNow/.test(fn) || !/rOrig/.test(fn)) return 'it does not compare the reward from here with the reward at publication';
  // The two cases where there is nothing left to take must be handled.
  if (!/beyondStop/.test(fn)) return 'price already past the stop is not handled';
  if (!/travelled >= 1/.test(fn)) return 'price already past TP1 is not handled';
  // And it must not claim to know the outcome.
  if (/\b(will reach|will hit|guaranteed|sure)\b/i.test(fn)) return 'the entry window predicts the outcome';
  if (!/\$\{entryChip\(|g-ew/.test(src)) return 'the verdict is never shown on the card';
  return true;
});

t('the watcher remembers where it got to', () => {
  const src = readFileSync('tools/watch-setups.mjs', 'utf8');
  if (!/watchState/.test(src)) return 'the watcher keeps no record of its runs';
  if (!/writeFileSync\(STATE/.test(src)) return 'the run state is never written';
  if (!/lastBarAt/.test(src)) return 'per-pair progress is not recorded';
  if (existsSync('data/watch-state.json')) {
    const st = JSON.parse(readFileSync('data/watch-state.json', 'utf8'));
    if (!st.lastRunAt) return 'the written state has no lastRunAt';
    if (st.expiryHours == null) return 'the written state does not record the window in force';
  }
  return true;
});


/* ── BUG: histRow used `ended` and `dur` and never bound either. Every
   resolved row threw ReferenceError, so "Every signal, judged" — a real panel
   in the Ledger tab — rendered "This panel failed to draw" and had never once
   drawn. 119 tests passed over it, because not one of them CALLED a renderer:
   they all read the source as text. Reading source cannot catch an unbound
   name; only running the code can.

   So this runs them. Each row renderer is lifted out of v2/base.js and called
   through `new Function`, whose parameters are the only names in scope — any
   free identifier that is neither a parameter nor declared inside throws
   ReferenceError exactly as the browser did. Every row of the real published
   feed is passed through every renderer, so the won, lost, expired and open
   branches all execute. ─────────────────────────────────────────────────── */
t('every history row renderer actually runs, on every branch', () => {
  const v2 = readFileSync('v2/base.js', 'utf8');
  const lift = (n) => {
    const i = v2.indexOf(`function ${n}(`);
    if (i < 0) return null;
    const r = v2.slice(i);
    const end = r.indexOf('\n}\n');
    return end < 0 ? null : r.slice(0, end + 3);
  };

  // Faithful stand-ins for the small helpers, so the renderers themselves are
  // the only thing under test. cp() returns a string like the real one does.
  const esc = (x) => String(x ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);
  const sign = (n) => (n == null ? '' : n > 0 ? '+' : '');
  const ago = () => '2h ago';
  const price = (v) => (v == null ? '—' : String(v));
  const cp = (v) => (v == null ? '—' : `<span>${v}</span>`);
  const pick = (o, ...k) => { for (const x of k) { const v = x.split('.').reduce((a, b) => (a == null ? a : a[b]), o); if (v != null && v !== '') return v; } return null; };
  const r2 = (n) => (n == null ? null : Math.round(n * 100) / 100);
  const S = { cfg: { expand: false }, shadowTracker: null };

  const helpers = lift('histTime') + lift('histDur') + lift('rowOutcome') + lift('rowR') + lift('endedSentence') + lift('histKey');
  if (!helpers.includes('function histTime')) return 'histTime/histDur could not be lifted — the test cannot run';
  if (!helpers.includes('function rowOutcome')) return 'the shared outcome classifier could not be lifted';

  const feed = existsSync('data/shadow-tracker.json')
    ? (JSON.parse(readFileSync('data/shadow-tracker.json', 'utf8')).feed || []) : [];
  const ledger = existsSync('data/ledger.json')
    ? (JSON.parse(readFileSync('data/ledger.json', 'utf8')).history || []) : [];
  const rows = [...feed, ...ledger];
  if (!rows.length) return 'skipped: no published rows to render';

  // Every branch must be exercised, or a renderer could pass by never reaching
  // the line that throws.
  const seen = new Set(rows.map((r) => String(r.status || '').toLowerCase()));
  for (const need of ['won', 'lost', 'expired', 'open']) {
    if (!seen.has(need)) return `the sample never contains a ${need} row, so that branch is untested`;
  }
  // Any status the watcher CAN emit but today's data has not produced gets a
  // synthetic row built from a real one, so its branch runs before it ever
  // reaches a user. A real resolved row is copied so every other field is
  // genuine; only the status (and, for ungraded ones, the result) changes.
  const template = rows.find((r) => typeof r.resultR === 'number' && r.firedAt && r.resolvedAt);
  for (const st of watcherStatuses()) {
    if (seen.has(st) || !template) continue;
    const graded = ['won', 'lost', 'expired'].includes(st);
    rows.push({ ...template, status: st, resultR: graded ? template.resultR : null,
                resolvedAt: st === 'open' ? null : template.resolvedAt, _synthetic: true });
  }
  // And one the watcher does not know about at all, which must degrade, not throw.
  if (template) rows.push({ ...template, status: 'some-future-status', resultR: null, _synthetic: true });

  for (const name of ['myRow', 'historyRow', 'historyBody']) {
    const body = lift(name);
    if (!body) return `${name} could not be lifted from v2/base.js`;
    let fn;
    try {
      fn = new Function('esc', 'num', 'sign', 'ago', 'cp', 'price', 'pick', 'r2', 'S',
        `${helpers}\n${body}\n; return ${name};`)(esc, num, sign, ago, cp, price, pick, r2, S);
    } catch (e) { return `${name} could not be compiled: ${e.message}`; }
    for (const row of rows) {
      try {
        const out = fn(row);
        if (typeof out !== 'string' || !out.length) return `${name} returned no markup for a ${row.status} row`;
      } catch (e) {
        return `${name} threw on a ${row.status} row (${row.pair}): ${e.message}`;
      }
    }
  }
  return true;
});



t('History draws a page of the book, not the whole book, and builds detail on demand', () => {
  const src = readFileSync('v2/base.js', 'utf8');
  // Measured 11 Nov: drawing every row with its detail body made History
  // 66,821 nodes — 94% of the page — 2.8 MB rebuilt every two minutes.
  const page = Number((src.match(/const HIST_PAGE = (\d+)/) || [])[1]);
  if (!(page > 0 && page <= 200)) return 'there is no bounded page size for History';
  const rh = src.slice(src.indexOf('function renderHistory()'), src.indexOf('function renderHistory()') + 9000);
  if (!/shown\.slice\(0, limit\)\.map\(historyRow\)/.test(rh)) return 'History draws every row instead of a page';
  if (/shown\.map\(historyRow\)/.test(rh)) return 'History still draws the whole book somewhere';
  if (!/sig === S\._histSig/.test(rh)) return 'History rebuilds on every cycle even when nothing changed';
  if (!/openKeys/.test(rh)) return 'a rebuild would close every History row the reader had open';

  // RUN it on the real book and measure what it would draw.
  const lift = (n) => { const k = src.indexOf(`function ${n}(`); if (k < 0) return ''; const r = src.slice(k); return r.slice(0, r.indexOf('\n}\n') + 3); };
  const esc = (x) => String(x ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);
  const sign = (n) => (n == null ? '' : n > 0 ? '+' : '');
  const cp = (v) => (v == null ? '—' : `<span>${v}</span>`);
  const body = ['histTime', 'histDur', 'rowOutcome', 'rowR', 'endedSentence', 'histKey', 'historyRow'].map(lift).join('\n');
  const historyRow = new Function('esc', 'num', 'sign', 'cp', `${body}; return historyRow;`)(esc, num, sign, cp);
  if (!existsSync('data/ledger.json')) return true;
  const rows = (JSON.parse(readFileSync('data/ledger.json', 'utf8')).history || []);
  if (rows.length < page) return true;
  const drawn = rows.slice(0, page).map(historyRow).join('');
  if (/<dl/.test(drawn)) return 'the detail body is drawn up front — it must wait until the row is opened';
  const kb = drawn.length / 1024;
  // The whole book was 2,868 KB. A page of summaries must be a small fraction.
  if (kb > 120) return `a page of History is ${kb.toFixed(0)} KB — the summary rows have grown heavy`;
  if (!/data-hkey="/.test(drawn)) return 'rows carry no key, so an opened row cannot find its detail';

  // What the detail SAYS, not just that it renders. A signal the watcher
  // refused to grade has no ending — it must never be described as one.
  const bodyFn = new Function('esc', 'num', 'sign', 'cp',
    `${['histTime', 'histDur', 'rowOutcome', 'rowR', 'endedSentence', 'historyBody'].map(lift).join('\n')}; return historyBody;`)(esc, num, sign, cp);
  const tpl = rows.find((r) => typeof r.resultR === 'number' && r.firedAt && r.resolvedAt);
  if (tpl) {
    const ungraded = bodyFn({ ...tpl, status: 'unscaled', resultR: null, resolvedAt: null });
    if (/ran out of time/i.test(ungraded)) return 'an ungraded signal is described as having run out of time';
    if (!/not graded/i.test(ungraded)) return 'an ungraded signal is not described as ungraded';
    const expired = bodyFn({ ...tpl, status: 'expired' });
    if (!/ran out of time/i.test(expired)) return 'an expired signal no longer says it ran out of time';
  }
  return true;
});



/* ───── 11 Nov: four guards the mutation audit had been reporting as "guarded"
   only because it never restored its clone between cases. Once it did, all four
   passed with their fix undone. Each checked the spelling of the code rather
   than what it does; these RUN it. ───── */

t('every ATR in the repo is Wilder, measured by running it, not by reading it', () => {
  // Deterministic bars, so every run sees identical input.
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const bars = []; let px = 100;
  for (let i = 0; i < 400; i++) {
    const o = px, c = px * (1 + (rnd() - 0.5) * 0.02);
    bars.push({ t: i, o, h: Math.max(o, c) * (1 + rnd() * 0.006), l: Math.min(o, c) * (1 - rnd() * 0.006), c });
    px = c;
  }
  const ref = Array(bars.length).fill(null); { let sd = 0;
    for (let i = 1; i < bars.length; i++) {
      const tr = Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - bars[i-1].c), Math.abs(bars[i].l - bars[i-1].c));
      if (i <= 14) { sd += tr; if (i === 14) ref[i] = sd / 14; } else ref[i] = (ref[i-1] * 13 + tr) / 14;
    } }
  const liftAt = (src, at) => {
    const open = src.indexOf('{', src.indexOf(')', at)); let d = 0, i = open;
    for (; i < src.length; i++) { if (src[i] === '{') d++; else if (src[i] === '}') { d--; if (d === 0) break; } }
    return src.slice(at, i + 1);
  };
  // Deliberate exceptions, each with its reason. Anything else must be Wilder.
  const EXCLUDE = { atrSma: 'the deliberate rolling-mean arm of atr-method-test', atrControl: 'not an ATR' };
  const files = [...readdirSync('tools').filter((f) => f.endsWith('.mjs') && f !== 'regression-tests.mjs').map((f) => 'tools/' + f),
                 'functions/api/check-signals.js'];
  let checked = 0;
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    for (const m of src.matchAll(/function (atr\w*)\s*\(([^)]*)\)/g)) {
      const name = m[1]; if (EXCLUDE[name]) continue;
      const params = m[2].split(',').map((x) => x.trim().split('=')[0].trim());
      // Pull in any helper it calls from the same file (e.g. trueRange).
      let body = liftAt(src, m.index), fn = null;
      for (let tries = 0; tries < 4 && !fn; tries++) {
        try {
          const cand = new Function(`${body}; return ${name};`)();
          if (params[0] === 'highs') cand(bars.map((b) => b.h), bars.map((b) => b.l), bars.map((b) => b.c), 14);
          else if (params[1] === 'i') cand(bars, 100, 14); else cand(bars, 14);
          fn = cand;
        } catch (e) {
          const miss = (e.message.match(/^(\w+) is not defined/) || [])[1];
          // A helper may be a declaration or an arrow assigned to a const.
          const kf = miss ? src.search(new RegExp(`function ${miss}\\s*\\(`)) : -1;
          const ka = miss ? src.search(new RegExp(`const ${miss}\\s*=\\s*\\(`)) : -1;
          if (kf < 0 && ka < 0) return `${f} ${name} could not be run on its own: ${e.message}`;
          body = (kf >= 0 ? liftAt(src, kf) : liftAt(src, ka) + ';') + '\n' + body;
        }
      }
      if (!fn) return `${f} ${name} could not be run`;
      const at = [100, 250, 399];
      let got;
      if (params[0] === 'highs') { const r = fn(bars.map((b) => b.h), bars.map((b) => b.l), bars.map((b) => b.c), 14); got = at.map((i) => r[i]); }
      else if (params[1] === 'i') got = at.map((i) => fn(bars, i, 14));
      else { const r = fn(bars, 14); got = Array.isArray(r) ? at.map((i) => r[i]) : [null, null, r]; }
      if (!got.some((g) => g != null)) return `${f} ${name} returned nothing comparable`;
      for (let k = 0; k < at.length; k++) {
        if (got[k] == null) continue;
        const off = Math.abs(got[k] - ref[at[k]]) / ref[at[k]];
        if (off > 1e-9) return `${f} ${name} is not Wilder — ${(off * 100).toFixed(2)}% away at bar ${at[k]}`;
      }
      checked++;
    }
  }
  if (checked < 15) return `only ${checked} ATR implementations were found and run — the census is not seeing the repo`;
  return true;
});

t('adverse movement is described as adverse, measured by rendering it', () => {
  const src = readFileSync('v2/base.js', 'utf8');
  // maeR is a POSITIVE magnitude. Any comparison of it against zero or below
  // can never fire, whatever spelling it takes.
  const dead = src.match(/\bmae\s*<=?\s*(-[\d.]+|0(\.0+)?)\b/);
  if (dead) return `a comparison tests mae for being below zero, which it never is: "${dead[0]}"`;
  const lift = (n) => { const k = src.indexOf(`function ${n}(`); const r = src.slice(k); return r.slice(0, r.indexOf('\n}\n') + 3); };
  const esc = (x) => String(x ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);
  const sign = (n) => (n == null ? '' : n > 0 ? '+' : '');
  const cp = (v) => String(v);
  const body = new Function('esc', 'num', 'sign', 'cp',
    `${['histTime', 'histDur', 'rowOutcome', 'rowR', 'endedSentence', 'historyBody'].map(lift).join('\n')}; return historyBody;`)(esc, num, sign, cp);
  const row = { status: 'won', resultR: 1.2, tpReached: 2, maeR: 1.07, mfeR: 2.1, pair: 'GBP/USD',
    firedAt: '2026-11-01T10:00:00Z', resolvedAt: '2026-11-02T10:00:00Z', entry: 1, sl: 0.99, tp1: 1.01, tp2: 1.02, tp3: 1.03 };
  const out = body(row);
  if (/\+1\.07R/.test(out)) return 'adverse movement is printed with a plus sign, which reads as a gain';
  if (!/1\.07R at its worst/.test(out)) return 'adverse movement is not described as the worst point';
  if (!/not comfortable/.test(out)) return 'a win that first went 1.07R against the position is not called uncomfortable';
  return true;
});

t('the grade of a signal does not depend on when it is asked, and stale prices grade nothing', () => {
  const o = probe(`
    import { walk, EXPIRY_HOURS } from ${JSON.stringify(process.cwd() + '/shared/walk.mjs')};
    const H = 3600000, T0 = Date.parse('2026-11-02T00:30:00Z');
    const s = { direction: 'BUY', entry: 100, sl: 99, tp1: 101.2, tp2: 102, tp3: 103.5, firedAt: new Date(T0).toISOString() };
    const bar = (i, h, l, c) => ({ t: T0 - H / 2 + i * H, o: 100, h, l, c });
    const flat = (n, from = -5) => Array.from({ length: n }, (_, k) => bar(k + from, 100.4, 99.6, 100.3));
    const dead = T0 + EXPIRY_HOURS * H;
    // Quiet for ten days, then every target is hit on day 12.
    const late = [...flat(290), bar(290, 104, 100, 104), ...flat(400, 291)];
    const r = (x) => x && { st: x.status, tp: x.tpReached, R: x.resultR == null ? null : +x.resultR.toFixed(3), end: x.endedAt == null ? null : (x.endedAt - T0) / H };
    const upTo = (bars, now) => bars.filter((b) => b.t <= now);
    out({
      soon: r(walk(s, upTo(late, dead + H), dead + H)),
      months: r(walk(s, late, T0 + 690 * H)),
      stale: r(walk(s, flat(200), dead + 20 * H)),                     // feed died on day 8
      notBack: walk(s, flat(50, 3), T0 + 60 * H),                      // first bar is AFTER it fired
      both: r(walk(s, [...flat(8), bar(8, 104, 98, 100)], T0 + 10 * H)), // one bar spans stop and TP3
      tp1ThenEntry: r(walk(s, [...flat(8), bar(8, 101.3, 100.1, 101), bar(9, 101, 99.9, 100)], T0 + 11 * H)),
      full: r(walk(s, [...flat(8), bar(8, 104, 100.5, 104)], T0 + 10 * H)),
      running: r(walk(s, flat(20), T0 + 15 * H)),
    });`);
  if (o.error) return o.error;
  if (o.soon.st !== 'expired' || o.months.st !== 'expired') return `a target reached on day 12 was credited to a signal closed on day 10: ${JSON.stringify(o.months)}`;
  if (JSON.stringify(o.soon) !== JSON.stringify(o.months)) return `asked on day 10: ${JSON.stringify(o.soon)}; asked weeks later: ${JSON.stringify(o.months)}`;
  if (o.soon.end !== 240) return `it says the trade ended ${o.soon.end}h after it fired, not at the 240h limit`;
  if (o.stale.st !== 'open') return `with no price for days it still recorded "${o.stale.st}"`;
  if (o.notBack !== null) return 'it graded a signal although the prices start after the signal fired';
  if (o.both.st !== 'lost' || o.both.R !== -1) return `a bar touching both the stop and TP3 was graded ${o.both.st}`;
  if (o.tp1ThenEntry.st !== 'won' || o.tp1ThenEntry.R !== 0.4 || o.tp1ThenEntry.end !== 9.5) return `TP1 then back to entry graded ${JSON.stringify(o.tp1ThenEntry)}`;
  // CONTROLS: a clean run does win, and a live trade is still open.
  if (o.full.st !== 'won' || o.full.R !== 2.233) return `control failed: a full run graded ${JSON.stringify(o.full)}`;
  if (o.running.st !== 'open') return 'control failed: a running trade was closed';
  return true;
});

t('every market the engine publishes is graded by the record keeper', () => {
  // Nine of nineteen were not, from 28 Sep to 20 Dec 2026: 1,005 signals sat
  // "open" for ever. Runs the real tool on one signal per market, with prices
  // that stop every one of them out.
  const tmp = require_os(), dir = tmp.mkdtemp();
  const pairs = marketList(), fired = Date.now() - 30 * 3600000;
  const row = (pair) => ({ key: pair + '_BUY_x', pair, direction: 'BUY', entry: 100, sl: 99, tp1: 101.2, tp2: 102, tp3: 103.5, firedAt: new Date(fired).toISOString(), status: 'open' });
  tmp.write(`${dir}/data/open-setups.json`, JSON.stringify([...pairs, 'DOGE/USD'].map(row)));
  tmp.write(`${dir}/data/latest-signals.json`, JSON.stringify({ ts: fired, signals: [] }));
  tmp.write(`${dir}/fake.mjs`, `globalThis.fetch = async (u) => { const n = 24 * 12, now = Math.floor(Date.now() / 3600000) * 3600; const ts = Array.from({ length: n }, (_, i) => now - (n - 1 - i) * 3600);
    const c = ts.map((t) => (t > ${Math.floor(fired / 1000)} + 7200 ? 98.5 : 100)); return { ok: true, status: 200, json: async () => ({ chart: { result: [{ timestamp: ts, indicators: { quote: [{ open: c, high: c, low: c, close: c }] } }] } }) }; };`);
  let log;
  try { log = execSync(`node --import ${dir}/fake.mjs ${process.cwd()}/tools/watch-setups.mjs 2>&1`, { cwd: dir, encoding: 'utf8' }); } catch (e) { return `could not run: ${e.message.split('\n')[0]}`; }
  const book = JSON.parse(tmp.read(`${dir}/data/open-setups.json`));
  const stuck = book.filter((x) => x.status === 'open' && x.pair !== 'DOGE/USD').map((x) => x.pair);
  if (stuck.length) return `${stuck.length} published market(s) are never graded: ${stuck.join(', ')}`;
  if (book.some((x) => x.status === 'lost' && x.resultR !== -1)) return 'a signal stopped out was not graded -1R';
  // It ended when the MARKET ended it, not when this job ran a day later.
  const ended = Date.parse(book[0].resolvedAt);
  if (Date.now() - ended < 20 * 3600000) return `the ending is stamped ${book[0].resolvedAt}, which is when the job ran, not when the stop was hit`;
  // CONTROL: a market nobody can price is named in the log, not passed over.
  if (!/NOT GRADED: DOGE\/USD/.test(log)) return 'control failed: a market missing from the list was skipped in silence';
  // And nothing already in the real record has been orphaned by a market being dropped.
  if (existsSync('data/open-setups.json')) {
    const orphan = [...new Set(JSON.parse(readFileSync('data/open-setups.json', 'utf8')).filter((x) => x.status === 'open' && !pairs.includes(x.pair)).map((x) => x.pair))];
    if (orphan.length) return `the record holds open signals on ${orphan.join(', ')}, which is no longer in shared/markets.mjs, so they can never finish`;
  }
  const own = ['generate-signals', 'watch-setups', 'publish-ohlc'].filter((f) => /EURUSD=X/.test(readFileSync(`tools/${f}.mjs`, 'utf8')));
  return own.length ? `${own.join(', ')} went back to a private market list` : true;
});


t('every deploy stamps a different build id, measured by running the stamp twice', () => {
  const sh = readFileSync('tools/deploy.sh', 'utf8');
  const line = (sh.match(/^BUILD=.*$/m) || [])[0];
  if (!line) return 'deploy.sh no longer sets BUILD';
  // Without a fresh id the service worker bytes never change, and an installed
  // phone app keeps serving its old copy however often it is opened.
  const run = () => execSync(`${line.replace(/^BUILD=/, 'printf "%s" ')}`, { shell: '/bin/bash', encoding: 'utf8' }).trim();
  const a = run();
  execSync('sleep 1.1');
  const b = run();
  if (!a) return 'the build id came out empty';
  if (a === b) return `two deploys a second apart would both stamp "${a}" — the phone app would never update`;
  return true;
});

t('the exit search compares against the stop the engine actually ships', () => {
  const src = readFileSync('tools/exit-search.mjs', 'utf8');
  if (/r\.sl === 1\.5/.test(src)) return 'the "current" scheme is a hard-coded 1.5, not what the engine ships';
  if (!/check-signals\.js/.test(src) || !/SHIPPED_SL/.test(src)) return '"current" is not read from the engine';
  if (!/r\.sl === SHIPPED_SL/.test(src)) return 'the shipped stop is read but not used to pick the current scheme';
  return true;
});


/* ───── 16 Dec 2026: "it is not saying the truth". Four places the page said
   more than its evidence. Every test below RUNS the code, and each carries a
   control that must come out the other way — a test that cannot see the
   difference between the fix and the bug proves nothing. ───── */

const V2 = () => readFileSync('v2/base.js', 'utf8');
const liftFrom = (src, n) => {
  const k = src.indexOf(`function ${n}(`);
  if (k < 0) return null;
  const r = src.slice(k), e = r.indexOf('\n}\n');
  return e < 0 ? null : r.slice(0, e + 3);
};
const H = {
  esc: (x) => String(x ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
  num: (v) => (v == null || v === '' ? null : (isFinite(+v) ? +v : null)),
  sign: (n) => (n == null ? '' : n > 0 ? '+' : ''),
  pick: (o, ...k) => { for (const x of k) { const v = o == null ? null : o[x]; if (v != null && v !== '') return v; } return null; },
};

t('a card no tested strategy stands behind says UNPROVEN, with no grade and no ENTER', () => {
  const src = V2();
  const names = ['proofOf', 'entryWindow', 'glanceLine', 'card'];
  const bodies = names.map((n) => liftFrom(src, n));
  if (bodies.some((b) => !b)) return `could not lift ${names[bodies.findIndex((b) => !b)]} from v2/base.js`;
  const feed = existsSync('data/latest-signals.json') ? (JSON.parse(readFileSync('data/latest-signals.json', 'utf8')).signals || []) : [];
  const base = feed.find((x) => x.tier && x.confidence != null && x.entry != null && x.sl != null && x.tp1 != null)
    || { pair: 'EUR/USD', direction: 'BUY', entry: 1.1, sl: 1.09, tp1: 1.112, tp2: 1.12, tp3: 1.135, tier: 'extreme', confidence: 99 };
  const run = (S, sig) => {
    const make = new Function('esc', 'num', 'sign', 'pick', 'S', 'window', 'livePrice', 'price', 'ago', 'cp', 'sigKey',
      'trackerBlock', 'moneyBlock', `${bodies.join('\n')}; return card;`);
    // Live price sitting exactly on the published entry, so the entry window is
    // "open" — the state that used to print a green ENTER.
    const card = make(H.esc, H.num, H.sign, H.pick, S, {}, () => ({ price: +base.entry, at: Date.now() }),
      (v) => (v == null ? '—' : String(v)), () => 'now', (v) => String(v), () => 'k', () => '', () => '');
    return card(sig);
  };
  const real = existsSync('data/active-strategy.json') ? JSON.parse(readFileSync('data/active-strategy.json', 'utf8')) : { active: null, source: { hypotheses: 288 } };
  const tier = String(base.tier).toUpperCase();

  // Today: nothing has passed, so the card must say so and grade nothing.
  if (real.active) return 'skipped: a strategy is active, so the unproven case needs a synthetic file';
  const today = run({ activeStrategy: real }, base);
  if (!/UNPROVEN/.test(today)) return 'with no strategy active the card does not say UNPROVEN';
  if (new RegExp(`>${tier}<`).test(today)) return `the card still grades itself ${tier} with nothing proven`;
  if (/conf \d/.test(today)) return 'the card still shows a confidence score with nothing proven';
  if (/>ENTER</.test(today)) return 'the card still tells you to ENTER with nothing proven';
  if (!/NEAR ENTRY/.test(today)) return 'the entry timing vanished instead of being stated plainly';
  // A test file that failed to load is not a pass.
  if (!/UNPROVEN/.test(run({ activeStrategy: null }, base))) return 'a missing test file is treated as proof';
  // Active strategy, but this signal is not from it.
  const act = { active: { name: 'momentum-120 x above-200' }, source: { hypotheses: 288 } };
  if (!/UNPROVEN/.test(run({ activeStrategy: act }, { ...base, strategyName: 'something else' })))
    return 'a signal from a different rule borrows the tested strategy\'s proof';
  // CONTROL: a signal that IS from a passed strategy must lose the label, or
  // this test would pass on a card that says UNPROVEN unconditionally.
  const proven = run({ activeStrategy: act }, { ...base, strategyName: 'momentum-120 x above-200' });
  if (/UNPROVEN/.test(proven)) return 'control failed: a card from a passed strategy still says UNPROVEN';
  if (!/>ENTER</.test(proven)) return 'control failed: a proven card cannot say ENTER, so the test cannot see the difference';
  return true;
});

t('the Ledger verdict is judged on each move counted once, in the builder and on the page', () => {
  const page = liftFrom(V2(), 'ledgerVerdict');
  const tool = liftFrom(readFileSync('tools/build-ledger.mjs', 'utf8'), 'ledgerVerdict');
  if (!page) return 'the page has no ledgerVerdict';
  if (!tool) return 'tools/build-ledger.mjs has no ledgerVerdict';
  const P = new Function(`${page}; return ledgerVerdict;`)();
  const T = new Function(`${tool}; return ledgerVerdict;`)();
  // The 16 Dec book: per signal clear of zero, per move not.
  const flatter = { returns: { avgR: 0.1541, ci95: [0.088, 0.22] }, episodes: { count: 589, avgR: 0.0563, ci95: [-0.036, 0.149], inflation: 2.13 } };
  const up = { returns: { avgR: 0.3, ci95: [0.2, 0.4] }, episodes: { count: 300, avgR: 0.2, ci95: [0.05, 0.35], inflation: 2 } };
  const down = { returns: { avgR: -0.3, ci95: [-0.4, -0.2] }, episodes: { count: 300, avgR: -0.2, ci95: [-0.35, -0.05], inflation: 2 } };
  for (const [name, f] of [['page', P], ['builder', T]]) {
    const v = f(flatter);
    if (/positive and clear of zero/i.test(v)) return `the ${name} calls the book positive off the per-signal figure`;
    if (!/includes zero/.test(v)) return `the ${name} does not say the per-move interval includes zero`;
    if (!/0\.1541/.test(v)) return `the ${name} hides the per-signal figure instead of labelling it`;
    // CONTROLS: a real edge must be called one, and a real loss must be too.
    if (!/positive and clear of zero/i.test(f(up))) return `control failed: the ${name} cannot recognise a real edge`;
    if (!/has lost/.test(f(down))) return `control failed: the ${name} cannot recognise a real loss`;
  }
  for (const o of [flatter, up, down]) if (P(o) !== T(o)) return 'the page and the builder word the verdict differently';
  return true;
});

t('the Ledger tab draws its own verdict, so an old file cannot put the flattering one back', () => {
  if (!existsSync('data/ledger.json')) return 'skipped: no ledger';
  const src = V2();
  const L = JSON.parse(readFileSync('data/ledger.json', 'utf8'));
  L.verdict = 'Positive and clear of zero: PLANTED-OLD-VERDICT';
  const box = { innerHTML: '' };
  const fn = new Function('S', 'el', 'esc', 'num', 'sign', 'histTime', 'ago',
    `${liftFrom(src, 'ledgerVerdict')}\n${liftFrom(src, 'renderLedger')}; return renderLedger;`);
  const render = fn({ ledger: L }, () => box, H.esc, H.num, H.sign, () => 'now', () => '2h ago');
  try { render(); } catch (e) { return `renderLedger threw: ${e.message}`; }
  if (!box.innerHTML) return 'renderLedger drew nothing';
  if (/PLANTED-OLD-VERDICT/.test(box.innerHTML)) return 'the page prints the verdict stored in ledger.json';
  if (!/Counted once per real move/.test(box.innerHTML)) return 'the page does not show the once-per-move verdict';
  if (!/Average per real move/.test(box.innerHTML)) return 'the headline average is not the once-per-move one';
  return true;
});

t('History counts a move once however many times it was republished', () => {
  const src = V2();
  const fns = ['histKey', 'moveIndex', 'onceR'].map((n) => liftFrom(src, n));
  if (fns.some((b) => !b)) return 'moveIndex/onceR could not be lifted';
  const { moveIndex, onceR } = new Function(`${fns.join('\n')}; return { moveIndex, onceR };`)();
  // The ETH/USD sell of 13–14 Dec: three publications of one trade.
  const eth = [
    { pair: 'ETH/USD', direction: 'SELL', firedAt: '2026-12-13T22:52:00Z', resultR: 2.23 },
    { pair: 'ETH/USD', direction: 'SELL', firedAt: '2026-12-13T23:01:00Z', resultR: 2.23 },
    { pair: 'ETH/USD', direction: 'SELL', firedAt: '2026-12-14T10:35:00Z', resultR: 2.23 },
  ];
  const o = onceR(eth);
  if (o.moves !== 1) return `three publications of one move counted as ${o.moves} moves`;
  if (Math.abs(o.total - 2.23) > 1e-9) return `one +2.23R move summed to ${o.total.toFixed(2)}R`;
  if (Math.abs(o.repeatsCounted - 6.69) > 1e-9) return 'the repeats-counted figure is wrong, so the comparison shown is wrong';
  // CONTROLS: a genuinely separate move — a day later, or the other direction — is not merged.
  if (onceR([...eth, { pair: 'ETH/USD', direction: 'SELL', firedAt: '2026-12-15T12:00:00Z', resultR: -1 }]).moves !== 2)
    return 'control failed: a move a day later is merged into the old one';
  if (onceR([...eth, { pair: 'ETH/USD', direction: 'BUY', firedAt: '2026-12-13T23:00:00Z', resultR: -1 }]).moves !== 2)
    return 'control failed: a buy and a sell are merged into one move';
  const mi = moveIndex(eth);
  if (mi.get('ETH/USD|SELL|2026-12-13T22:52:00Z').first !== null) return 'the first publication is tagged as a repeat';
  if (!mi.get('ETH/USD|SELL|2026-12-14T10:35:00Z').first) return 'a republication is not tagged as a repeat';
  // On the real book, History's once-per-move total must equal the Ledger's,
  // because they use one rule on one book.
  if (existsSync('data/ledger.json')) {
    const L = JSON.parse(readFileSync('data/ledger.json', 'utf8'));
    const h = onceR(L.history || []);
    const ledgerTotal = L.episodes.avgR * L.episodes.count;
    if (h.moves !== L.episodes.count) return `History finds ${h.moves} moves, the Ledger ${L.episodes.count}`;
    if (Math.abs(h.total - ledgerTotal) > 0.1) return `History's once-per-move total ${h.total.toFixed(2)}R disagrees with the Ledger's ${ledgerTotal.toFixed(2)}R`;
  }
  return true;
});

t('History opens on everything, whatever was tapped last time', () => {
  if (!existsSync('data/ledger.json')) return 'skipped: no ledger';
  const src = V2();
  const L = JSON.parse(readFileSync('data/ledger.json', 'utf8'));
  const need = ['histTime', 'histDur', 'rowOutcome', 'rowR', 'endedSentence', 'histKey', 'historyRow', 'moveIndex', 'totalNote', 'onceR', 'renderHistory'];
  const bodies = need.map((n) => liftFrom(src, n));
  if (bodies.some((b) => !b)) return `could not lift ${need[bodies.findIndex((b) => !b)]}`;
  const box = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
  const draw = (S) => {
    const fn = new Function('S', 'el', 'esc', 'num', 'sign', 'cp', 'closedBook', 'myRow', 'window', 'HIST_PAGE',
      `${bodies.join('\n')}; return renderHistory;`);
    fn(S, () => box, H.esc, H.num, H.sign, (v) => String(v), () => ({}), () => '', {}, 60)();
    return box.innerHTML;
  };
  // A phone that last tapped "Won" has histFilter saved in its settings.
  const html = draw({ ledger: L, cfg: { histFilter: 'won' } });
  if (!/class="hf on" data-hfilter="all"/.test(html)) return 'a saved "Won" filter still opens History on wins only';
  if (/sum of every resolved result/.test(html)) return 'the total still claims to be every result';
  const once = new Function(`${['histKey', 'moveIndex', 'onceR'].map((n) => liftFrom(src, n)).join('\n')}; return onceR;`)()(L.history);
  const shown = once.total.toFixed(1);
  if (!html.includes(`${once.total > 0 ? '+' : ''}${shown}R`)) return `the Total is not the once-per-move ${shown}R`;
  // CONTROL: a filter chosen in this visit is honoured, so the test is not
  // passing on a page that ignores filters altogether.
  const won = draw({ ledger: L, cfg: {}, histFilter: 'won' });
  if (!/class="hf on win" data-hfilter="won"/.test(won)) return 'control failed: a filter tapped this visit is ignored';
  return true;
});


/* ───── 16 Dec 2026: the push door was open. /api/push-fire checked a key only
   `if (env.CRON_KEY && …)`, CRON_KEY was never set, so anyone could make every
   subscriber's phone show any text. These RUN the function and the sender. ───── */

t('push-fire refuses everyone until a key is configured, and only takes it from a header', () => {
  const script = `
    const m = await import(${JSON.stringify(process.cwd() + '/functions/api/push-fire.js')});
    let listed = 0;
    const kv = { list: async () => { listed++; return { keys: [] }; }, get: async () => null, delete: async () => {} };
    const call = async (env, headers = {}, url = 'https://x.test/api/push-fire') => {
      const r = await m.onRequest({ request: new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ title: 'planted' }) }), env: { TRADES_KV: kv, ...env } });
      return r.status;
    };
    const out = {
      noKey:     await call({}),
      cronOnly:  await call({ CRON_KEY: 'c' }, { 'x-cron-key': 'c' }),
      wrong:     await call({ PUSH_KEY: 'k' }, { 'x-push-key': 'nope' }),
      query:     await call({ PUSH_KEY: 'k' }, {}, 'https://x.test/api/push-fire?key=k'),
      listedBeforeControl: listed,
      right:     await call({ PUSH_KEY: 'k' }, { 'x-push-key': 'k' }),
      listedAfter: listed,
    };
    console.log(JSON.stringify(out));`;
  let o;
  const tmp = require_os();
  const f = `${tmp.mkdtemp()}/probe.mjs`;
  tmp.write(f, script);
  try { o = JSON.parse(execSync(`node ${f}`, { encoding: 'utf8' }).trim().split('\n').pop()); }
  catch (e) { return `could not run push-fire: ${e.message.split('\n')[0]}`; }
  if (o.noKey !== 503) return `with no key configured push-fire answered ${o.noKey}, not 503 — it is open`;
  if (o.cronOnly === 200) return 'CRON_KEY alone opens push-fire — setting it would also lock check-signals';
  if (o.wrong !== 401) return `a wrong key got ${o.wrong}, not 401`;
  if (o.query !== 401) return `a key in the URL got ${o.query} — keys in URLs end up in logs`;
  if (o.listedBeforeControl !== 0) return 'a refused request still read the subscriber list';
  // CONTROL: the right key must get through, or this test passes on a door that never opens.
  if (o.right !== 200 || o.listedAfter !== 1) return `control failed: the right key got ${o.right}`;
  return true;
});

t('a phone is told once about each setup, target and ending, and only by the clock', () => {
  const o = probe(`
    const H = 3600000, now = Date.now(), hour = Math.floor(now / H) * H;
    const b64 = (b) => Buffer.from(b).toString('base64url');
    const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const sub = { endpoint: 'https://push.test/abc', keys: { p256dh: b64(await crypto.subtle.exportKey('raw', kp.publicKey)), auth: b64(crypto.getRandomValues(new Uint8Array(16))) } };
    const store = new Map([['pushsub:1', JSON.stringify({ subscription: sub })]]);
    const kv = { get: async (k, t) => store.has(k) ? (t === 'json' ? JSON.parse(store.get(k)) : store.get(k)) : null, put: async (k, v) => { store.set(k, v); }, delete: async (k) => { store.delete(k); }, list: async ({ prefix }) => ({ keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }) };
    let moves = [], price = () => 100, pushes = 0, pushStatus = 201, yahoo = true;
    globalThis.fetch = async (u) => { u = String(u.url || u);
      if (u.startsWith('https://push.test')) { pushes++; return new Response('', { status: pushStatus }); }
      if (u.includes('open-now')) return Response.json({ ts: now, moves });
      if (!yahoo) return new Response('', { status: 500 });
      const ts = Array.from({ length: 24 * 14 }, (_, i) => (hour - (24 * 14 - 1 - i) * H) / 1000), c = ts.map((t) => price(t * 1000));
      return Response.json({ chart: { result: [{ timestamp: ts, indicators: { quote: [{ open: c, high: c, low: c, close: c }] } }] } }); };
    const { onRequest } = await import(${JSON.stringify(process.cwd() + '/functions/api/alerts.js')});
    const tick = async (key = 'ck', env = { CLOCK_KEY: 'ck' }) => { pushes = 0; const r = await onRequest({ request: new Request('https://x.test/api/alerts', { headers: key ? { 'x-clock-key': key } : {} }), env: { TRADES_KV: kv, ...env } }); const j = await r.json(); return { st: r.status, pushes, say: (j.events || []).map((e) => e.title) }; };
    const mv = (hoursAgo, x = {}) => ({ key: 'k' + hoursAgo, pair: 'EUR/USD', direction: 'BUY', entry: 100, sl: 99, tp1: 101.2, tp2: 102, tp3: 103.5, firedAt: new Date(now - hoursAgo * H).toISOString(), status: 'open', ...x });
    const R = {};
    moves = [mv(0.2)];
    R.noKey = await tick(null); R.wrong = await tick('x'); R.unset = await tick('ck', {});
    pushStatus = 500; R.failed = await tick(); pushStatus = 201;
    R.fresh = await tick(); R.again = await tick();
    // Same trade, now published 10 hours ago as far as the bars are concerned.
    store.set('alerts-v1', JSON.stringify({ k10: { tp: 0, end: null } })); moves = [mv(10)];
    price = (t) => (t >= hour ? 101.3 : 100.2); R.tp1 = await tick(); R.tp1Again = await tick();
    yahoo = false; R.noPrices = await tick(); yahoo = true;
    price = (t) => (t >= hour ? 99.9 : t >= hour - H ? 101.3 : 100.2); R.back = await tick(); R.backAgain = await tick();
    store.set('alerts-v1', JSON.stringify({ k10: { tp: 0, end: null } }));
    price = (t) => (t >= hour ? 98 : 100.2); R.stop = await tick();
    // Stopped out six hours ago, nobody told: too old to buzz a phone about.
    store.set('alerts-v1', JSON.stringify({ k10: { tp: 0, end: null } }));
    price = (t) => (t >= hour - 6 * H ? 98 : 100.2); R.old = await tick();
    out(R);`);
  if (o.error) return o.error;
  if (o.noKey.st !== 401 || o.wrong.st !== 401 || o.unset.st !== 503) return `without the clock's key it answered ${o.noKey.st}/${o.wrong.st}/${o.unset.st}`;
  if (o.noKey.pushes + o.wrong.pushes + o.unset.pushes) return 'a stranger made a phone buzz';
  if (o.failed.pushes !== 1 || o.fresh.pushes !== 1) return 'an alert that failed to send was not tried again';
  if (o.fresh.say[0] !== 'EUR/USD BUY · unproven') return `a new setup is announced as "${o.fresh.say[0]}", without saying it is unproven`;
  if (o.again.pushes || o.tp1Again.pushes || o.backAgain.pushes) return 'the same thing was announced twice';
  if (o.tp1.say.join() !== 'EUR/USD BUY · TP1 reached') return `TP1 was announced as "${o.tp1.say}"`;
  if (o.noPrices.pushes) return 'with no prices it still announced something';
  if (o.back.say.join() !== 'EUR/USD BUY · finished after TP1') return `back to entry after TP1 was announced as "${o.back.say}"`;
  if (o.stop.say.join() !== 'EUR/USD BUY · stopped out') return `a stop was announced as "${o.stop.say}"`;
  if (o.old.pushes) return 'a stop from six hours ago was announced as news';
  return true;
});

t('an open page does not repeat an alert the phone already gets', () => {
  const body = 'async ' + liftFrom(V2(), 'maybeAlert');
  const o = probe(`
    const mk = (subscribed) => { const shown = []; const N = function (title) { shown.push(title); }; N.permission = 'granted';
      const S = { cfg: { alerts: true }, alertsPrimed: true, latestSignals: { signals: [{ pair: 'EUR/USD', direction: 'BUY', entry: 1.1, sl: 1.09, tp1: 1.112 }] } };
      const f = new Function('S', 'Notification', 'window', 'READ', 'loadSeen', 'saveSeen', 'signalKey', 'pick', 'num', 'price', 'proofOf', 'pushStatus', ${JSON.stringify(body)} + '; return maybeAlert;')(S, N, {}, { r1: () => 1.2, conf: () => 99 }, () => new Set(), () => {}, () => 'k', (o, k) => o[k], (v) => v, (v) => String(v), () => ({ proven: false }), async () => ({ subscribed }));
      return f().then(() => shown); };
    out({ push: await mk(true), noPush: await mk(false) });`);
  if (o.error) return o.error;
  if (o.push.length) return 'a phone with alerts on is told twice while the page is open';
  if (o.noPush.length !== 1) return 'control failed: without push the page itself never alerts';
  if (!/unproven/.test(o.noPush[0])) return `the page announces an unproven setup as "${o.noPush[0]}"`;
  return true;
});


t('a heartbeat posted in one data centre can be read from any other', () => {
  // The Cache API is per data centre, so a beat kept there was invisible to a
  // reader anywhere else. This runs the endpoint with NO Cache API at all (as a
  // different city would see it): only shared storage can pass.
  const script = `
    const m = await import(${JSON.stringify(process.cwd() + '/functions/api/cron-heartbeat.js')});
    const store = new Map();
    const kv = { get: async (k, t) => store.has(k) ? (t === 'json' ? JSON.parse(store.get(k)) : store.get(k)) : null,
                 put: async (k, v) => { store.set(k, v); } };
    globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
    const raw = (method, body, key, env = { TRADES_KV: kv, CLOCK_KEY: 'ck' }) => m.onRequest({ request: new Request('https://x.test/api/cron-heartbeat', { method, headers: { 'content-type': 'application/json', ...(key ? { 'x-clock-key': key } : {}) }, body: body && JSON.stringify(body) }), env });
    const call = async (method, body, key = 'ck') => (await raw(method, body, key)).json();
    const before = await call('GET');
    const beat = { ts: Date.now(), source: 'forexsight-clock', results: [{ path: '/api/check-signals', status: 200 }] };
    const forged = (await raw('POST', { ...beat, source: 'stranger' }, null)).status;
    const wrongKey = (await raw('POST', { ...beat, source: 'stranger' }, 'guess')).status;
    const unset = (await raw('POST', { ...beat, source: 'stranger' }, 'ck', { TRADES_KV: kv })).status;
    const afterForged = await call('GET');
    await call('POST', { ...beat, ts: Date.now() - 60e3 });
    await call('POST', beat);
    const after = await call('GET');
    console.log(JSON.stringify({ before, after, forged, wrongKey, unset, afterForged }));`;
  const tmp = require_os();
  const f = `${tmp.mkdtemp()}/hb.mjs`;
  tmp.write(f, script);
  let o;
  try { o = JSON.parse(execSync(`node ${f}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n').pop()); }
  catch (e) { return `could not run cron-heartbeat: ${e.message.split('\n')[0]}`; }
  // CONTROL: before any beat it must NOT claim the clock is running.
  if (o.before.isFresh || o.before.lastFired) return 'it reported a heartbeat before any was sent';
  if (!o.after.lastFired) return 'a posted heartbeat could not be read back from another data centre';
  if (!o.after.isFresh) return 'a beat from moments ago was reported as stale';
  if ((o.after.history || []).length !== 2) return `history kept ${(o.after.history || []).length} beats, not 2`;
  if (o.after.source !== 'forexsight-clock') return 'the beat lost its source';
  // Nobody but the clock can make a stopped engine look alive.
  if (o.forged !== 401 || o.wrongKey !== 401) return `an unsigned or wrongly signed beat got ${o.forged}/${o.wrongKey}, not 401`;
  if (o.unset !== 503) return `with no CLOCK_KEY configured a beat got ${o.unset}, not 503 — it is open`;
  if (o.afterForged.lastFired) return 'a refused beat was still stored';
  return true;
});

t('the page says when markets were last scanned, and never shows a late scan as live', () => {
  const src = V2();
  const b = liftFrom(src, 'engineLine');
  if (!b) return 'engineLine is missing from v2/base.js';
  const consts = (src.match(/^const SCAN_LATE_MIN[^\n]+/m) || [''])[0];
  const engineLine = new Function('ago', 'num', `${consts}\n${b}; return engineLine;`)((ts) => `${Math.round((Date.now() - ts) / 60000)}m ago`, H.num);
  const now = Date.now();
  const at = (m) => ({ lastFired: new Date(now - m * 60000).toISOString() });
  const s = (scan, hb) => engineLine(scan == null ? null : now - scan * 60000, hb, now);
  // CONTROL: both on time reads live, and gives both times.
  const good = s(12, at(3));
  if (good.state !== 'live' || !/scanned 12m ago/.test(good.text) || !/checked 3m ago/.test(good.text)) return `on time it reads "${good.text}"`;
  // The one that matters: the clock is punctual while the signal list is hours old.
  if (s(190, at(3)).state !== 'stale' || !/190m ago, which is late/.test(s(190, at(3)).text)) return `a scan three hours old reads "${s(190, at(3)).text}"`;
  if (s(900, at(3)).state !== 'dead') return 'a scan fifteen hours old is not shown as stopped';
  if (s(12, at(90)).state === 'live' || !/late/.test(s(12, at(90)).text)) return 'a late clock is shown as live';
  if (s(null, at(3)).state !== 'dead') return 'an unreadable list is not shown as a fault';
  for (const bad of [null, undefined, {}, { lastFired: 'garbage' }])
    if (s(12, bad).state === 'live' || !/no heartbeat/.test(s(12, bad).text)) return `an unreadable heartbeat (${JSON.stringify(bad)}) is not shown as "no heartbeat"`;
  // And the line must actually be drawn.
  if (!/id="engine-line"/.test(readFileSync('v2/index.html', 'utf8'))) return 'the engine line has no place on the page';
  if (!/engineLine\(ts, S\.engine, Date\.now\(\)\)/.test(src)) return 'nothing draws the engine line';
  return true;
});


t('the front page and v2/index.html carry the same markup', () => {
  // "/" serves index.html, a copy of v2/index.html plus the app's manifest and
  // icon links. On 16 Dec the engine line was added to v2 only and never
  // reached the screen. Any other difference is drift.
  const norm = (f) => readFileSync(f, 'utf8')
    .replace(/\?v=[A-Za-z0-9._-]+/g, '')
    .split('\n')
    .filter((l) => !/<link rel="(manifest|icon|apple-touch-icon)"/.test(l))
    .join('\n');
  const a = norm('index.html').split('\n'), b = norm('v2/index.html').split('\n');
  for (let i = 0; i < Math.max(a.length, b.length); i++)
    if (a[i] !== b[i]) return `they differ at line ${i + 1}: "${(a[i] || '').trim().slice(0, 60)}" vs "${(b[i] || '').trim().slice(0, 60)}"`;
  return true;
});


/* ───── 16 Dec 2026, Stage 2: a crash must not lose signals, and a bad feed
   must never replace a good one. These run the real gate in a real git repo. ───── */

t('the feed gate refuses a broken, older, or empty-because-failed feed, and keeps a true empty one', () => {
  const tmp = require_os();
  const dir = tmp.mkdtemp();
  const good = (ts, n = 2, extra = {}) => ({ ts, source: 'offline-generator', scanned: 20, faults: 0,
    signals: Array.from({ length: n }, (_, i) => ({ pair: ['EUR/USD', 'GBP/USD', 'AUD/USD'][i], direction: 'BUY', entry: 1.1, sl: 1.09, tp1: 1.112, tp2: 1.12, tp3: 1.135 })), ...extra });
  const sh = (c) => execSync(c, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  tmp.write(`${dir}/tools/feed-gate.mjs`, readFileSync('tools/feed-gate.mjs', 'utf8'));
  tmp.write(`${dir}/tools/validate-signals.mjs`, readFileSync('tools/validate-signals.mjs', 'utf8'));
  const T0 = 1797400000000;
  tmp.write(`${dir}/data/latest-signals.json`, JSON.stringify(good(T0)));
  sh('git init -q && git -c user.email=t@t -c user.name=t add -A && git -c user.email=t@t -c user.name=t commit -qm base');
  const run = (feedText) => { tmp.write(`${dir}/data/latest-signals.json`, feedText); const out = sh('node tools/feed-gate.mjs 2>&1'); return { out, kept: tmp.read(`${dir}/data/latest-signals.json`) === feedText }; };
  const cases = [
    ['torn JSON', '{"ts": 17974', false],
    ['untradeable signal (stop = entry)', JSON.stringify({ ...good(T0 + 1e6), signals: [{ pair: 'EUR/USD', direction: 'BUY', entry: 1.1, sl: 1.1, tp1: 1.2, tp2: 1.3, tp3: 1.4 }] }), false],
    ['older than the committed feed', JSON.stringify(good(T0 - 1e6)), false],
    ['empty because most instruments failed', JSON.stringify(good(T0 + 1e6, 0, { faults: 15 })), false],
    ['empty from a feed that does not say it scanned', JSON.stringify({ ts: T0 + 1e6, signals: [] }), false],
    // CONTROLS — these must be KEPT, or the gate is just blocking everything.
    ['newer valid feed', JSON.stringify(good(T0 + 1e6, 3)), true],
    ['empty because nothing qualifies (scan ran)', JSON.stringify(good(T0 + 2e6, 0)), true],
    ['empty live feed, weekend', JSON.stringify({ ts: T0 + 3e6, signals: [], scannerStatus: { state: 'weekend' } }), true],
  ];
  for (const [name, text, shouldKeep] of cases) {
    sh(`git checkout -q -- data/latest-signals.json`);
    const r = run(text);
    if (r.kept !== shouldKeep) return `${name}: the gate ${r.kept ? 'KEPT' : 'REFUSED'} it — ${r.out.trim().split('\n').pop()}`;
    if (!shouldKeep && tmp.read(`${dir}/data/latest-signals.json`) !== JSON.stringify(good(T0))) return `${name}: refused, but the committed feed was not put back`;
  }
  return true;
});

t('a save that fails leaves the old file whole, and a save keeps a .bak', () => {
  const tmp = require_os();
  const dir = tmp.mkdtemp();
  const f = `${dir}/feed.json`;
  const script = `
    import { writeJsonAtomic } from ${JSON.stringify(process.cwd() + '/tools/_atomic.mjs')};
    import { readFileSync, existsSync, readdirSync } from 'fs';
    writeJsonAtomic(${JSON.stringify(f)}, { v: 1 });
    writeJsonAtomic(${JSON.stringify(f)}, { v: 2 });
    const a = { v: 3 }; a.self = a;              // cannot be serialised
    let threw = false; try { writeJsonAtomic(${JSON.stringify(f)}, a); } catch { threw = true; }
    console.log(JSON.stringify({ now: JSON.parse(readFileSync(${JSON.stringify(f)}, 'utf8')), bak: JSON.parse(readFileSync(${JSON.stringify(f + '.bak')}, 'utf8')), threw, left: readdirSync(${JSON.stringify(dir)}).filter(x => x.includes('.tmp-')).length }));`;
  const sf = `${tmp.mkdtemp()}/atomic.mjs`;
  tmp.write(sf, script);
  let o;
  try { o = JSON.parse(execSync(`node ${sf}`, { encoding: 'utf8' }).trim()); } catch (e) { return `could not run: ${e.message.split('\n')[0]}`; }
  if (!o.threw) return 'a value that cannot be saved did not raise an error';
  if (o.now.v !== 2) return `after a failed save the file holds ${JSON.stringify(o.now)}, not the last good save`;
  if (o.bak.v !== 1) return 'the .bak is not the previous good copy';
  if (o.left) return 'a failed save left a temporary file behind';
  // CONTROL: the feed writers must actually use it.
  for (const t of ['tools/generate-signals.mjs'])
    if (!/writeJsonAtomic\(/.test(readFileSync(t, 'utf8')) || /writeFileSync\([^)]*latest-signals|writeFileSync\(FILE/.test(readFileSync(t, 'utf8'))) return `${t} still writes the feed directly`;
  if (!/scanned:/.test(readFileSync('tools/generate-signals.mjs', 'utf8'))) return 'the generator does not say how many instruments it scanned, so an empty feed cannot be judged';
  return true;
});

t('a crashed research step does not stop the save, and the gate runs before it', () => {
  for (const [wf, step] of [['.github/workflows/watch-offset.yml', 'Commit if changed'], ['.github/workflows/mirror-signals.yml', 'Commit + push if changed']]) {
    const y = readFileSync(wf, 'utf8');
    const i = y.indexOf(`- name: ${step}`);
    if (i < 0) return `${wf}: no "${step}" step`;
    const next = y.indexOf('\n      - name:', i + 10);
    const body = y.slice(i, next < 0 ? undefined : next);
    if (!/\n\s+if: \$\{\{ !cancelled\(\) \}\}/.test(body)) return `${wf}: "${step}" is skipped whenever any earlier step fails, so fresh signals are lost`;
    const g = body.indexOf('node tools/feed-gate.mjs'), a = body.indexOf('git add data/');
    if (g < 0 || a < 0 || g > a) return `${wf}: the feed gate does not run before the save`;
  }
  return true;
});


t('the clock restarts a late engine job, never a running one, and does nothing without a token', () => {
  const script = `
    import { needsDispatch, restartLateJobs } from ${JSON.stringify(process.cwd() + '/engine-clock/dispatch.js')};
    const now = Date.parse('2026-12-16T20:00:00Z');
    const run = (minAgo, status = 'completed') => ({ status, created_at: new Date(now - minAgo * 60000).toISOString() });
    const calls = [];
    const fakeFetch = (latest) => async (url, opt = {}) => { calls.push((opt.method || 'GET') + ' ' + url.replace(/.*workflows\\//, '')); return url.endsWith('/dispatches') ? { status: 204, ok: true } : { ok: true, status: 200, json: async () => ({ workflow_runs: latest ? [latest] : [] }) }; };
    const o = {
      fresh: needsDispatch(run(10), now, 35).go,
      late: needsDispatch(run(90), now, 35).go,
      running: needsDispatch(run(90, 'in_progress'), now, 35).go,
      queued: needsDispatch(run(500, 'queued'), now, 35).go,
      none: needsDispatch(null, now, 35).go,
    };
    calls.length = 0; o.noToken = await restartLateJobs('', now, fakeFetch(run(500))); o.noTokenCalls = calls.length;
    calls.length = 0; await restartLateJobs('t', now, fakeFetch(run(500))); o.lateCalls = calls.slice();
    calls.length = 0; await restartLateJobs('t', now, fakeFetch(run(500, 'in_progress'))); o.runningCalls = calls.slice();
    console.log(JSON.stringify(o));`;
  const tmp = require_os();
  const f = `${tmp.mkdtemp()}/disp.mjs`;
  tmp.write(f, script);
  let o;
  try { o = JSON.parse(execSync(`node ${f}`, { encoding: 'utf8' }).trim()); } catch (e) { return `could not run: ${e.message.split('\n')[0]}`; }
  if (o.fresh) return 'a job that ran 10 minutes ago was restarted';
  if (o.running || o.queued) return 'a job already running or queued was started again';
  if (!o.late || !o.none) return 'a job 90 minutes late (or never run) was not restarted';
  if (o.noTokenCalls !== 0) return 'with no token it still called GitHub';
  if (o.runningCalls.some((c) => c.startsWith('POST'))) return 'it dispatched while a run was in progress';
  // CONTROL: with a token and a late job it really does start one of each.
  if (o.lateCalls.filter((c) => c.startsWith('POST')).length !== 2) return `a late job with a token was not dispatched: ${o.lateCalls.join(', ')}`;
  return true;
});


t('there is one signal list: nothing else produces, replaces or competes with it', () => {
  // 1. Both site addresses serve the published list, whatever the old KV holds.
  const o = probe(`
    const pub = { ts: Date.now() - 3e6, count: 1, signals: [{ pair: 'SOL/USD', direction: 'BUY' }] }, old = { ts: Date.now() - 3e8, count: 2, signals: [{ pair: 'OLD' }, { pair: 'OLD' }] };
    let gh = pub; const asked = [];
    globalThis.fetch = async (u) => { u = String(u.url || u); asked.push(u); if (u.includes('raw.github')) return gh ? Response.json(gh) : new Response('', { status: 429 }); return Response.json(old); };
    const run = async (f) => (await (await import(${JSON.stringify(process.cwd())} + '/functions/api/' + f)).onRequest({ request: new Request('https://x.test/api/y'), env: { TRADES_KV: { get: async () => JSON.stringify({ ts: Date.now(), signals: [{ pair: 'SECOND-ENGINE' }] }), put: async () => { throw new Error('wrote to KV'); } } }, waitUntil() { throw new Error('started background work'); } })).json();
    const a = await run('latest-signals.js'), b = await run('check-signals.js');
    gh = { ts: Date.now(), count: 0, signals: [] }; const empty = await run('latest-signals.js');
    gh = null; const down = await run('latest-signals.js');
    out({ a: a.signals.map((x) => x.pair), b: b.signals.map((x) => x.pair), empty: empty.signals.length, down: down.signals.length, other: asked.filter((u) => !/data\\/latest-signals\\.json/.test(u)) });`);
  if (o.error) return o.error;
  if (o.a.join() !== 'SOL/USD' || o.b.join() !== 'SOL/USD') return `the two addresses disagree with the published list: ${o.a} / ${o.b}`;
  if (o.other.length) return `serving the list also fetched ${o.other[0]}`;
  if (o.empty !== 0) return 'a newer, truthfully empty list lost to an older one with signals';
  if (o.down !== 2) return 'control failed: with GitHub unreachable the deployed copy was not used';
  // 2. The page picks the newest, and never asks an engine itself.
  const src = V2(), pickNewest = new Function(`${liftFrom(src, 'newestOf')}; return newestOf;`)();
  const L = (ts, n, from) => ({ src: from, j: { ts, signals: Array(n).fill({}) } });
  if (pickNewest([L(100, 10, 'deploy'), L(900, 0, 'mirror')]).src !== 'mirror') return 'the page shows days-old signals when the engine has truthfully found none';
  if (pickNewest([L(900, 3, 'deploy'), L(100, 10, 'mirror')]).src !== 'deploy') return 'control failed: the page did not take the newest copy';
  if (/check-signals\?|\/api\/latest-signals/.test(codeOnly(src))) return 'the page fetches signals from a second place';
  // 3. Both jobs run the one engine and copy from nowhere; the phone worker only relays pushes.
  for (const f of ['mirror-signals.yml', 'watch-offset.yml']) {
    const y = readFileSync(`.github/workflows/${f}`, 'utf8');
    if (!/node tools\/generate-signals\.mjs/.test(y)) return `${f} does not run the engine`;
    if (/pages\.dev|curl /.test(y)) return `${f} copies something from a website again`;
  }
  if (/fetch\('\/api\//.test(readFileSync('service-worker.js', 'utf8'))) return 'the phone worker looks for signals on its own';
  return true;
});

t('the clock notices when the alert address is missing, not only when it errors', () => {
  const o = probe(`
    let page = false, beat = null, key = null;
    globalThis.fetch = async (u, init = {}) => { u = String(u);
      if (u.endsWith('/api/cron-heartbeat')) { beat = JSON.parse(init.body); return Response.json({ ok: true }); }
      key = init.headers && init.headers['x-clock-key'];
      return page ? new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }) : Response.json({ ok: true }); };
    const clock = (await import(${JSON.stringify(process.cwd() + '/engine-clock/index.js')})).default;
    const run = async () => { const w = []; await clock.scheduled({}, { TARGET_BASE: 'https://x.test', CLOCK_KEY: 'ck' }, { waitUntil: (p) => w.push(p) }); await Promise.all(w); return beat.results; };
    console.log = ((log) => (...a) => { if (String(a[0]).startsWith('@@')) log(...a); })(console.log);
    const good = await run(); page = true; out({ good, gone: await run(), key });`);
  if (o.error) return o.error;
  if (o.key !== 'ck') return 'the clock does not send its key, so every alert check would be refused';
  // CONTROL first: a real answer is healthy.
  if (o.good.length !== 1 || o.good[0].status !== 200 || !o.good[0].ok) return `control failed: a real answer was recorded as ${JSON.stringify(o.good)}`;
  if (o.gone[0].status === 200 || o.gone[0].ok) return 'the home page, served in place of a missing address, is recorded as a healthy alert check';
  return true;
});

t('a market that is simply closed is not counted as a fault', () => {
  const o = probe(`
    const { marketShut } = await import(${JSON.stringify(process.cwd() + '/shared/markets.mjs')});
    const at = (p, t) => marketShut(p, Date.parse(t));
    out({ ndxMorning: at('NAS100', '2026-12-22T10:51:00Z'), ndxOpen: at('NAS100', '2026-12-22T15:00:00Z'), ndxSummerOpen: at('NAS100', '2026-07-14T13:45:00Z'),
      ndxXmas: at('NAS100', '2026-12-25T15:00:00Z'), fxSat: at('EUR/USD', '2026-12-19T12:00:00Z'), fxSunEve: at('EUR/USD', '2026-12-20T23:00:00Z'),
      fxSunDay: at('EUR/USD', '2026-12-20T21:30:00Z'), fxTue: at('EUR/USD', '2026-12-22T10:51:00Z'), btcSat: at('BTC/USD', '2026-12-19T12:00:00Z') });`);
  if (o.error) return o.error;
  if (!o.ndxMorning) return 'the Nasdaq before the New York open is not seen as closed, so it is reported as a fault every morning';
  if (!o.ndxXmas) return 'a US market holiday is not seen as closed';
  if (!o.fxSat || !o.fxSunDay) return 'currencies at the weekend are not seen as closed';
  // CONTROLS: open markets are open, in winter and in summer time.
  for (const k of ['ndxOpen', 'ndxSummerOpen', 'fxSunEve', 'fxTue', 'btcSat']) if (o[k]) return `control failed: ${k} is called "${o[k]}" while it trades`;
  const g = readFileSync('tools/generate-signals.mjs', 'utf8');
  if (!/const shut = marketShut\(pair\)/.test(g)) return 'the scan does not ask the opening hours before calling a market broken';
  return true;
});

t('the daily history is judged fresh by the prices in it, not by the file date', () => {
  const tmp = require_os(), dir = tmp.mkdtemp(), D = 86400000, now = Date.parse('2026-12-22T10:51:00Z');
  const bars = (lastDay) => JSON.stringify(Array.from({ length: 5 }, (_, i) => ({ t: Date.parse(lastDay + 'T00:00:00Z') - (4 - i) * D, o: 1, h: 1, l: 1, c: 1 })));
  tmp.write(`${dir}/old.json`, bars('2026-12-20'));      // stops on Sunday
  tmp.write(`${dir}/new.json`, bars('2026-12-21'));
  tmp.write(`${dir}/fri.json`, bars('2026-12-18'));
  const o = probe(`
    const { needsFetch, lastFinishedDay, barDay } = await import(${JSON.stringify(process.cwd() + '/tools/fetch-deep-history.mjs')});
    const { utimesSync } = await import('fs');
    const d = ${JSON.stringify(dir)}, now = ${now};
    const ago = (f, h) => { const t = (now - h * 3600000) / 1000; utimesSync(d + f, t, t); };
    ago('/old.json', 7); ago('/new.json', 7); ago('/fri.json', 7);   // saved this morning, as a cache restore leaves them
    const r = { stale: needsFetch(d + '/old.json', 'EUR/USD', now), fresh: needsFetch(d + '/new.json', 'EUR/USD', now),
      monday: needsFetch(d + '/fri.json', 'EUR/USD', Date.parse('2026-12-21T10:00:00Z')), sunCrypto: lastFinishedDay('BTC/USD', Date.parse('2026-12-21T10:00:00Z')),
      gold: barDay(Date.parse('2026-12-21T05:00:00Z')), fxSummer: barDay(Date.parse('2026-07-13T23:00:00Z')), ndx: barDay(Date.parse('2026-12-21T14:30:00Z')) };
    ago('/old.json', 1); r.retrySoon = needsFetch(d + '/old.json', 'EUR/USD', now);
    out(r);`);
  if (o.error) return o.error;
  if (!o.stale) return 'a copy whose prices stop two days ago was called fresh because the file is new';
  if (o.retrySoon) return 'a copy fetched an hour ago that is still behind (a holiday) is fetched again at once, on every run';
  if (o.monday) return 'on Monday, prices through Friday were called stale (currencies do not trade at the weekend)';
  if (o.sunCrypto !== '2026-12-20') return 'crypto, which trades on Sunday, is not expected to have Sunday prices';
  if (o.gold !== '2026-12-21' || o.fxSummer !== '2026-07-14' || o.ndx !== '2026-12-21') return `daily bars are put on the wrong day: ${o.gold} ${o.fxSummer} ${o.ndx}`;
  if (o.fresh) return 'control failed: a copy holding the last finished day was fetched again';
  if (/'EURUSD=X'/.test(readFileSync('tools/fetch-deep-history.mjs', 'utf8'))) return 'the daily history keeps its own market list again';
  return true;
});

t('every study of the record reads the whole record, and counts a move the same way', () => {
  for (const f of ['build-brain', 'self-evaluate', 'learn-from-losses', 'build-ledger']) {
    const src = readFileSync(`tools/${f}.mjs`, 'utf8');
    if (!/readRecord\(\)/.test(src)) return `tools/${f}.mjs does not read the whole record`;
    if (/readFileSync\('data\/open-setups\.json'/.test(src)) return `tools/${f}.mjs reads only the newest 400 signals`;
  }
  // Run the real builders on a small record split across the book and the archive.
  const tmp = require_os(), dir = tmp.mkdtemp(), H = 3600000, T0 = Date.parse('2026-11-02T00:00:00Z');
  const row = (i, h, R, where) => ({ key: `k${i}`, pair: i % 2 ? 'EUR/USD' : 'GBP/USD', direction: 'BUY', firedAt: new Date(T0 + h * H).toISOString(), status: R > 0 ? 'won' : 'lost', resultR: R, comboKey: 'a', strategies: 3, namedStrategies: ['x'] });
  const rows = []; for (let i = 0; i < 60; i++) rows.push(row(i, i * 8, i % 3 ? 1.2 : -1));   // a signal every 8 h, alternating markets
  tmp.write(`${dir}/data/signal-archive.json`, JSON.stringify(rows.slice(0, 40)));
  tmp.write(`${dir}/data/open-setups.json`, JSON.stringify(rows.slice(40)));
  try { for (const f of ['build-ledger', 'build-brain']) execSync(`node ${process.cwd()}/tools/${f}.mjs`, { cwd: dir, stdio: 'ignore' }); } catch (e) { return `a builder failed: ${e.message.split('\n')[0]}`; }
  const L = JSON.parse(tmp.read(`${dir}/data/ledger.json`)), B = JSON.parse(tmp.read(`${dir}/data/learning-brain.json`));
  if (B.rawPublications !== 60) return `the brain read ${B.rawPublications} of 60 signals (the archive was left out)`;
  if (B.totalSamples !== L.episodes.count) return `the brain counts ${B.totalSamples} moves, the Ledger ${L.episodes.count}, on the same signals`;
  // Same market every 16 h is a new move each time (>12 h), so 60 signals are 60 moves.
  if (L.episodes.count !== 60) return `control failed: ${L.episodes.count} moves where every signal is its own move`;
  if (B.measures.firstOfEpisode.samples !== 60) return `"first of each move" measured ${B.measures.firstOfEpisode.samples} rows instead of one per move`;
  return true;
});

t('a slice that clears zero by luck is never called proven', () => {
  const o = probe(`
    process.chdir(${JSON.stringify(require_os().mkdtemp())});
    const fs = await import('fs'); fs.mkdirSync('data'); fs.writeFileSync('data/open-setups.json', '[]');
    const { sliceVerdict } = await import(${JSON.stringify(process.cwd() + '/tools/build-brain.mjs')});
    out({ luck: sliceVerdict(2, 37), many: sliceVerdict(12, 37), none: sliceVerdict(0, 37) });`);
  if (o.error) return o.error;
  if (!/none of them is evidence/.test(o.luck)) return `2 of 37 clearing zero (about what luck gives) reads: "${o.luck}"`;
  if (/proven\.|shows? a positive edge/.test(o.luck.replace('None is proven.', ''))) return 'a lucky slice is described as an edge';
  // CONTROL: far more than luck is reported as worth testing, and still not proven.
  if (!/worth testing/.test(o.many) || !/None is proven/.test(o.many)) return `control failed: 12 of 37 reads "${o.many}"`;
  if (existsSync('data/learning-brain.json')) {
    const b = JSON.parse(readFileSync('data/learning-brain.json', 'utf8'));
    const all = { ...(b.byCombo || {}), ...(b.byPair || {}), ...(b.byStrategy || {}) };
    if (Object.values(all).some((v) => v && v.proven === true)) return 'the published brain marks a slice proven';
  }
  return true;
});

t('the Research answer says which numbers could be luck, from the numbers', () => {
  const f = new Function(`${liftFrom(readFileSync('v2/knowledge.js', 'utf8'), 'kbZeroLine')}; return kbZeroLine;`)();
  const all0 = f([['every published signal', { ci: [-0.04, 0.1] }], ['collapsed to episodes', { ci: [-0.05, 0.09] }]]);
  const mixed = f([['every published signal', { ci: [0.043, 0.138] }], ['collapsed to episodes', { ci: [-0.045, 0.092] }]]);
  if (!/^Every interval above includes zero/.test(all0)) return 'control failed: when all include zero it does not say so';
  if (/^Every interval/.test(mixed)) return 'it says every interval includes zero when one does not';
  if (!/collapsed to episodes includes zero/.test(mixed) || !/too narrow/.test(mixed)) return `a mixed result reads "${mixed}"`;
  return true;
});

t('the month-by-month view tells won, lost and luck apart, one move counted once', () => {
  const src = V2();
  const f = new Function(`${['histKey', 'moveIndex', 'monthStats'].map((n) => liftFrom(src, n)).join('\n')}; return monthStats;`)();
  const H = 3600000, at = (d, h = 0) => new Date(Date.parse(d) + h * H).toISOString();
  const rows = [];
  // October: 40 separate moves (a day apart), all small losers -> lost.
  for (let i = 0; i < 40; i++) rows.push({ pair: 'EUR/USD', direction: 'BUY', firedAt: at('2026-10-01T00:00:00Z', i * 18), resultR: -0.5 + (i % 2) * 0.1 });
  // November: 40 moves that win -> won. Each published 3 times within 12 h: must count once.
  for (let i = 0; i < 40; i++) for (let k = 0; k < 3; k++) rows.push({ pair: 'GBP/USD', direction: 'SELL', firedAt: at('2026-11-01T00:00:00Z', i * 18 + k * 2), resultR: 0.6 + (i % 2) * 0.1 });
  // December: 40 coin flips -> could be luck. Plus one still open, which counts for nothing.
  for (let i = 0; i < 40; i++) rows.push({ pair: 'USD/JPY', direction: 'BUY', firedAt: at('2026-12-01T00:00:00Z', i * 13), resultR: i % 2 ? 1.2 : -1 });
  rows.push({ pair: 'XAU/USD', direction: 'SELL', firedAt: at('2026-12-21T00:00:00Z'), resultR: null, status: 'open' });
  const st = f(rows, Date.parse('2026-12-22T12:00:00Z'));
  const m = Object.fromEntries(st.months.map((x) => [x.month, x]));
  if (!m['2026-10'] || m['2026-10'].call !== 'lost') return `a month of steady losses reads "${m['2026-10'] && m['2026-10'].call}"`;
  if (!m['2026-11'] || m['2026-11'].n !== 40) return `November counted ${m['2026-11'] && m['2026-11'].n} trades: repeats of one move were counted separately`;
  if (m['2026-11'].call !== 'won') return 'a month of steady wins is not called won';
  if (m['2026-12'].call !== 'luck') return `coin flips read "${m['2026-12'].call}" instead of "could be luck"`;
  if (st.overall.n !== 120) return `overall counts ${st.overall.n} trades, not 120`;
  // From 22 Nov 12:00: the 40 December moves and the last 11 November ones.
  if (!st.last30 || st.last30.n !== 51) return `the last 30 days counted ${st.last30 && st.last30.n} trades, not 51`;
  // And it is drawn, in words, on the page.
  const r = liftFrom(src, 'renderMonths');
  if (!/could be luck/.test(r) || !/Last 30 days/.test(r) || !/Before spread and fees/.test(r)) return 'the month view does not say luck, the last 30 days, or that costs are not taken off';
  return true;
});

t('the modelled outcome simulates the ladder the record is graded by', () => {
  const eng = readFileSync('functions/api/check-signals.js', 'utf8');
  const body = liftFrom(eng, '_runMonteCarlo');
  if (!body) return '_runMonteCarlo could not be lifted';
  // The grader: stop to entry after TP1, and nothing more.
  const walk = readFileSync('shared/walk.mjs', 'utf8');
  if (!/if \(tp === 1\) stop = s\.entry;/.test(walk) || /tp === 2\)[^\n]*stop =/.test(walk)) return 'the grader no longer moves the stop to entry after TP1 only: re-check every description';
  // Run it on one fixed path, repeated for every run: up through TP1, up through
  // TP2, back down through entry. Two thirds are banked (1.2R and 2.0R a third
  // each = +1.07R) and the last third leaves at entry (0R): +1.07R in all.
  // Moving the stop to TP1 after TP2 would pay the last third 1.2R: +1.47R.
  // gauss() is Box-Muller; u = exp(-z²/2) with v ≈ 0 gives +z, v = .5 gives -z.
  const seq = [];
  for (const z of [1.3, 1.0, -1.0, -1.5]) seq.push(Math.exp(-(z * z) / 2), z < 0 ? 0.5 : 1e-12);
  let i = 0; const M = Object.create(Math); M.random = () => seq[i++ % seq.length];
  const f = new Function('Math', `${body}; return _runMonteCarlo;`)(M);
  // entry 1.000, stop .990 (1R = .010), TP1 1.012, TP2 1.020, TP3 1.035; sigma = atr × .85 = .010
  const out = f(1.0, 0.01, 0.012, 0.02, 0.035, 0.01 / 0.85, 'BUY', null);
  if (!out) return 'the simulation returned nothing';
  if (Math.abs(out.expectedR - 1.07) > 0.011) return `a path that reached TP2 and fell back to entry modelled ${out.expectedR}R, not +1.07R${Math.abs(out.expectedR - 1.47) < 0.02 ? ' (the stop was moved to TP1)' : ''}`;
  if (out.hitTp2Pct !== 100 || out.hitTp3Pct !== 0) return `the fixed path was not followed (TP2 ${out.hitTp2Pct}%, TP3 ${out.hitTp3Pct}%)`;
  if (/TP1 after TP2/.test(out.models)) return 'the simulation still describes itself as moving the stop to TP1';
  return true;
});

t('a phone that remembers an old tab opens the tab that now holds it', () => {
  const src = V2();
  const decl = (name) => { const m = src.match(new RegExp(`const ${name} = [^;]+;`)); return m ? m[0] : ''; };
  if (!decl('PANES') || !decl('OLD_TAB')) return 'PANES or OLD_TAB is missing';
  const mk = (attr, v) => ({ dataset: { [attr]: v }, cls: new Set(), classList: { toggle(c, on) { on ? this.o.cls.add(c) : this.o.cls.delete(c); } }, setAttribute() {} });
  const html = readFileSync('v2/index.html', 'utf8');
  const tabs = [...html.matchAll(/data-tab="([a-z]+)"/g)].map((m) => m[1]);
  const panes = [...html.matchAll(/data-pane="([a-z]+)"/g)].map((m) => m[1]);
  if (tabs.join() !== panes.join()) return `the tabs (${tabs}) and the panes (${panes}) do not match`;
  const P = panes.map((v) => { const o = mk('pane', v); o.classList.o = o; return o; });
  const T = tabs.map((v) => { const o = mk('tab', v); o.classList.o = o; return o; });
  const document = { querySelectorAll: (q) => (q === '.pane' ? P : T) };
  const run = new Function('document', 'S', `${decl('PANES')}\n${decl('OLD_TAB')}\n${liftFrom(src, 'applyTab')}; applyTab();`);
  const opened = (tab) => { run(document, { cfg: { tab } }); const on = P.filter((p) => p.cls.has('on')); return on.length === 1 ? on[0].dataset.pane : `${on.length} panes`; };
  for (const [old, now] of [['history', 'results'], ['ledger', 'results'], ['market', 'research'], ['tested', 'research'],
                            ['results', 'results'], ['calc', 'calc'], ['nonsense', 'signals'], [undefined, 'signals']])
    if (opened(old) !== now) return `a saved tab "${old}" opened ${opened(old)}, not ${now}`;
  return true;
});

t('the front of a card is plain: what to do, what it costs, and Details for the rest', () => {
  const src = V2(), c = liftFrom(src, 'card'), g = liftFrom(src, 'glanceLine');
  for (const gone of ['offline engine', 'full run ${', 'TP1 ${esc(r1.toFixed(2))}R</span>', 'The full working'])
    if (c.includes(gone)) return `the front of the card still carries "${gone}"`;
  if (!/<summary>Details<\/summary>/.test(c)) return 'there is no Details fold';
  if (!/This score has not predicted results/.test(c)) return 'the chart score is shown without saying it does not predict results';
  if (/Chart structure scored/.test(c)) return 'the bare chart score is back';
  if (!/still in time/.test(g) || !/the move has gone/.test(g)) return 'the timing label does not say what it means in words';
  // The card describes the rule the record grades by: entry after TP1, nothing more.
  if (/stop to TP1|moved to TP1|stop moves to TP1/.test(c + readFileSync('v2/knowledge.js', 'utf8') + readFileSync('v2/calc.js', 'utf8')))
    return 'a page still says the stop moves to TP1, which the record does not do';
  if (!/take a third off, move the stop to entry/.test(c)) return 'the card does not state the rule the record uses';
  return true;
});

t('the History total is not shown as a win while it could be luck', () => {
  const src = V2(), f = new Function(`${liftFrom(src, 'totalNote')}; return totalNote;`)();
  const unsure = f('all', { ci95: [-0.043, 0.095] }), none = f('all', null);
  if (!/could be luck/.test(unsure.text) || unsure.colour !== 'var(--text)') return 'a total whose range includes zero is drawn as a win';
  if (none.colour !== 'var(--text)') return 'with no range to check, the total is still drawn as a win';
  // CONTROLS: a record that clears zero keeps its colour; costs are always mentioned.
  const real = f('all', { ci95: [0.02, 0.1] });
  if (real.colour || /luck/.test(real.text)) return 'control failed: a proven total is called luck';
  if (![unsure, none, real, f('won', null)].every((x) => /Before spread and fees/.test(x.text))) return 'the total does not say it is before costs';
  if (!/luck\.colour \|\|/.test(src) || !/esc\(luck\.text\)/.test(src)) return 'nothing draws the note';
  return true;
});

t('health is green when scan and clock are on time, and says which one is late', () => {
  const o = probe(`
    const M = 60000; let scan = 20, beat = 5, st = 200;
    globalThis.fetch = async (u) => String(u.url || u).includes('raw.github') ? Response.json({ ts: Date.now() - scan * M, signals: [{}] }) : new Response('', { status: 404 });
    const env = { TRADES_KV: { list: async () => ({ keys: [{ name: 'pushsub:1' }] }), get: async () => beat == null ? null : ({ latest: { ts: Date.now() - beat * M, results: [{ path: '/api/alerts', status: st }] } }) } };
    const { onRequest } = await import(${JSON.stringify(process.cwd() + '/functions/api/health.js')});
    const run = async (a, b, c = 200) => { scan = a; beat = b; st = c; const j = await (await onRequest({ request: new Request('https://x.test/api/health'), env })).json(); return { s: j.status, scan: j.checks.signals.ok, clock: j.checks.clock.ok, subs: j.checks.pushSubscriptions.count }; };
    out({ good: await run(20, 5), between: await run(50, 14), lateScan: await run(200, 5), lateClock: await run(20, 45), noBeat: await run(20, null), failed: await run(20, 5, 502) });`);
  if (o.error) return o.error;
  // CONTROL first: on time is GREEN, including just before the next run is due.
  if (o.good.s !== 'GREEN' || o.between.s !== 'GREEN') return `on time it says ${o.good.s}/${o.between.s}`;
  if (o.good.subs !== 1) return 'the number of phones with alerts on is wrong';
  if (o.lateScan.s === 'GREEN' || o.lateScan.scan) return 'a scan over three hours old is called healthy';
  if (o.lateClock.clock || o.noBeat.clock) return 'a clock that missed two runs is called healthy';
  if (o.failed.clock) return 'a clock whose last alert check failed is called healthy';
  return true;
});

// Small sync helpers for tests that need a scratch directory or a local server.
import { mkdtempSync, mkdirSync, writeFileSync as _wfs } from 'fs';
import { tmpdir } from 'os';
import { spawn } from 'child_process';
// The one market list, read from its file.
function marketList() {
  const m = readFileSync('shared/markets.mjs', 'utf8').match(/export const MARKETS = \{([\s\S]*?)\};/);
  const pairs = m ? [...m[1].matchAll(/'([A-Z0-9]{2,6}(?:\/[A-Z]{3})?)'\s*:/g)].map((x) => x[1]) : [];
  if (pairs.length < 10) throw new Error(`only ${pairs.length} markets could be read from shared/markets.mjs`);
  return pairs;
}
// Runs a script in its own process; it reports by calling out(value) once.
function probe(code) {
  const tmp = require_os(), f = `${tmp.mkdtemp()}/probe.mjs`;
  tmp.write(f, `const out = (v) => console.log('@@' + JSON.stringify(v));\n${code}`);
  try {
    const line = execSync(`node ${f}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).split('\n').find((l) => l.startsWith('@@'));
    return line ? JSON.parse(line.slice(2)) : { error: 'the probe reported nothing' };
  } catch (e) { return { error: `could not run: ${String(e.stderr || e.message).split('\n').filter((l) => /Error|error/.test(l))[0] || e.message.split('\n')[0]}` }; }
}
function require_os() {
  const port = 40000 + Math.floor(Math.random() * 20000);
  return {
    port,
    mkdtemp: () => mkdtempSync(tmpdir() + '/fs-test-'),
    write: (f, txt) => { mkdirSync(f.slice(0, f.lastIndexOf('/')), { recursive: true }); _wfs(f, txt); },
    read: (f) => readFileSync(f, 'utf8'),
    spawnServer: (code) => spawn(process.execPath, ['-e', code], { stdio: 'ignore' }),
  };
}


console.log(`\n  ${pass} passed, ${fail} failed, ${skip} skipped\n`);
process.exit(fail ? 1 : 0);
