// The signal engine: strictAnalyze() reads one market's hourly bars and returns
// a setup or nothing. tools/generate-signals.mjs runs it over every market in
// shared/markets.mjs and publishes the result; the backtests replay the same
// function. Nothing here writes, sends, or talks to the network.

// ---------- Indicators (compact ports of the client logic) ----------
function ema(arr, p) {
  const out = Array(arr.length).fill(null);
  const k = 2 / (p + 1);
  let prev = null;
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] == null) continue;
    prev = (prev == null) ? arr[i] : arr[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}
function rsi(closes, p = 14) {
  const out = Array(closes.length).fill(null);
  let gain = 0, loss = 0;
  for (let i = 1; i <= p; i++) { const d = closes[i] - closes[i - 1]; if (d > 0) gain += d; else loss -= d; }
  gain /= p; loss /= p;
  out[p] = 100 - (100 / (1 + (loss === 0 ? 1e9 : gain / loss)));
  for (let i = p + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const g = d > 0 ? d : 0, l = d < 0 ? -d : 0;
    gain = (gain * (p - 1) + g) / p;
    loss = (loss * (p - 1) + l) / p;
    out[i] = 100 - (100 / (1 + (loss === 0 ? 1e9 : gain / loss)));
  }
  return out;
}
function macd(closes, f = 12, s = 26, sig = 9) {
  const ef = ema(closes, f), es = ema(closes, s);
  const line = ef.map((v, i) => v != null && es[i] != null ? v - es[i] : null);
  const signal = ema(line.map(v => v == null ? 0 : v), sig);
  const hist = line.map((v, i) => v != null && signal[i] != null ? v - signal[i] : null);
  return { line, signal, hist };
}
// ATR, Wilder's smoothing — the definition TradingView, MT4 and MT5 all use and
// the one every backtest on this site measures with.
//
// This was a plain rolling mean of true range (sum/p). That is a real variant,
// but it is not what "ATR" means on a chart the reader is comparing against, and
// it was not what any measurement here described. On a volatile snapshot the two
// diverge by about 20%; across 19 instruments and years of bars the average stop
// width differs by only 0.9%, and tools/atr-method-test.mjs found neither method
// better — the sign of the difference flips between train, validate and sealed.
//
// So this change is not expected to improve results and is not claimed to. It
// removes a discrepancy between what ships, what is measured, and what the chart
// the reader is looking at would say.
function atr(highs, lows, closes, p = 14) {
  const n = closes.length;
  const tr = [0];
  for (let i = 1; i < n; i++) {
    tr.push(Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1])));
  }
  const out = Array(n).fill(null);
  let seed = 0;
  for (let i = 1; i < n; i++) {
    if (i <= p) { seed += tr[i]; if (i === p) out[i] = seed / p; }
    else out[i] = (out[i - 1] * (p - 1) + tr[i]) / p;
  }
  return out;
}
function adx(highs, lows, closes, p = 14) {
  const len = closes.length;
  const tr = [0], pdm = [0], mdm = [0];
  for (let i = 1; i < len; i++) {
    const up = highs[i] - highs[i - 1], dn = lows[i - 1] - lows[i];
    pdm.push(up > dn && up > 0 ? up : 0);
    mdm.push(dn > up && dn > 0 ? dn : 0);
    tr.push(Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1])));
  }
  const smooth = (arr) => {
    const out = Array(arr.length).fill(null);
    let v = 0;
    for (let i = 1; i <= p; i++) v += arr[i] || 0;
    out[p] = v;
    for (let i = p + 1; i < arr.length; i++) { v = v - v / p + (arr[i] || 0); out[i] = v; }
    return out;
  };
  const trS = smooth(tr), pdmS = smooth(pdm), mdmS = smooth(mdm);
  const pdi = trS.map((v, i) => v ? 100 * pdmS[i] / v : null);
  const mdi = trS.map((v, i) => v ? 100 * mdmS[i] / v : null);
  const dx = pdi.map((v, i) => v != null && mdi[i] != null ? 100 * Math.abs(v - mdi[i]) / (v + mdi[i] || 1) : null);
  const adxVals = Array(len).fill(null);
  let acc = 0, count = 0;
  for (let i = p * 2; i < len; i++) {
    if (dx[i] == null) continue;
    if (count < p) { acc += dx[i]; count++; if (count === p) adxVals[i] = acc / p; }
    else adxVals[i] = (adxVals[i - 1] * (p - 1) + dx[i]) / p;
  }
  return { adx: adxVals };
}

// Pattern detectors — added to match more of the client's strategy gating
function detectEngulfing(ohlc) {
  const n = ohlc.length - 1;
  if (n < 1) return null;
  const c1 = ohlc[n - 1], c2 = ohlc[n];
  const body1 = Math.abs(c1.c - c1.o), body2 = Math.abs(c2.c - c2.o);
  if (c2.c > c2.o && c1.c < c1.o && c2.o <= c1.c && c2.c >= c1.o && body2 > body1 * 1.1) return 'bullish';
  if (c2.c < c2.o && c1.c > c1.o && c2.o >= c1.c && c2.c <= c1.o && body2 > body1 * 1.1) return 'bearish';
  return null;
}
function detectLiquiditySweep(ohlc) {
  const n = ohlc.length - 1;
  if (n < 22) return null;
  const win = ohlc.slice(n - 20, n);
  const swingHigh = Math.max(...win.map(b => b.h));
  const swingLow = Math.min(...win.map(b => b.l));
  const bar = ohlc[n];
  if (bar.l < swingLow && bar.c > swingLow) return 'bullish';
  if (bar.h > swingHigh && bar.c < swingHigh) return 'bearish';
  return null;
}
function detectTurtle(ohlc) {
  const n = ohlc.length - 1;
  if (n < 20) return null;
  const prior = ohlc.slice(n - 20, n);
  const high = Math.max(...prior.map(b => b.h));
  const low = Math.min(...prior.map(b => b.l));
  if (ohlc[n].c > high) return 'bullish';
  if (ohlc[n].c < low) return 'bearish';
  return null;
}

// v186 — REAL STRATEGY DETECTORS (ported from /api/diagnose).
// The old engulfing/sweep/turtle patterns alone produced strategies=0 on most
// signals, which killed the push pipeline (push requires strategies >= 2).
// These match the client-side strategy names so the server's `strategies`
// count is meaningful and aligned with client expectations.
function _momentumStrategy(ohlc, dir) {
  const n = ohlc.length - 1, c = ohlc.map(b => b.c);
  const e20 = ema(c, 20)[n], e50 = ema(c, 50)[n];
  if (!e20 || !e50) return false;
  if (dir === 'BUY' && e20 <= e50) return false;
  if (dir === 'SELL' && e20 >= e50) return false;
  const last3 = ohlc.slice(n - 2, n + 1);
  const inDir = last3.filter(b => (dir === 'BUY' && b.c > b.o) || (dir === 'SELL' && b.c < b.o)).length;
  if (inDir < 2) return false;
  const rN = rsi(c)[n];
  if (dir === 'BUY' && rN > 75) return false;
  if (dir === 'SELL' && rN < 25) return false;
  return true;
}
function _smcStrategy(ohlc, dir) {
  const n = ohlc.length - 1;
  if (n < 25) return false;
  const win = ohlc.slice(n - 25, n + 1);
  const rh = Math.max(...win.map(b => b.h)), rl = Math.min(...win.map(b => b.l));
  if (rh - rl <= 0) return false;
  const pos = (ohlc[n].c - rl) / (rh - rl);
  if (dir === 'BUY' && pos > 0.65) return false;
  if (dir === 'SELL' && pos < 0.35) return false;
  const recent = ohlc.slice(n - 20, n);
  if (dir === 'BUY') {
    const recentLow = Math.min(...recent.map(b => b.l));
    for (let i = Math.max(0, n - 8); i <= n; i++) if (ohlc[i].l <= recentLow * 1.0001) return true;
    return false;
  } else {
    const recentHigh = Math.max(...recent.map(b => b.h));
    for (let i = Math.max(0, n - 8); i <= n; i++) if (ohlc[i].h >= recentHigh * 0.9999) return true;
    return false;
  }
}
function _orbStrategy(ohlc, dir) {
  // v317 — Tighter ORB: require break within 2-8 hours of session open
  // (not just "any time after"), close outside range by ≥ 0.2× the range
  // (avoids marginal wicks), and confirm range wasn't chopped through
  // multiple times (real breakouts happen once, false ones oscillate).
  const n = ohlc.length - 1;
  let orIdx = -1;
  for (let i = n; i >= Math.max(0, n - 12); i--) {
    const h = new Date(ohlc[i].t).getUTCHours();
    if (h === 8 || h === 13 || h === 0) { orIdx = i; break; }
  }
  if (orIdx < 0) return false;
  const orh = ohlc[orIdx].h, orl = ohlc[orIdx].l;
  const orRange = orh - orl;
  if (orRange <= 0) return false;
  const breakBuffer = orRange * 0.2;
  // Must break within 8 hours after opening range (avoid stale ORB)
  const maxBar = Math.min(n, orIdx + 8);
  let crossCount = 0;
  for (let i = orIdx + 1; i <= maxBar; i++) {
    const c = ohlc[i].c;
    if (c > orh || c < orl) crossCount++;
  }
  // >3 crosses = choppy/false breakout region
  if (crossCount > 3) return false;
  for (let i = orIdx + 1; i <= maxBar; i++) {
    if (dir === 'BUY' && ohlc[i].c > orh + breakBuffer) return true;
    if (dir === 'SELL' && ohlc[i].c < orl - breakBuffer) return true;
  }
  return false;
}
function _ictStrategy(ohlc, dir, pair) {
  // v317 — Fair Value Gap detection now confirms the FVG is *unmitigated*
  // (subsequent bars haven't already filled the gap). A filled FVG has
  // no institutional interest left. Also requires the FVG to be near
  // current price (within 3 bars of the gap for freshness).
  const n = ohlc.length - 1, hUTC = new Date(ohlc[n].t).getUTCHours();
  const inLondon = hUTC >= 6 && hUTC <= 11, inNY = hUTC >= 11 && hUTC <= 16, inAsian = hUTC >= 0 && hUTC <= 3;
  if (!inLondon && !inNY && !(inAsian && pair.includes('JPY'))) return false;
  for (let i = Math.max(2, n - 12); i <= n; i++) {
    const a = ohlc[i - 2], b = ohlc[i - 1], c = ohlc[i];
    if (dir === 'BUY' && a.h <= c.l * 1.0001 && b.c > b.o) {
      // Bullish FVG: a.h → c.l is the gap. Check no later bar filled it
      // (fill = any low touching or piercing a.h from above).
      let mitigated = false;
      for (let j = i + 1; j <= n; j++) if (ohlc[j].l <= a.h) { mitigated = true; break; }
      if (!mitigated && (n - i) <= 5) return true;
    }
    if (dir === 'SELL' && a.l >= c.h * 0.9999 && b.c < b.o) {
      // Bearish FVG: c.h → a.l is the gap. Fill = any high touching a.l.
      let mitigated = false;
      for (let j = i + 1; j <= n; j++) if (ohlc[j].h >= a.l) { mitigated = true; break; }
      if (!mitigated && (n - i) <= 5) return true;
    }
  }
  return false;
}
function _trendStrategy(ohlc, dir) {
  const n = ohlc.length - 1, c = ohlc.map(b => b.c);
  const e50 = ema(c, 50)[n], e200 = ema(c, 200)[n];
  if (!e50 || !e200) return false;
  const isUp = e50 > e200;
  if (dir === 'BUY' && !isUp) return false;
  if (dir === 'SELL' && isUp) return false;
  return Math.abs(e50 - e200) / e50 > 0.0008;
}

// v317 — NEW STRATEGY: Bollinger Band squeeze + breakout.
// Textbook: after a period of contracted volatility (bands compressed
// tight), a breakout above the upper band or below the lower band
// signals institutional participation and often precedes a big move.
function _bollingerStrategy(ohlc, dir) {
  const n = ohlc.length - 1;
  if (n < 25) return false;
  const period = 20;
  const window = ohlc.slice(n - period, n).map(b => b.c);
  const mean = window.reduce((a, b) => a + b, 0) / period;
  const variance = window.reduce((a, b) => a + (b - mean) ** 2, 0) / period;
  const std = Math.sqrt(variance);
  if (std <= 0) return false;
  const upper = mean + 2 * std;
  const lower = mean - 2 * std;
  const bandwidth = (upper - lower) / mean;
  // Squeeze: bandwidth in the tightest 30% of the last 40 bars
  const bwHistory = [];
  for (let i = Math.max(20, n - 40); i < n; i++) {
    const w = ohlc.slice(i - period, i).map(b => b.c);
    const m = w.reduce((a, b) => a + b, 0) / period;
    const v = w.reduce((a, b) => a + (b - m) ** 2, 0) / period;
    const s = Math.sqrt(v);
    if (m > 0) bwHistory.push((4 * s) / m);
  }
  bwHistory.sort((a, b) => a - b);
  const squeezeThreshold = bwHistory[Math.floor(bwHistory.length * 0.3)] || bandwidth;
  const inSqueeze = bandwidth <= squeezeThreshold;
  // Fire when: 1) currently in/exiting squeeze AND 2) close pierces the band
  const c = ohlc[n].c;
  if (dir === 'BUY' && c > upper && inSqueeze) return true;
  if (dir === 'SELL' && c < lower && inSqueeze) return true;
  // Also fire on strong band walk (3 consecutive closes near or above upper band)
  const last3 = ohlc.slice(n - 2, n + 1);
  if (dir === 'BUY' && last3.every(b => b.c > mean + 1.5 * std)) return true;
  if (dir === 'SELL' && last3.every(b => b.c < mean - 1.5 * std)) return true;
  return false;
}

// v317 — NEW STRATEGY: MACD momentum + histogram direction.
// Textbook: MACD line above signal line AND histogram expanding in the
// signal direction = confirmed momentum. Reversal signals when hist
// changes sign against prior trend.
function _macdStrategy(ohlc, dir) {
  const n = ohlc.length - 1;
  if (n < 30) return false;
  const c = ohlc.map(b => b.c);
  const emaFast = ema(c, 12), emaSlow = ema(c, 26);
  if (!emaFast[n] || !emaSlow[n]) return false;
  const macdLine = emaFast.map((f, i) => (f && emaSlow[i]) ? f - emaSlow[i] : null);
  const macdValid = macdLine.filter(v => v != null);
  if (macdValid.length < 20) return false;
  const signalLine = ema(macdValid, 9);
  const macdNow = macdLine[n];
  const sigNow = signalLine[signalLine.length - 1];
  const macdPrev = macdLine[n - 1];
  const sigPrev = signalLine[signalLine.length - 2];
  if (macdNow == null || sigNow == null || macdPrev == null || sigPrev == null) return false;
  const histNow = macdNow - sigNow, histPrev = macdPrev - sigPrev;
  if (dir === 'BUY') {
    // MACD above signal, histogram positive AND expanding
    if (macdNow > sigNow && histNow > 0 && histNow > histPrev) return true;
    // OR fresh bullish cross in last 2 bars
    if (macdPrev <= sigPrev && macdNow > sigNow) return true;
  }
  if (dir === 'SELL') {
    if (macdNow < sigNow && histNow < 0 && histNow < histPrev) return true;
    if (macdPrev >= sigPrev && macdNow < sigNow) return true;
  }
  return false;
}

// v317 — NEW STRATEGY: VWAP position + trend.
// Institutions benchmark against VWAP; price above VWAP = bullish
// intraday bias, below = bearish. Combined with trend of VWAP itself.
// ── v465 — INDEPENDENT CONFIRMATION ───────────────────────────────────────
//
// The engine counted strategies and treated a higher count as a stronger
// signal. Measured against its own record, the opposite held: 4 strategies
// agreeing averaged -0.626R while 2 averaged -0.109R. The co-occurrence
// matrix says why.
//
//   when ICHIMOKU fires, VWAP fires  98% of the time
//   when ICT      fires, VWAP fires 100% and ICHIMOKU 95%
//   when BOLLINGER fires, VWAP fires 100%
//   ICHIMOKU has NEVER fired alone in 102 occurrences
//
// That is not six opinions. TREND (EMA50/200), MOMENTUM (EMA20/50), MACD
// (EMA12/26), VWAP, ICHIMOKU (Tenkan/Kijun midpoints) and BOLLINGER (SMA20
// ± 2σ) are all the same measurement — price against a moving average — read
// at different lookbacks. On a trending bar they must agree, because they are
// arithmetically bound to. Counting them separately manufactures confidence
// out of one piece of evidence.
//
// So confirmations are now grouped by what they actually measure, and the
// honest count is the number of DISTINCT families that agree. A setup with
// six moving-average variants is one confirmation. A setup with a moving
// average, a structural level and a candle pattern is three.
//
// This is reported, not enforced. No gate reads it yet — there is not enough
// data to know which threshold is right, and inventing one would repeat the
// mistake this measurement exists to catch.
const STRATEGY_FAMILY = {
  // Price versus a moving average, at various lookbacks. Mutually redundant.
  TREND: 'moving-average', MOMENTUM: 'moving-average', MACD: 'moving-average',
  VWAP: 'moving-average', ICHIMOKU: 'moving-average', BOLLINGER: 'moving-average',
  // Where price sits against levels left by earlier trading.
  ICT: 'structure', SMC: 'structure', ORDER_BLOCK: 'structure', SR: 'structure',
  FIB: 'structure', BREAKOUT_RETEST: 'structure', TURTLE_SOUP: 'structure',
  // Shape of the recent candles themselves.
  THREE_BAR: 'candle-pattern', WYCKOFF: 'candle-pattern', ORB: 'candle-pattern',
  SILVER_BULLET: 'candle-pattern',
  // Price disagreeing with an oscillator — genuinely different information.
  DIVERGENCE: 'divergence',
};

function independentConfirmation(named) {
  const list = Array.isArray(named) ? named : [];
  const byFamily = {};
  for (const n of list) {
    const fam = STRATEGY_FAMILY[n] || 'other';
    (byFamily[fam] ||= []).push(n);
  }
  const families = Object.keys(byFamily);
  return {
    independentFamilies: families.length,
    familyBreakdown: byFamily,
    // The largest family that is doing all the work, when one dominates.
    dominantFamily: families.sort((a, b) => byFamily[b].length - byFamily[a].length)[0] || null,
    // Raw count minus the redundancy it contains: how much of the headline
    // number is real. 6 moving averages -> 1. Kept explicit so the UI can
    // show both and the difference is visible rather than quietly corrected.
    redundantCount: list.length - families.length,
  };
}

function _vwapStrategy(ohlc, dir) {
  const n = ohlc.length - 1;
  if (n < 24) return false;
  // Session VWAP: reset every 24 bars for daily rolling window (1H bars)
  const session = ohlc.slice(n - 23, n + 1);
  let cumPV = 0, cumV = 0;
  const vwapSeries = [];
  for (const bar of session) {
    const typical = (bar.h + bar.l + bar.c) / 3;
    const vol = bar.v || 1;  // fallback if volume missing (forex often lacks vol)
    cumPV += typical * vol;
    cumV += vol;
    vwapSeries.push(cumV > 0 ? cumPV / cumV : typical);
  }
  const vwap = vwapSeries[vwapSeries.length - 1];
  const vwapPrev = vwapSeries[vwapSeries.length - 4] || vwap;
  const vwapTrend = vwap > vwapPrev ? 'up' : vwap < vwapPrev ? 'down' : 'flat';
  const price = ohlc[n].c;
  const pctFromVwap = ((price - vwap) / vwap) * 100;
  if (dir === 'BUY') {
    // Price above VWAP + VWAP rising = strong bull bias
    if (price > vwap && vwapTrend === 'up' && Math.abs(pctFromVwap) < 1.5) return true;
    // Price recently bounced up from VWAP (fresh institutional support)
    const recentLows = ohlc.slice(n - 3, n).map(b => b.l);
    if (recentLows.some(l => l < vwap * 1.001) && price > vwap) return true;
  }
  if (dir === 'SELL') {
    if (price < vwap && vwapTrend === 'down' && Math.abs(pctFromVwap) < 1.5) return true;
    const recentHighs = ohlc.slice(n - 3, n).map(b => b.h);
    if (recentHighs.some(h => h > vwap * 0.999) && price < vwap) return true;
  }
  return false;
}

// ═══════════════════════════════════════════════════════════════════════
// v324 — DEEP PRO-TRADER LAYER
// Four evidence-based strategies used by institutional desks:
//   • RSI divergence     — most reliable reversal signal in TA
//   • Fibonacci pullback — golden ratio retracement in trending markets
//   • Support/Resistance — count price rejections at same level
//   • Daily HTF alignment— adds daily timeframe on top of existing 4H
// ═══════════════════════════════════════════════════════════════════════

// RSI DIVERGENCE: price makes a new low but RSI makes a higher low (bullish),
// or price makes a new high but RSI makes a lower high (bearish). This
// discrepancy signals momentum weakening = high-probability reversal.
function _rsiDivergenceStrategy(ohlc, dir) {
  const n = ohlc.length - 1;
  if (n < 30) return false;
  const closes = ohlc.map(b => b.c);
  const rsiSeries = rsi(closes);
  if (!rsiSeries || rsiSeries.length < n + 1) return false;
  // Look at last 25 bars for two swing points
  const window = 25;
  const lows = [];
  const highs = [];
  for (let i = n - window; i <= n - 2; i++) {
    // Local low: lower than 2 bars on either side
    if (i >= 2 &&
        ohlc[i].l < ohlc[i - 1].l && ohlc[i].l < ohlc[i - 2].l &&
        ohlc[i].l < ohlc[i + 1].l && ohlc[i].l < ohlc[i + 2].l) {
      lows.push({ i, priceLow: ohlc[i].l, rsi: rsiSeries[i] });
    }
    if (i >= 2 &&
        ohlc[i].h > ohlc[i - 1].h && ohlc[i].h > ohlc[i - 2].h &&
        ohlc[i].h > ohlc[i + 1].h && ohlc[i].h > ohlc[i + 2].h) {
      highs.push({ i, priceHigh: ohlc[i].h, rsi: rsiSeries[i] });
    }
  }
  if (dir === 'BUY' && lows.length >= 2) {
    // Compare last two lows: is price lower but RSI higher? = bullish divergence
    const [prev, curr] = lows.slice(-2);
    if (curr.priceLow < prev.priceLow * 0.999 && curr.rsi > prev.rsi + 3) return true;
  }
  if (dir === 'SELL' && highs.length >= 2) {
    const [prev, curr] = highs.slice(-2);
    if (curr.priceHigh > prev.priceHigh * 1.001 && curr.rsi < prev.rsi - 3) return true;
  }
  return false;
}

// FIBONACCI PULLBACK: in a trending market, price often retraces to
// 38.2%, 50%, or 61.8% Fibonacci levels before continuing. Entry at
// these levels with trend = high-probability trade.
function _fibonacciStrategy(ohlc, dir) {
  const n = ohlc.length - 1;
  if (n < 40) return false;
  const closes = ohlc.map(b => b.c);
  // Determine trend on last 30 bars
  const e20 = ema(closes, 20)[n];
  const e50 = ema(closes, 50)[n];
  if (!e20 || !e50) return false;
  const isTrendUp = e20 > e50 * 1.002;
  const isTrendDown = e20 < e50 * 0.998;
  if (dir === 'BUY' && !isTrendUp) return false;
  if (dir === 'SELL' && !isTrendDown) return false;
  // Find the most recent swing high & low in last 30 bars
  const win = ohlc.slice(n - 30, n + 1);
  const swingHigh = Math.max(...win.map(b => b.h));
  const swingLow = Math.min(...win.map(b => b.l));
  const range = swingHigh - swingLow;
  if (range <= 0) return false;
  const price = ohlc[n].c;
  // Golden Fib levels + tolerance
  const fib382 = dir === 'BUY' ? swingHigh - range * 0.382 : swingLow + range * 0.382;
  const fib500 = dir === 'BUY' ? swingHigh - range * 0.500 : swingLow + range * 0.500;
  const fib618 = dir === 'BUY' ? swingHigh - range * 0.618 : swingLow + range * 0.618;
  const tol = range * 0.02; // 2% of range tolerance
  const nearFib = [fib382, fib500, fib618].some(lvl => Math.abs(price - lvl) < tol);
  return nearFib;
}

// SUPPORT/RESISTANCE REJECTION COUNT: bars that have been rejected at
// the same level 3+ times form strong S/R. If price is now at that level
// AND showing rejection, that's a high-probability entry.
function _supportResistanceStrategy(ohlc, dir) {
  const n = ohlc.length - 1;
  if (n < 50) return false;
  const win = ohlc.slice(n - 50, n);
  const price = ohlc[n].c;
  const atrV = _quickAtr(win);
  if (!atrV || atrV <= 0) return false;
  const tolerance = atrV * 0.4;
  // Count nearby wick rejections (highs for resistance, lows for support)
  let rejectionsBelow = 0;
  let rejectionsAbove = 0;
  for (const bar of win) {
    // Wick rejection = bar closed away from an extreme
    const highReject = (bar.h - Math.max(bar.o, bar.c)) > (bar.h - bar.l) * 0.4;
    const lowReject = (Math.min(bar.o, bar.c) - bar.l) > (bar.h - bar.l) * 0.4;
    if (highReject && Math.abs(bar.h - price) < tolerance) rejectionsAbove++;
    if (lowReject && Math.abs(bar.l - price) < tolerance) rejectionsBelow++;
  }
  // Current bar showing rejection?
  const cur = ohlc[n];
  const currentLowReject = (Math.min(cur.o, cur.c) - cur.l) > (cur.h - cur.l) * 0.4;
  const currentHighReject = (cur.h - Math.max(cur.o, cur.c)) > (cur.h - cur.l) * 0.4;
  // BUY off support (3+ prior rejections + current low wick rejection)
  if (dir === 'BUY' && rejectionsBelow >= 3 && currentLowReject) return true;
  // SELL off resistance
  if (dir === 'SELL' && rejectionsAbove >= 3 && currentHighReject) return true;
  return false;
}

// v341 — ICHIMOKU CLOUD strategy. Japanese institutional standard.
// Signal fires when: price above/below cloud + tenkan/kijun cross in trend
// direction + cloud sloping same direction.
function _ichimokuStrategy(ohlc, dir) {
  const n = ohlc.length - 1;
  if (n < 78) return false;  // Need 78 bars for future cloud
  const highs = ohlc.map(b => b.h);
  const lows = ohlc.map(b => b.l);
  const closes = ohlc.map(b => b.c);
  // Tenkan-sen (Conversion Line) = (9-period high + 9-period low) / 2
  const tenkanHi = Math.max(...highs.slice(n - 8, n + 1));
  const tenkanLo = Math.min(...lows.slice(n - 8, n + 1));
  const tenkan = (tenkanHi + tenkanLo) / 2;
  // Kijun-sen (Base Line) = (26-period high + 26-period low) / 2
  const kijunHi = Math.max(...highs.slice(n - 25, n + 1));
  const kijunLo = Math.min(...lows.slice(n - 25, n + 1));
  const kijun = (kijunHi + kijunLo) / 2;
  // Senkou Span A (Leading Span A) = (tenkan + kijun) / 2 shifted 26 forward
  const senkouA = (tenkan + kijun) / 2;
  // Senkou Span B (Leading Span B) = (52-period high + 52-period low) / 2
  const senkouBhi = Math.max(...highs.slice(n - 51, n + 1));
  const senkouBlo = Math.min(...lows.slice(n - 51, n + 1));
  const senkouB = (senkouBhi + senkouBlo) / 2;
  const cloudTop = Math.max(senkouA, senkouB);
  const cloudBot = Math.min(senkouA, senkouB);
  const price = closes[n];
  // BUY: price above cloud + tenkan > kijun + cloud bullish (spanA > spanB)
  if (dir === 'BUY' && price > cloudTop && tenkan > kijun && senkouA > senkouB) return true;
  // SELL: price below cloud + tenkan < kijun + cloud bearish
  if (dir === 'SELL' && price < cloudBot && tenkan < kijun && senkouA < senkouB) return true;
  return false;
}

// v341 — WYCKOFF SPRING/UPTHRUST detection. Institutional accumulation/
// distribution phases. Spring = false breakdown below support (bullish).
// Upthrust = false breakout above resistance (bearish). Very high edge.
function _wyckoffStrategy(ohlc, dir) {
  const n = ohlc.length - 1;
  if (n < 30) return false;
  const win = ohlc.slice(n - 30, n);
  const swingLow = Math.min(...win.map(b => b.l));
  const swingHigh = Math.max(...win.map(b => b.h));
  const cur = ohlc[n];
  const prev = ohlc[n - 1];
  const atrV = _quickAtr(ohlc.slice(n - 15, n));
  if (!atrV || atrV <= 0) return false;
  // BUY (Spring): recent bar pierced BELOW swingLow but closed BACK ABOVE
  // AND next bar continued higher — false breakdown → bullish
  if (dir === 'BUY') {
    const springed = prev.l < swingLow - atrV * 0.05 && prev.c > swingLow;
    const followThrough = cur.c > prev.c && cur.c > prev.o;
    if (springed && followThrough) return true;
  }
  // SELL (Upthrust): recent bar pierced ABOVE swingHigh but closed BACK
  // BELOW — false breakout → bearish
  if (dir === 'SELL') {
    const upthrust = prev.h > swingHigh + atrV * 0.05 && prev.c < swingHigh;
    const followThrough = cur.c < prev.c && cur.c < prev.o;
    if (upthrust && followThrough) return true;
  }
  return false;
}

// v341 — ORDER BLOCK detection. Institutional entry zones. Order block =
// the last bearish candle before a bullish move (or vice versa). When
// price returns to that zone, it often reverses again — institutions
// defending their entries.
function _orderBlockStrategy(ohlc, dir) {
  const n = ohlc.length - 1;
  if (n < 20) return false;
  const closes = ohlc.map(b => b.c);
  const cur = ohlc[n];
  // BUY: find the most recent bearish bar within last 15 that preceded a
  // sharp bullish move (next 3 bars). Current price should be re-testing
  // that bar's range (potential BUY zone).
  if (dir === 'BUY') {
    for (let i = n - 5; i >= n - 15; i--) {
      const bar = ohlc[i];
      if (bar.c >= bar.o) continue;  // want a bearish bar
      // Was there a strong bullish move after?
      const after = closes.slice(i + 1, i + 4);
      if (after.length < 3) continue;
      const moveUp = after[after.length - 1] > bar.h * 1.005;  // 0.5% up move
      if (!moveUp) continue;
      // Is current price back near this order block? (within 30% of range from bottom)
      const barMid = bar.l + (bar.h - bar.l) * 0.3;
      const inZone = cur.l <= bar.h && cur.l >= barMid;
      if (inZone) return true;
    }
  }
  if (dir === 'SELL') {
    for (let i = n - 5; i >= n - 15; i--) {
      const bar = ohlc[i];
      if (bar.c <= bar.o) continue;  // want a bullish bar
      const after = closes.slice(i + 1, i + 4);
      if (after.length < 3) continue;
      const moveDown = after[after.length - 1] < bar.l * 0.995;
      if (!moveDown) continue;
      const barMid = bar.l + (bar.h - bar.l) * 0.7;
      const inZone = cur.h >= bar.l && cur.h <= barMid;
      if (inZone) return true;
    }
  }
  return false;
}

// v343 — THREE-BAR CONTINUATION. Al Brooks / Linda Raschke pattern.
// After a small pullback in a trend, 3 strong consecutive bars in the
// trend direction = momentum resumption. Bulkowski docs this at 68% WR.
function _threeBarContinuationStrategy(ohlc, dir) {
  const n = ohlc.length - 1;
  if (n < 15) return false;
  const closes = ohlc.map(b => b.c);
  const e20 = ema(closes, 20)[n];
  if (!e20) return false;
  // Must be in a clear trend on the higher lookback
  const trendUp = closes[n - 10] < e20 && closes[n] > closes[n - 10];
  const trendDown = closes[n - 10] > e20 && closes[n] < closes[n - 10];
  if (dir === 'BUY' && !trendUp) return false;
  if (dir === 'SELL' && !trendDown) return false;
  // Recent 3 bars must all be strong in trend direction
  const last3 = ohlc.slice(n - 2, n + 1);
  const allBull = last3.every(b => b.c > b.o);
  const allBear = last3.every(b => b.c < b.o);
  // Each bar must have body ≥ 50% of range (strong bars)
  const strongBars = last3.every(b => Math.abs(b.c - b.o) >= (b.h - b.l) * 0.5);
  if (dir === 'BUY' && allBull && strongBars) return true;
  if (dir === 'SELL' && allBear && strongBars) return true;
  return false;
}

// v343 — FAILED BREAKOUT FADE (Linda Raschke "Turtle Soup").
// When price breaks a recent 20-bar high/low and IMMEDIATELY reverses
// back inside the range, fade the breakout. Documented at 65-70% WR
// on futures markets. Retail traders trap themselves buying the breakout;
// smart money fades it.
function _failedBreakoutStrategy(ohlc, dir) {
  const n = ohlc.length - 1;
  if (n < 25) return false;
  const win = ohlc.slice(n - 20, n - 2);
  const swingHigh = Math.max(...win.map(b => b.h));
  const swingLow = Math.min(...win.map(b => b.l));
  const bar1 = ohlc[n - 1];
  const bar0 = ohlc[n];
  // SELL: prior bar broke ABOVE resistance but current bar closed BACK BELOW
  if (dir === 'SELL') {
    const broke = bar1.h > swingHigh;
    const failed = bar0.c < swingHigh;
    const strongReversal = bar0.c < bar0.o && (bar0.o - bar0.c) > (bar0.h - bar0.l) * 0.4;
    return broke && failed && strongReversal;
  }
  // BUY: prior bar broke BELOW support but current bar closed BACK ABOVE
  if (dir === 'BUY') {
    const broke = bar1.l < swingLow;
    const failed = bar0.c > swingLow;
    const strongReversal = bar0.c > bar0.o && (bar0.c - bar0.o) > (bar0.h - bar0.l) * 0.4;
    return broke && failed && strongReversal;
  }
  return false;
}

// v343 — BREAKOUT-RETEST-HOLD. Classic Al Brooks setup. Price breaks
// resistance, comes back to test it as support, and holds. Bulkowski
// documents this as one of the highest-probability continuation setups
// at 72% WR when the initial breakout was strong (≥1.5×ATR).
function _breakoutRetestStrategy(ohlc, dir) {
  const n = ohlc.length - 1;
  if (n < 30) return false;
  const atrV = _quickAtr(ohlc.slice(n - 15, n));
  if (!atrV || atrV <= 0) return false;
  // Look for a strong breakout in the last 8-15 bars
  const win = ohlc.slice(n - 25, n - 8);
  const breakoutLevel = dir === 'BUY'
    ? Math.max(...win.map(b => b.h))
    : Math.min(...win.map(b => b.l));
  const cur = ohlc[n];
  // Was there a strong break?
  const breakBars = ohlc.slice(n - 8, n - 2);
  let breakoutSize = 0;
  if (dir === 'BUY') {
    for (const b of breakBars) {
      if (b.c > breakoutLevel) breakoutSize = Math.max(breakoutSize, b.c - breakoutLevel);
    }
  } else {
    for (const b of breakBars) {
      if (b.c < breakoutLevel) breakoutSize = Math.max(breakoutSize, breakoutLevel - b.c);
    }
  }
  if (breakoutSize < atrV * 1.5) return false;  // Need strong initial breakout
  // Is price currently RETESTING the breakout level from the correct side?
  const distToLevel = Math.abs(cur.c - breakoutLevel);
  const nearLevel = distToLevel < atrV * 0.5;
  if (!nearLevel) return false;
  // Is the level HOLDING? (Correct side of the level + rejection wick)
  if (dir === 'BUY') {
    const above = cur.c > breakoutLevel;
    const rejectedDown = cur.l < breakoutLevel && cur.c > breakoutLevel && (cur.c - cur.l) > (cur.h - cur.l) * 0.4;
    return above || rejectedDown;
  }
  if (dir === 'SELL') {
    const below = cur.c < breakoutLevel;
    const rejectedUp = cur.h > breakoutLevel && cur.c < breakoutLevel && (cur.h - cur.c) > (cur.h - cur.l) * 0.4;
    return below || rejectedUp;
  }
  return false;
}

// v343 — ICT SILVER BULLET. Michael Huddleston's documented setup.
// 10:00-11:00 UTC (London silver bullet) or 14:00-15:00 UTC (NY silver
// bullet). Within these windows, reversals in the direction of the
// higher-timeframe trend have documented 55-65% WR. Specifically fires
// on retracement to OTE zone (61.8-78.6% Fib) during the window.
function _silverBulletStrategy(ohlc, dir) {
  const n = ohlc.length - 1;
  // v474 — was `new Date()`, the wall clock. The window is 10:00 and 14:00
  // UTC, so this strategy could only fire during two hours of the real day no
  // matter which candle it was handed, and answered against today's clock when
  // walking history. It never fired once in 165 sampled bar positions. Reads
  // the bar's own hour now, like _ictStrategy already did.
  // v476 — evaluated at bar close, the moment the trade would be entered, for
  // the same reason as the killzone above.
  const _iv = (n >= 1 && ohlc[n].t && ohlc[n - 1].t) ? (ohlc[n].t - ohlc[n - 1].t) : 3600000;
  const _t = ohlc[n] && ohlc[n].t ? new Date(ohlc[n].t + _iv) : new Date();
  const h = _t.getUTCHours();
  const inSilverBullet = (h === 10) || (h === 14);
  if (!inSilverBullet) return false;
  if (n < 30) return false;
  // Compute recent swing for Fib retracement
  const win = ohlc.slice(n - 20, n + 1);
  const swingHi = Math.max(...win.map(b => b.h));
  const swingLo = Math.min(...win.map(b => b.l));
  const range = swingHi - swingLo;
  if (range <= 0) return false;
  const price = ohlc[n].c;
  // Optimal Trade Entry zone: 61.8-78.6% retracement
  const oteLower = dir === 'BUY' ? swingHi - range * 0.786 : swingLo + range * 0.618;
  const oteUpper = dir === 'BUY' ? swingHi - range * 0.618 : swingLo + range * 0.786;
  const inOte = price >= Math.min(oteLower, oteUpper) && price <= Math.max(oteLower, oteUpper);
  // Also need higher-TF alignment (checked elsewhere in the pipeline)
  return inOte;
}

function _quickAtr(bars) {
  if (bars.length < 15) return null;
  let sum = 0, count = 0;
  for (let i = 1; i < bars.length; i++) {
    const tr = Math.max(
      bars[i].h - bars[i].l,
      Math.abs(bars[i].h - bars[i - 1].c),
      Math.abs(bars[i].l - bars[i - 1].c)
    );
    sum += tr;
    count++;
  }
  return count > 0 ? sum / count : null;
}

// ═══════════════════════════════════════════════════════════════════════
// v325 — MARKET REGIME DETECTOR
// Classifies current market into: TRENDING / RANGING / BREAKOUT / QUIET.
// Different strategies work in different regimes — this is the single
// biggest quality improvement possible for a multi-strategy system.
//
// Regime is determined by:
//   ADX      — trend strength (higher = trending)
//   ATR ratio — recent vs longer-term volatility (higher = breaking out)
//   Range compression — 5-bar vs 20-bar range (lower = ranging)
//   EMA slope — how strong the trend direction is
//
// The detector returns a regime label + strategy weights (0-1.5) so each
// strategy's vote gets amplified or muted based on how well it works in
// the current regime.
// ═══════════════════════════════════════════════════════════════════════
function _detectRegime(ohlc) {
  const n = ohlc.length - 1;
  if (n < 60) return { regime: 'unknown', weights: {} };
  const closes = ohlc.map(b => b.c);
  const highs = ohlc.map(b => b.h);
  const lows = ohlc.map(b => b.l);
  // ADX for trend strength
  // adx() returns { adx: [...] }, not a bare array. This read was adxSer[n],
  // which is undefined on an object, so `|| 0` pinned adxVal at 0 on every
  // call since the function was written. The consequences were not cosmetic:
  // the TRENDING branch below requires adx >= 30 and was therefore unreachable,
  // while the RANGING and QUIET branches had their adx term satisfied for free.
  // Every regime label, and every per-strategy weight set chosen from it, was
  // decided with a zero standing in for a real reading. Measured on EUR/USD
  // daily bars the same day this was found: true adx 43.18, value used 0.
  let adxVal = null;
  try {
    const adxSer = adx(highs, lows, closes, 14);
    const series = Array.isArray(adxSer) ? adxSer : (adxSer && adxSer.adx);
    const v = Array.isArray(series) ? series[n] : null;
    adxVal = (typeof v === 'number' && isFinite(v)) ? v : null;
  } catch { adxVal = null; }
  // An unreadable ADX is not a reading of zero. Where it is genuinely missing
  // the regime is reported as unknown rather than silently classified as quiet.
  if (adxVal === null) {
    return { regime: 'unknown', weights: {}, adx: null, atrRatio: null, compression: null,
             note: 'ADX could not be computed on these bars, so no regime is claimed' };
  }
  // ATR ratio: recent 5 bars vs 20 bars average
  let atr5 = 0, atr20 = 0;
  for (let i = n - 4; i <= n; i++) {
    atr5 += Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i-1]), Math.abs(lows[i] - closes[i-1]));
  }
  atr5 /= 5;
  for (let i = n - 19; i <= n; i++) {
    atr20 += Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i-1]), Math.abs(lows[i] - closes[i-1]));
  }
  atr20 /= 20;
  const atrRatio = atr20 > 0 ? atr5 / atr20 : 1;
  // Range compression
  let r5 = 0, r20 = 0;
  for (let i = n - 4; i <= n; i++) r5 += highs[i] - lows[i];
  for (let i = n - 19; i <= n; i++) r20 += highs[i] - lows[i];
  const compression = r20 > 0 ? (r5 / 5) / (r20 / 20) : 1;
  // Classify regime
  let regime, weights;
  if (adxVal >= 30 && atrRatio > 0.9 && compression > 0.7) {
    regime = 'TRENDING';
    weights = {
      TREND: 1.5, MOMENTUM: 1.4, MACD: 1.3, ICT: 1.2, SMC: 1.1, VWAP: 1.1, ORB: 1.2,
      TURTLE: 1.3, ENGULFING: 1.0,
      BOLLINGER: 0.7, DIVERGENCE: 0.5, FIB: 1.2, SR: 0.6, SWEEP: 0.7,
      ICHIMOKU: 1.4, WYCKOFF: 1.1, ORDER_BLOCK: 1.2,
      // v343 — proven-winner patterns (Bulkowski documented WRs)
      THREE_BAR: 1.5,        // 68% WR when trend intact
      TURTLE_SOUP: 0.8,      // reversal — less useful in strong trend
      BREAKOUT_RETEST: 1.6,  // 72% WR — highest-conviction continuation
      SILVER_BULLET: 1.2,    // window-only
    };
  } else if (atrRatio > 1.3 && compression > 1.1) {
    regime = 'BREAKOUT';
    weights = {
      ORB: 1.6, TURTLE: 1.5, BOLLINGER: 1.4, MOMENTUM: 1.3, MACD: 1.2, TREND: 1.1,
      SMC: 1.0, ICT: 1.0, VWAP: 1.0, ENGULFING: 1.1,
      FIB: 0.7, DIVERGENCE: 0.5, SR: 0.5, SWEEP: 0.6,
      ICHIMOKU: 1.2, WYCKOFF: 1.3, ORDER_BLOCK: 1.1,
      THREE_BAR: 1.4, TURTLE_SOUP: 0.7, BREAKOUT_RETEST: 1.7, SILVER_BULLET: 1.3,
    };
  } else if (adxVal < 20 && compression < 0.9) {
    regime = 'RANGING';
    weights = {
      SR: 1.5, DIVERGENCE: 1.4, BOLLINGER: 1.3, SWEEP: 1.3, FIB: 1.2, VWAP: 1.1,
      ENGULFING: 1.1, SMC: 1.0, ICT: 0.9,
      TREND: 0.6, MOMENTUM: 0.7, MACD: 0.8, ORB: 0.7, TURTLE: 0.6,
      ICHIMOKU: 0.7, WYCKOFF: 1.4, ORDER_BLOCK: 1.3,
      // In ranges, turtle soup (fade breakouts) is dominant
      THREE_BAR: 0.6, TURTLE_SOUP: 1.6, BREAKOUT_RETEST: 0.8, SILVER_BULLET: 1.4,
    };
  } else if (atrRatio < 0.7 && adxVal < 15) {
    regime = 'QUIET';
    weights = {
      TREND: 0.5, MOMENTUM: 0.5, MACD: 0.5, SMC: 0.6, ICT: 0.6, VWAP: 0.7, ORB: 0.5,
      TURTLE: 0.5, ENGULFING: 0.6, BOLLINGER: 0.7, DIVERGENCE: 0.8, FIB: 0.6,
      SR: 0.7, SWEEP: 0.6,
      ICHIMOKU: 0.5, WYCKOFF: 0.7, ORDER_BLOCK: 0.7,
      THREE_BAR: 0.4, TURTLE_SOUP: 0.6, BREAKOUT_RETEST: 0.5, SILVER_BULLET: 0.8,
    };
  } else {
    regime = 'MIXED';
    weights = {
      TREND: 1.0, MOMENTUM: 1.0, MACD: 1.0, SMC: 1.0, ICT: 1.0, VWAP: 1.0, ORB: 1.0,
      TURTLE: 1.0, ENGULFING: 1.0, BOLLINGER: 1.0, DIVERGENCE: 1.0, FIB: 1.0,
      SR: 1.0, SWEEP: 1.0,
      ICHIMOKU: 1.0, WYCKOFF: 1.0, ORDER_BLOCK: 1.0,
      THREE_BAR: 1.0, TURTLE_SOUP: 1.0, BREAKOUT_RETEST: 1.0, SILVER_BULLET: 1.0,
    };
  }
  return {
    regime, weights,
    adx: Math.round(adxVal),
    atrRatio: Math.round(atrRatio * 100) / 100,
    compression: Math.round(compression * 100) / 100,
  };
}

// DAILY HTF ALIGNMENT: resample 1H bars to 1D and check daily trend.
// A signal aligned with BOTH 4H and 1D trend is textbook institutional
// high-probability setup. Signal against 1D trend gets penalized.
function _dailyHtfCheck(ohlc, dir) {
  const n = ohlc.length - 1;
  if (n < 100) return { aligned: 'unknown', bias: 0 };
  // Resample to daily (24 × 1H bars per day)
  const days = [];
  for (let i = ohlc.length - 24; i >= 24; i -= 24) {
    const day = ohlc.slice(i, i + 24);
    if (day.length !== 24) continue;
    days.push({
      o: day[0].o,
      h: Math.max(...day.map(b => b.h)),
      l: Math.min(...day.map(b => b.l)),
      c: day[day.length - 1].c,
    });
    if (days.length >= 20) break;
  }
  if (days.length < 5) return { aligned: 'unknown', bias: 0 };
  days.reverse();  // oldest first
  const dCloses = days.map(d => d.c);
  const dEma5 = ema(dCloses, 5);
  const dEma20 = dCloses.length >= 20 ? ema(dCloses, 20) : null;
  const dEma5Last = dEma5[dEma5.length - 1];
  const dEma20Last = dEma20 ? dEma20[dEma20.length - 1] : null;
  const dailyPrice = dCloses[dCloses.length - 1];
  let trend = 'neutral';
  if (dEma20Last) {
    if (dEma5Last > dEma20Last * 1.005 && dailyPrice > dEma5Last) trend = 'up';
    else if (dEma5Last < dEma20Last * 0.995 && dailyPrice < dEma5Last) trend = 'down';
  } else {
    if (dailyPrice > dCloses[0] * 1.01) trend = 'up';
    else if (dailyPrice < dCloses[0] * 0.99) trend = 'down';
  }
  let aligned = 'neutral';
  let bias = 0;
  if (trend === 'up' && dir === 'BUY') { aligned = 'aligned'; bias = 10; }
  else if (trend === 'down' && dir === 'SELL') { aligned = 'aligned'; bias = 10; }
  else if (trend === 'up' && dir === 'SELL') { aligned = 'opposed'; bias = -8; }
  else if (trend === 'down' && dir === 'BUY') { aligned = 'opposed'; bias = -8; }
  return { aligned, trend, bias, daysAnalysed: days.length };
}

// ---------- v243 — QUANTUM-STYLE MONTE CARLO SIMULATOR ----------
// For each candidate signal, simulate 500 possible future price paths using
// brain-calibrated parameters (drift biased by combo's empirical win rate,
// volatility from current ATR regime, max-bars from combo's avg time to
// resolution). Records which level — SL, TP1, TP2, TP3 — was hit first in
// each path, plus the FINAL outcome if all 3 TPs are visited sequentially.
//
// "Quantum-style" because it explores many possible futures in parallel and
// collapses to the probability distribution the brain expects. Classical MC
// under the hood, but the metaphor captures the intent: one signal → many
// possible universes → aggregate probability of winning.
//
// Output drives:
//   • Per-signal P(TP1/TP2/TP3/SL) for the UI
//   • Expected R (risk multiple) under different position-split strategies
//   • Recommendation of the best "mini-trade" split (e.g. 30% TP1, 30% TP2,
//     40% TP3 trailed) — actual position sizing the user can apply
//
// Cost: ~30 bars × 500 iters × N signals = 60K random walk steps. JavaScript
// runs this in 10-30ms total. Negligible.
function _randn() {
  // Box-Muller transform for standard normal sample. Cached pair for speed.
  if (_randn._cache != null) { const v = _randn._cache; _randn._cache = null; return v; }
  let u1 = 0, u2 = 0;
  while (u1 === 0) u1 = Math.random();
  while (u2 === 0) u2 = Math.random();
  const r = Math.sqrt(-2 * Math.log(u1));
  const t = 2 * Math.PI * u2;
  _randn._cache = r * Math.sin(t);
  return r * Math.cos(t);
}
function quantumSimulate(signal, brain, opts = {}) {
  const iterations = opts.iterations || 500;
  // v356 — Simulate THIS signal's actual TP/SL levels (attached by strictAnalyze
  // as slDistAtr/tp1DistAtr/tp2DistAtr/tp3DistAtr), not a generic stand-in.
  // A bigMoveHunt signal's real TP3 can be 10×ATR — simulating a fixed 3.0×ATR
  // target instead would report a fabricated, much-too-high hit probability.
  // Fallback constants only apply if a caller passes a signal without them.
  const SL = signal.slDistAtr != null ? -signal.slDistAtr : -1.5;
  const TP1 = signal.tp1DistAtr != null ? signal.tp1DistAtr : 0.5;
  const TP2 = signal.tp2DistAtr != null ? signal.tp2DistAtr : 2.0;
  const TP3 = signal.tp3DistAtr != null ? signal.tp3DistAtr : 3.0;
  // 1. Calibrate drift from brain's empirical WR for this combo.
  let comboWR = 0.5, avgBars = 8;
  const pairBrain = brain && brain.byPair ? brain.byPair[signal.pair] : null;
  const combo = pairBrain && pairBrain.byCombo ? pairBrain.byCombo[signal.comboKey] : null;
  if (combo && (combo.w + combo.l) >= 10) {
    comboWR = combo.w / (combo.w + combo.l);
    if (combo.barCount > 0) avgBars = combo.barSum / combo.barCount;
  }
  // Also incorporate live samples (weighted 3× backtest)
  const liveBrain = brain && brain.byPairLive ? brain.byPairLive[signal.pair] : null;
  const liveCombo = liveBrain && liveBrain.byCombo ? liveBrain.byCombo[signal.comboKey] : null;
  if (liveCombo && (liveCombo.w + liveCombo.l) >= 3) {
    const lN = liveCombo.w + liveCombo.l;
    const lWR = liveCombo.w / lN;
    // Blend: backtest weight 1, live weight 3
    const totalW = (combo ? (combo.w + combo.l) : 0) + lN * 3;
    if (totalW > 0) {
      comboWR = ((combo ? comboWR * (combo.w + combo.l) : 0) + lWR * lN * 3) / totalW;
    }
  }
  // 2. Convert WR to per-bar drift using inverse gambler's-ruin solve.
  // For a random walk hitting +0.5 before -1.5: drift ≈ (2WR - 1) × 0.06 ATR/bar
  // (linear approx around 50% — close enough for small drifts).
  const drift = (comboWR - 0.5) * 0.12;
  // 3. Per-bar volatility — current ATR expansion modulates this
  const stepStd = 0.40 * (signal.atrExpansion || 1.0);
  // 4. Cap max bars at 4× avg, minimum 30
  const maxBars = Math.max(30, Math.min(120, Math.round(avgBars * 3)));

  // Counts of which levels were hit (TP1/TP2/TP3 can stack within one path)
  let cSL = 0, cTP1 = 0, cTP2 = 0, cTP3 = 0, cTimeout = 0;
  // Sum of R-multiples for "all-to-TP3" strategy (full position never trims)
  let sumRFull = 0;
  // Sum for "all-to-TP1 then close" strategy (scalp)
  let sumRScalp = 0;
  // Sum for "33/33/34 split" strategy
  let sumRPyramid = 0;
  // Sum for "50/50 TP1/TP3" split
  let sumRBalanced = 0;
  // Sum for "trail after TP1" — close 50% at TP1, move SL to entry, ride to TP3
  let sumRTrail = 0;

  for (let it = 0; it < iterations; it++) {
    let p = 0;
    let hitTP1 = false, hitTP2 = false;
    let outcome = null;
    let finalP = 0;
    for (let b = 0; b < maxBars; b++) {
      p += drift + stepStd * _randn();
      if (p <= SL) { outcome = 'SL'; finalP = SL; cSL++; break; }
      if (p >= TP3) { outcome = 'TP3'; finalP = TP3; cTP3++; if (!hitTP1) cTP1++; if (!hitTP2) cTP2++; hitTP1 = hitTP2 = true; break; }
      if (!hitTP1 && p >= TP1) { hitTP1 = true; cTP1++; }
      if (!hitTP2 && p >= TP2) { hitTP2 = true; cTP2++; }
    }
    if (outcome == null) { outcome = 'TIMEOUT'; finalP = p; cTimeout++; }

    // --- Strategy R-multiples ---
    // v356 — Credit against this signal's real SL/TP1/TP2/TP3 (ATR-relative
    // P&L units), not the old fixed -1.5/0.5/2.0/3.0 stand-ins. Those literals
    // used to equal SL/TP1/TP2/TP3 by coincidence (same constants); now that
    // SL/TP1/TP2/TP3 are per-signal, the two must stay in sync via variables.
    // "Full to TP3": only credits +TP3 if TP3 hit, else closes at finalP (or SL)
    sumRFull += (outcome === 'TP3') ? TP3 : (outcome === 'SL' ? SL : Math.max(SL, Math.min(TP3, finalP)));
    // "Scalp to TP1": close entire position at TP1 if ever touched, else SL
    sumRScalp += hitTP1 ? TP1 : SL;
    // "Pyramid 33/33/34": 33% off at TP1, 33% off at TP2, 34% rides to TP3 or trails
    {
      let r = 0;
      // 33% at TP1
      r += hitTP1 ? 0.33 * TP1 : 0.33 * SL;
      // 33% at TP2 (only credited if TP2 touched — else this slug also stops at SL)
      r += hitTP2 ? 0.33 * TP2 : 0.33 * (hitTP1 ? 0.0 : SL);
      // 34% rides to TP3 (after TP2 hit, trail to break-even; without TP2 = SL)
      r += (outcome === 'TP3') ? 0.34 * TP3 : (hitTP2 ? 0.34 * 0.0 : 0.34 * (hitTP1 ? 0.0 : SL));
      sumRPyramid += r;
    }
    // "Balanced 50/50 TP1/TP3"
    {
      let r = 0;
      r += hitTP1 ? 0.50 * TP1 : 0.50 * SL;
      r += (outcome === 'TP3') ? 0.50 * TP3 : (hitTP1 ? 0.50 * 0.0 : 0.50 * SL);
      sumRBalanced += r;
    }
    // "Trail after TP1": close 50% at TP1, move SL to entry, let remaining ride
    {
      let r = 0;
      r += hitTP1 ? 0.50 * TP1 : 0.50 * SL;
      // remaining 50% — if TP3 hit = +TP3, if TP2 = +TP2, if only TP1 then BE = 0
      r += (outcome === 'TP3') ? 0.50 * TP3
         : hitTP2 ? 0.50 * TP2
         : hitTP1 ? 0.50 * 0.0
         : 0.50 * SL;
      sumRTrail += r;
    }
  }

  // Strategy expected R (average per simulation)
  const strategies = [
    { name: 'Scalp to TP1',          short: 'TP1 only',  eR: sumRScalp / iterations,    split: '100% TP1' },
    { name: 'Balanced 50/50',         short: '50/50',    eR: sumRBalanced / iterations, split: '50% TP1 · 50% TP3' },
    { name: 'Pyramid 33/33/34',       short: 'Pyramid',  eR: sumRPyramid / iterations,  split: '33% TP1 · 33% TP2 · 34% TP3' },
    { name: 'Trail after TP1',        short: 'Trail',    eR: sumRTrail / iterations,    split: '50% TP1, rest trails to TP3' },
    { name: 'Full to TP3',            short: 'TP3 only', eR: sumRFull / iterations,     split: '100% TP3' },
  ];
  strategies.sort((a, b) => b.eR - a.eR);
  const best = strategies[0];

  return {
    iterations,
    drift: Math.round(drift * 1000) / 1000,
    stepStd: Math.round(stepStd * 100) / 100,
    maxBarsSimulated: maxBars,
    blendedWR: Math.round(comboWR * 100),
    avgBarsExpected: Math.round(avgBars * 10) / 10,
    // Probability each level was visited at least once (TP1 implies p reached 0.5 ATR)
    pSL: Math.round((cSL / iterations) * 100),
    pTP1: Math.round((cTP1 / iterations) * 100),
    pTP2: Math.round((cTP2 / iterations) * 100),
    pTP3: Math.round((cTP3 / iterations) * 100),
    pTimeout: Math.round((cTimeout / iterations) * 100),
    strategies,
    bestStrategy: {
      name: best.name, short: best.short, split: best.split,
      expectedR: Math.round(best.eR * 100) / 100,
      // Lift vs scalping to TP1 (baseline)
      liftVsScalpR: Math.round((best.eR - strategies.find(s => s.short === 'TP1 only').eR) * 100) / 100,
    },
  };
}

// ---------- v274 — MULTI-TIMEFRAME ANALYSIS ----------
// Resamples 1H OHLC into 4H bars + checks HTF trend alignment. Professional
// traders ALWAYS confirm a signal against the higher timeframe before
// entering — going against the HTF trend is one of the biggest known
// negative-expectancy moves. The brain now does this systematically.
//
// Returns: { htfDirection: 'BUY'|'SELL'|'NEUTRAL', htfStrength: 0-100,
//            alignment: 'aligned'|'opposed'|'neutral', score: 0-100 }
//
// Used to:
//   • Cap pWin when HTF is opposed (max 60% allowed)
//   • Boost pWin when HTF is aligned + signal is high-conf
//   • Surface as a card label so user sees "4H trend opposes" or "4H aligned"
function resampleTo4H(ohlc) {
  // OHLC bars are hourly. Group 4 consecutive bars into one 4H bar.
  const out = [];
  for (let i = 0; i < ohlc.length; i += 4) {
    const chunk = ohlc.slice(i, Math.min(i + 4, ohlc.length));
    if (chunk.length < 1) continue;
    out.push({
      t: chunk[0].t,
      o: chunk[0].o,
      h: Math.max(...chunk.map(b => b.h)),
      l: Math.min(...chunk.map(b => b.l)),
      c: chunk[chunk.length - 1].c,
    });
  }
  return out;
}
function studyHigherTimeframe(ohlc, signalDirection) {
  const htf = resampleTo4H(ohlc);
  if (htf.length < 50) return { score: 50, alignment: 'unknown', reasons: ['HTF insufficient bars'] };
  const closes = htf.map(b => b.c);
  const n = closes.length - 1;
  // HTF indicators
  const e20h = ema(closes, 20)[n];
  const e50h = ema(closes, 50)[n];
  const r4h = rsi(closes, 14)[n];
  // ADX on 4H — stronger threshold needed because 4H trends are larger
  const adx4h = adx(htf.map(b => b.h), htf.map(b => b.l), closes).adx[n] || 0;
  // Determine HTF direction
  let htfDirection = 'NEUTRAL';
  let htfStrength = 50;
  const reasons = [];
  // HTF trend up: e20 > e50 AND price > e20
  if (e20h && e50h && closes[n] > e20h && e20h > e50h) {
    htfDirection = 'BUY';
    htfStrength = Math.min(100, 50 + adx4h);
    reasons.push(`4H trend UP (price > EMA20 > EMA50, ADX ${Math.round(adx4h)})`);
  } else if (e20h && e50h && closes[n] < e20h && e20h < e50h) {
    htfDirection = 'SELL';
    htfStrength = Math.min(100, 50 + adx4h);
    reasons.push(`4H trend DOWN (price < EMA20 < EMA50, ADX ${Math.round(adx4h)})`);
  } else {
    htfDirection = 'NEUTRAL';
    htfStrength = Math.max(20, 50 - adx4h);
    reasons.push(`4H ranging (ADX ${Math.round(adx4h)})`);
  }
  // Alignment with signal
  let alignment = 'neutral';
  let score = 50;
  if (htfDirection === signalDirection) {
    alignment = 'aligned';
    score = Math.min(100, 65 + adx4h);
    reasons.push(`✓ Signal direction matches 4H trend (+${score - 50})`);
  } else if (htfDirection === 'NEUTRAL') {
    alignment = 'neutral';
    score = 50;
  } else {
    // Counter-HTF
    alignment = 'opposed';
    score = Math.max(0, 40 - adx4h);
    reasons.push(`✗ Signal opposes 4H trend (${score - 50})`);
  }
  // 4H RSI sanity (overbought BUY or oversold SELL = warning)
  if (r4h != null) {
    if (signalDirection === 'BUY' && r4h > 70) {
      score = Math.max(0, score - 10);
      reasons.push(`⚠ 4H RSI overbought (${Math.round(r4h)})`);
    } else if (signalDirection === 'SELL' && r4h < 30) {
      score = Math.max(0, score - 10);
      reasons.push(`⚠ 4H RSI oversold (${Math.round(r4h)})`);
    }
  }
  return {
    htfDirection,
    htfStrength: Math.round(htfStrength),
    alignment,
    score: Math.round(score),
    adx4h: Math.round(adx4h),
    reasons,
  };
}

// ---------- v272 — BAYESIAN + WILSON STATISTICS ----------
// Brain now uses proper inference math instead of raw count averages.
//
// betaPosterior(w, l) — returns the Beta(α=w+1, β=l+1) posterior mean +
// variance. With Laplace +1 prior so small samples don't collapse to 0% or
// 100%. As samples grow, the posterior tightens around the true rate.
//
// wilsonScore(w, l, z=1.96) — Wilson score 95% confidence interval. Much
// better than normal approximation for small samples. Tells you HOW SURE
// the brain is about a WR estimate.
//
// Both functions feed:
//   • Combo WR display (with CI)
//   • Per-signal k-NN verdict (CI bounds)
//   • Calibration bucket reporting
//
// This is the mathematical foundation that makes brain estimates honest
// about their own uncertainty.
function betaPosterior(w, l) {
  const alpha = w + 1;
  const beta = l + 1;
  const total = alpha + beta;
  const mean = alpha / total;
  const variance = (alpha * beta) / (total * total * (total + 1));
  const stdDev = Math.sqrt(variance);
  return { mean, stdDev, alpha, beta };
}
function wilsonScore(w, l, z = 1.96) {
  const n = w + l;
  if (n === 0) return { lower: 0, upper: 1, p: 0.5 };
  const p = w / n;
  const denom = 1 + z * z / n;
  const center = (p + z * z / (2 * n)) / denom;
  const halfWidth = (z * Math.sqrt((p * (1 - p) + z * z / (4 * n)) / n)) / denom;
  return {
    lower: Math.max(0, center - halfWidth),
    upper: Math.min(1, center + halfWidth),
    p,
    width: halfWidth * 2,
  };
}

// ---------- v267 — CHART STUDY ----------
// Before any signal is allowed, the brain actually LOOKS AT THE CHART. Scores
// 7 chart-quality dimensions (0–100 total) — if the score is too low, the
// signal is rejected EVEN IF strategies fired. This is the "study the chart
// first" gate the user asked for: visual structural reasoning, not just
// pattern detection.
//
// Returns: { score, reasons[], ok }
//
// Dimensions:
//   1. Trend cleanliness — last 20 bars, % closing in signal direction (20pt)
//   2. Pullback proximity — distance from EMA20 in ATRs, near = good (15pt)
//   3. Candle conviction — last 5 bars, body/range ratio (15pt)
//   4. Compression — recent range / 20-bar range, tight = setup (10pt)
//   5. HTF alignment — EMA50 vs EMA200 matching direction (20pt)
//   6. Rejection wicks — last 3 candles, wicks pointing right way (10pt)
//   7. Momentum alignment — RSI vs price recent movement (10pt)
//
// Pass threshold: 55/100. Below = chart isn't ready, skip signal.
function studyChart(ohlc, direction, atrV) {
  const n = ohlc.length - 1;
  if (n < 60) return { score: 0, reasons: ['insufficient bars'], ok: false };
  const closes = ohlc.map(b => b.c);
  const highs = ohlc.map(b => b.h);
  const lows = ohlc.map(b => b.l);
  const opens = ohlc.map(b => b.o);
  const isBuy = direction === 'BUY';
  const reasons = [];
  let score = 0;

  // 1. Trend cleanliness — count last-20 bars closing in trend direction
  let trendCount = 0;
  for (let i = n - 19; i <= n; i++) {
    if (i < 1) continue;
    if (isBuy && closes[i] > closes[i - 1]) trendCount++;
    else if (!isBuy && closes[i] < closes[i - 1]) trendCount++;
  }
  const trendPct = trendCount / 20;
  const trendPts = Math.round(Math.min(20, trendPct * 28));
  score += trendPts;
  reasons.push(`Trend clean: ${trendCount}/20 bars in direction (+${trendPts})`);

  // 2. Pullback proximity — current price distance from EMA20 in ATRs
  const e20arr = ema(closes, 20);
  const e20 = e20arr[n];
  let pullbackPts = 0;
  if (e20 && atrV > 0) {
    const distAtrs = Math.abs(closes[n] - e20) / atrV;
    // Sweet spot: 0.3–1.2 ATR from EMA20 (clean pullback, not extended)
    if (distAtrs >= 0.3 && distAtrs <= 1.2) pullbackPts = 15;
    else if (distAtrs >= 0.15 && distAtrs <= 1.8) pullbackPts = 8;
    else if (distAtrs < 0.15) pullbackPts = 4; // too close — no entry edge
  }
  score += pullbackPts;
  reasons.push(`Pullback to EMA20 (+${pullbackPts})`);

  // 3. Candle conviction — last 5 bars body/range ratio
  let bodySum = 0, rangeSum = 0;
  for (let i = n - 4; i <= n; i++) {
    if (i < 0) continue;
    const rng = highs[i] - lows[i];
    const body = Math.abs(closes[i] - opens[i]);
    rangeSum += rng;
    bodySum += body;
  }
  const conviction = rangeSum > 0 ? bodySum / rangeSum : 0;
  const convPts = Math.round(Math.min(15, conviction * 22));
  score += convPts;
  reasons.push(`Candle conviction: ${Math.round(conviction*100)}% body (+${convPts})`);

  // 4. Compression — recent 5-bar range vs 20-bar range
  let r5 = 0, r20 = 0;
  for (let i = n - 4; i <= n; i++) if (i >= 0) r5 += highs[i] - lows[i];
  for (let i = n - 19; i <= n; i++) if (i >= 0) r20 += highs[i] - lows[i];
  const compression = r20 > 0 ? r5 / r20 : 1;
  // Compression < 0.30 = very tight, primed to break.
  // 0.30-0.45 = healthy compression. >0.45 = expanding/chaotic.
  let compPts = 0;
  if (compression <= 0.30) compPts = 10;
  else if (compression <= 0.45) compPts = 7;
  else if (compression <= 0.60) compPts = 3;
  score += compPts;
  reasons.push(`Compression ${Math.round(compression*100)}% (+${compPts})`);

  // 5. HTF alignment — EMA50 vs EMA200
  const e50 = ema(closes, 50)[n];
  const e200 = ema(closes, 200)[n];
  let htfPts = 0;
  if (e50 && e200) {
    const htfBull = e50 > e200;
    if ((isBuy && htfBull) || (!isBuy && !htfBull)) htfPts = 20;
    else htfPts = -5; // counter-trend penalty (kept negative on purpose)
  }
  score += htfPts;
  reasons.push(`HTF alignment (EMA50 vs EMA200) (+${htfPts})`);

  // 6. Rejection wicks — last 3 candles, wick on opposite side = rejection
  let wickPts = 0;
  for (let i = n - 2; i <= n; i++) {
    if (i < 0) continue;
    const body = Math.abs(closes[i] - opens[i]);
    const lowerWick = Math.min(closes[i], opens[i]) - lows[i];
    const upperWick = highs[i] - Math.max(closes[i], opens[i]);
    if (isBuy && lowerWick > body * 1.2) wickPts += 3; // rejection of lows on BUY
    if (!isBuy && upperWick > body * 1.2) wickPts += 3; // rejection of highs on SELL
  }
  wickPts = Math.min(10, wickPts);
  score += wickPts;
  reasons.push(`Rejection wicks (+${wickPts})`);

  // 7. Momentum alignment — RSI direction over last 5 bars
  const rsiArr = rsi(closes);
  let momPts = 0;
  if (rsiArr[n] != null && rsiArr[n - 5] != null) {
    const rsiDir = rsiArr[n] - rsiArr[n - 5];
    if ((isBuy && rsiDir > 0) || (!isBuy && rsiDir < 0)) momPts = 10;
    else if (Math.abs(rsiDir) < 2) momPts = 4; // flat — neutral
  }
  score += momPts;
  reasons.push(`Momentum (RSI) (+${momPts})`);

  const ok = score >= 55;
  return { score: Math.max(0, Math.min(100, score)), reasons, ok };
}

// ---------- Strict analysis (matches client Best Setup gates) ----------
// v218 — takes optional brainTopWinners set to bias detection toward known
// winning patterns. If the resulting combo matches a top winner, thresholds
// are relaxed so we don't lose the signal to noise filters.
function strictAnalyze(pair, ohlc, brainTopWinners) {
  if (ohlc.length < 60) return null;
  // v470 — ANALYSE CLOSED CANDLES ONLY.
  //
  // The last bar from any feed is the hour currently in progress. v268 added a
  // walk-back that moves the index `n` off a degenerate final bar, and that
  // protects the entry price — but it does not protect the analysis. Several
  // strategies read `ohlc.slice(n - k, n + 1)`, and with `n` walked back by one
  // that `n + 1` reaches straight into the forming bar again.
  //
  // Measured on live data, the leak changes what fires: gold read 3 strategies
  // with the partial bar and 4 without, ETH 3 against 6. Those are the same
  // setups being judged against a candle that has not finished printing, so a
  // strategy can switch on and off as the hour fills in. That is repainting,
  // and it is one reason cards appear and vanish.
  //
  // Trailing bars whose interval has not elapsed are dropped before anything
  // reads them. Entry still comes from the most recent CLOSED candle, which is
  // what a trader could actually have acted on.
  {
    const gaps = [];
    for (let i = Math.max(1, ohlc.length - 40); i < ohlc.length; i++) {
      const g = ohlc[i].t - ohlc[i - 1].t;
      if (g > 0) gaps.push(g);
    }
    if (gaps.length) {
      gaps.sort((a, b) => a - b);
      const interval = gaps[Math.floor(gaps.length / 2)];
      const now = Date.now();
      let end = ohlc.length;
      // Drop from the end while the bar's own interval has not yet completed.
      while (end > 60 && (now - ohlc[end - 1].t) < interval) end--;
      if (end < ohlc.length) ohlc = ohlc.slice(0, end);
    }
  }
  if (ohlc.length < 60) return null;
  const closes = ohlc.map(b => b.c), highs = ohlc.map(b => b.h), lows = ohlc.map(b => b.l);
  // v268/v269c — DEGENERATE-BAR WALK-BACK. Yahoo sometimes returns 5+
  // tick-level "last bars" with range=0 stacked at the end (forming hour
  // not closed yet). Walk back up to 10 bars looking for a healthy one
  // (range ≥ 15% of recent avg). If nothing healthy, bail.
  let n = closes.length - 1;
  const avgRange = (() => {
    let s = 0, c = 0;
    // Use 30-bar lookback for the baseline so the average is robust
    for (let i = Math.max(0, n - 30); i < n; i++) {
      const r = highs[i] - lows[i];
      if (r > 0) { s += r; c++; }
    }
    return c > 0 ? s / c : 0;
  })();
  for (let k = 0; k < 10; k++) {
    const rng = highs[n] - lows[n];
    if (rng >= avgRange * 0.15) break;
    if (n <= 0) break;
    n--;
  }
  // If we walked 10 bars and still find degenerate data, this pair is dead.
  if ((highs[n] - lows[n]) < avgRange * 0.10) return null;
  const cur = closes[n];
  const r = rsi(closes)[n];
  const m = macd(closes);
  const e20 = ema(closes, 20)[n], e50 = ema(closes, 50)[n], e200 = ema(closes, 200)[n];
  const atrSeries = atr(highs, lows, closes);
  const atrV = atrSeries[n];
  const ad = adx(highs, lows, closes).adx[n] || 0;
  // v238 — Compute recent ATR average so we can detect EXPANDING VOLATILITY
  // (current ATR > recent average) — the precondition for a "big pips" move.
  // Look back 20 bars to avoid one-bar spikes dominating.
  let atrExpansion = 1;
  if (atrV) {
    const lookback = atrSeries.slice(Math.max(0, n - 20), n).filter(v => v != null);
    const recentAvg = lookback.length ? lookback.reduce((a, b) => a + b, 0) / lookback.length : atrV;
    atrExpansion = recentAvg > 0 ? atrV / recentAvg : 1;
  }

  let bull = 0, bear = 0;
  // RSI: strict — only count strong oversold/overbought as votes
  if (r < 35) bull++;
  else if (r > 65) bear++;
  // MACD: strict — both line position AND histogram direction agree
  if (m.line[n] > m.signal[n] && m.hist[n] > 0) bull++;
  else if (m.line[n] < m.signal[n] && m.hist[n] < 0) bear++;
  // Full EMA stack alignment
  if (cur > e20 && e20 > e50 && e50 > e200) bull++;
  else if (cur < e20 && e20 < e50 && e50 < e200) bear++;
  // Short-term trend
  if (e20 > e50) bull++; else if (e20 < e50) bear++;

  // Pattern strategies — additional votes only when fired (legacy)
  const stratVotes = [];
  const eng = detectEngulfing(ohlc);
  if (eng) { stratVotes.push(eng); if (eng === 'bullish') bull++; else bear++; }
  const sweep = detectLiquiditySweep(ohlc);
  if (sweep) { stratVotes.push(sweep); if (sweep === 'bullish') bull++; else bear++; }
  const turtle = detectTurtle(ohlc);
  if (turtle) { stratVotes.push(turtle); if (turtle === 'bullish') bull++; else bear++; }

  // v186 — also probe the 5 named strategies (ICT, ORB, SMC, Trend, Momentum)
  // in the bull and bear directions. Each one that fires in the leading
  // direction adds to stratVotes so the final `strategies` count reflects
  // genuine strategy alignment, not just candle patterns. This fixes the
  // push pipeline gate (strategies >= 2) which was almost never met before.
  const _tentativeDir = bull > bear ? 'BUY' : (bear > bull ? 'SELL' : null);
  const namedStrats = [];
  // v325 — Detect current market regime for weighted voting.
  const regimeInfo = _detectRegime(ohlc);
  if (_tentativeDir) {
    if (_momentumStrategy(ohlc, _tentativeDir))  namedStrats.push('MOMENTUM');
    if (_smcStrategy(ohlc, _tentativeDir))       namedStrats.push('SMC');
    if (_orbStrategy(ohlc, _tentativeDir))       namedStrats.push('ORB');
    if (_ictStrategy(ohlc, _tentativeDir, pair)) namedStrats.push('ICT');
    if (_trendStrategy(ohlc, _tentativeDir))     namedStrats.push('TREND');
    // v317 — 3 new textbook strategies added to the confluence vote
    if (_bollingerStrategy(ohlc, _tentativeDir)) namedStrats.push('BOLLINGER');
    if (_macdStrategy(ohlc, _tentativeDir))      namedStrats.push('MACD');
    if (_vwapStrategy(ohlc, _tentativeDir))      namedStrats.push('VWAP');
    // v324 — Pro-trader layer (4 new strategies)
    if (_rsiDivergenceStrategy(ohlc, _tentativeDir))    namedStrats.push('DIVERGENCE');
    if (_fibonacciStrategy(ohlc, _tentativeDir))        namedStrats.push('FIB');
    if (_supportResistanceStrategy(ohlc, _tentativeDir)) namedStrats.push('SR');
    // v341 — Institutional-grade patterns
    if (_ichimokuStrategy(ohlc, _tentativeDir))    namedStrats.push('ICHIMOKU');
    if (_wyckoffStrategy(ohlc, _tentativeDir))     namedStrats.push('WYCKOFF');
    if (_orderBlockStrategy(ohlc, _tentativeDir))  namedStrats.push('ORDER_BLOCK');
    // v343 — Documented-winner patterns (Bulkowski, Brooks, Raschke, ICT)
    if (_threeBarContinuationStrategy(ohlc, _tentativeDir)) namedStrats.push('THREE_BAR');
    if (_failedBreakoutStrategy(ohlc, _tentativeDir))       namedStrats.push('TURTLE_SOUP');
    if (_breakoutRetestStrategy(ohlc, _tentativeDir))       namedStrats.push('BREAKOUT_RETEST');
    if (_silverBulletStrategy(ohlc, _tentativeDir))         namedStrats.push('SILVER_BULLET');
    // v325 — WEIGHTED VOTING. Each strategy contributes based on how well
    // it works in the current regime. TREND gets 1.5× vote in TRENDING
    // markets, 0.6× in RANGING; SR gets 1.5× in RANGING, 0.6× in TRENDING.
    // Fractional votes handled by scaling bull/bear proportionally.
    const weights = regimeInfo.weights || {};
    for (const strat of namedStrats) {
      const w = weights[strat] != null ? weights[strat] : 1.0;
      if (_tentativeDir === 'BUY') bull += w;
      else bear += w;
    }
    // Stash names on stratVotes-equivalent counter
    stratVotes.push(...namedStrats.map(() => _tentativeDir === 'BUY' ? 'bullish' : 'bearish'));
  }

  const total = bull + bear;
  // v269b — was `if (total < 2) return null`. Quiet markets often produce
  // total = 0 or 1 — that killed the entire signal pool. Now we ACCEPT
  // total ≥ 1 (any directional bias) and mark low-conviction signals as
  // weakSignal: true so the feed gets candidates even in dead markets. The
  // Brain Gate still filters by pWin/edge so junk doesn't reach the user.
  if (total < 1) return null;

  const direction = bull > bear ? 'BUY' : 'SELL';
  const winners = direction === 'BUY' ? bull : bear;
  const agreement = total > 0 ? winners / total : 0.5;
  // Quiet-market signals get flagged so the UI can label them appropriately
  const weakSignal = total < 3;

  // v218 — Check if this pattern matches a brain top-WR combo BEFORE applying
  // filters. If yes, we'll relax thresholds so high-conviction patterns the
  // brain has proven aren't lost to noise filters.
  const tentativeDir = bull > bear ? 'BUY' : (bear > bull ? 'SELL' : null);
  const tentativeCombo = tentativeDir
    ? `${tentativeDir}_${namedStrats.slice().sort().join('+')}`
    : null;
  let isEliteBrainPattern = false;
  let eliteBrainWR = null;
  if (tentativeCombo && brainTopWinners && Array.isArray(brainTopWinners)) {
    const match = brainTopWinners.find(t => t.k === tentativeCombo);
    if (match && match.n >= 20 && match.wr >= 0.65) {
      isEliteBrainPattern = true;
      eliteBrainWR = match.wr;
    }
  }

  // Relax filters if this is an elite brain-blessed pattern
  // v268c/v269b — Floors lowered further. Quiet-market weakSignal candidates
  // get the most permissive gates so we always have something in the feed.
  // v316 — BTC-specific ADX floor of 8 (was 12). BTC frequently trades
  // in lower-ADX regimes than gold (which has more news-driven moves)
  // and was producing zero candidates because ADX 10-11 is common.
  const isBTCPair = pair === 'BTC/USD';
  const minAgreement = isEliteBrainPattern ? 0.45 : (weakSignal ? 0.50 : (isBTCPair ? 0.50 : 0.55));
  const minADX = isEliteBrainPattern ? 8 : (weakSignal ? 8 : (isBTCPair ? 8 : 12));
  if (agreement < minAgreement) return null;
  if (ad < minADX) return null;

  // v474 — THE SESSION WAS READ FROM THE WALL CLOCK, NOT THE CANDLE.
  //
  // This asked what time it is right now and judged the bar against that. The
  // bar has its own timestamp, and the two are rarely the same: measured live,
  // the newest gold candle was 06:15 UTC while the process ran at 07:42, so a
  // pre-London bar was being marked as inside the London killzone purely
  // because of when the scan happened to run.
  //
  // That flag is not cosmetic. It swings confidence by 8 points (+5 inside,
  // -3 outside), it hard-rejects signals outside a killzone when ADX is below
  // the floor, it gates the elite-pattern and big-move classifications, and
  // it is the `inKillzone` field the app requires for a PRO badge. So the same
  // candle produced a different verdict depending on the hour the workflow
  // fired — and in any historical evaluation every bar was judged against
  // today's clock.
  // v476 — the session that matters is the one you ENTER in, not the one the
  // candle formed in.
  //
  // v474 fixed this reading the wall clock instead of the bar. v470 separately
  // stopped analysing the still-forming candle, which is also right. Together
  // they were wrong: the newest CLOSED bar is always the previous hour, so at
  // 12:30 UTC — squarely inside the London/NY killzone — the engine judged the
  // 11:00 candle and reported inKillzone=false on every signal. The whole
  // window was shifted an hour late, and signals fired during the killzone
  // were marked outside it, losing the +5 confidence, tripping the
  // outside-killzone ADX rejection, and blocking the PRO badge.
  //
  // A signal on a closed bar is entered when that bar closes, so the entry
  // falls in the FOLLOWING hour. Evaluating the session at bar close is
  // correct live and stays correct in replay, because it is derived from the
  // bar rather than from the clock.
  const _barInterval = (n >= 1 && ohlc[n].t && ohlc[n - 1].t)
    ? (ohlc[n].t - ohlc[n - 1].t) : 3600000;
  const _entryT = ohlc[n] && ohlc[n].t
    ? new Date(ohlc[n].t + _barInterval)   // when this bar closes = when you enter
    : new Date();
  const h = _entryT.getUTCHours();
  const min = _entryT.getUTCMinutes();
  const inKZ = (h >= 7 && h < 10) || (h >= 12 && h < 15);
  // v337 — SESSION-BOUNDARY BLOCK. The last 4 signals showed a clear
  // pattern: signals firing within ±15 min of London open (07:00 UTC) or
  // NY open (12:00 UTC) got immediate-rejection whipsaws. Block signals
  // in those danger windows unless it's a truly elite setup.
  const minutesFromLondonOpen = Math.abs((h * 60 + min) - (7 * 60));
  const minutesFromNyOpen = Math.abs((h * 60 + min) - (12 * 60));
  const inWhipsawWindow =
    (minutesFromLondonOpen <= 15) || (minutesFromNyOpen <= 15);
  if (inWhipsawWindow && !isEliteBrainPattern && ad < 30) {
    return null;  // block pre-session whipsaw signals
  }
  // v446 — THE CONFIDENCE SCORE WAS BUILT OUT OF THE THINGS THAT LOSE.
  //
  // Measured by replaying this exact function over 14,762 signals across 10
  // instruments and 2.8 years of hourly bars (managed ladder, no lookahead):
  //
  //     ADX 30+          -0.052R over 5,445 signals   <- adxBonus added +4
  //     4 strategies     -0.058R over 3,416 signals   <- stratBonus added +6
  //     7 strategies     -0.102R over   589 signals
  //     2 strategies     +0.022R over 1,827 signals
  //
  // Both bonuses paid points for properties that predict WORSE outcomes, so
  // the resulting number ranked signals upside down: the 90-99 bucket
  // returned -0.046R and the 70-79 bucket +0.135R. Across the whole sample
  // correlation(confidence, R) = -0.010 — it carried no information at all,
  // while being displayed to the user as a probability.
  //
  // Both bonuses are removed. minConf drops by the same amount they used to
  // contribute so signal flow is unchanged — this re-ranks, it does not
  // tighten. `agreement` is a real measurement of indicator consensus and is
  // kept as the base; it simply is not a win probability, and is no longer
  // inflated to look like one.
  const baseConf = Math.round(agreement * 100);
  const sessionBoost = inKZ ? 5 : -3;
  // v218 — elite brain pattern bonus added to base confidence
  const elitePatternBonus = isEliteBrainPattern ? 8 : 0;
  const confidence = Math.max(0, Math.min(99, baseConf + sessionBoost + elitePatternBonus));

  // v218 — relaxed confidence/ADX floors for elite brain patterns
  // v268c/v269b — quiet-market candidates use the lowest floors so they make
  // it past the analyzer into the brain gate (which is the real quality filter).
  // v446 — floors lowered by 6 to match the removed stratBonus, so the same
  // population of setups still reaches the gate. The old +4 adxBonus only
  // applied to ADX 30+, which is the bucket that loses, so it is not
  // compensated for — those signals were riding a bonus they had not earned.
  const minConf = isEliteBrainPattern ? 34 : (weakSignal ? 42 : (isBTCPair ? 44 : 49));
  // v316 — BTC also gets a lower outside-killzone ADX floor. BTC trades 24/7
  // and non-killzone hours are still active markets for crypto (unlike forex).
  const minAdxOutsideKZ = isEliteBrainPattern ? 8 : (weakSignal ? 10 : (isBTCPair ? 10 : 14));
  if (confidence < minConf) return null;
  if (!inKZ && ad < minAdxOutsideKZ) return null;

  // Server-side "extreme": much tighter
  let tier = 'best';
  if (confidence >= 88 && ad >= 32 && inKZ && stratVotes.length >= 2 && agreement >= 0.85) {
    tier = 'extreme';
  }

  // v188 — gold uses 2 digits ($XXXX.XX format), JPY 3, forex 5
  const isGold = pair === 'XAU/USD' || pair === 'GOLD';
  const digits = isGold ? 2 : (pair.includes('JPY') ? 3 : 5);
  const r5 = (v) => Number(v.toFixed(digits));

  // v238 — HIGH-PIPS / BIG-RUN detection. When the move-quality stack lines up
  // (strong trend, killzone, expanding volatility, multi-strategy confluence)
  // the market is set up for a sustained directional push — not a scalp. In
  // that regime, stretch TP2/TP3 so we capture the FULL move instead of
  // taking profits at standard 2R/3R and watching another 50 pips fly past.
  //
  // Criteria (must hit ALL):
  //   • ADX ≥ 28          — confirmed trending environment
  //   • inKZ              — London or NY killzone, where institutions move
  //   • atrExpansion ≥ 1  — current volatility ≥ recent 20-bar average
  //   • stratVotes ≥ 2    — multiple independent strategies confirming
  const bigMove = ad >= 28 && inKZ && atrExpansion >= 1.0 && stratVotes.length >= 2;

  // v309 — BIG MOVE HUNT TIER. User wants 500-1000+ pip trades. Real
  // setups exist (major breakouts, trending runs) but require MUCH
  // stronger context than bigMove:
  //   • ADX ≥ 32 (very strong trend)
  //   • ATR expansion ≥ 1.4 (volatility genuinely picking up)
  //   • Multi-strategy 3+ confirming (institutional confluence)
  //   • In killzone (institutional volume window)
  // Signals meeting these get TP3 stretched to 8R (was 5R bigMove) so
  // when the setup DOES fire, the target actually reaches 500-1000 pips.
  const bigMoveHunt = ad >= 32 && inKZ && atrExpansion >= 1.4 && stratVotes.length >= 3;

  // v298 — R:R FIX. TP1 was 0.5R (half the SL distance).
  // v309 — Extended TP3 for BIG MOVE HUNT tier.
  // v322 — TPs now DECOUPLED from SL. When smart-SL is tighter (structure
  // based), TPs stay at high ATR-based absolute pips — the R:R becomes
  // AMAZING (e.g. 0.5R risk, 5R reward). User asked for "high TPs".
  //
  // TP multipliers (of ATR — absolute pip target):
  //   TP1  1.5×ATR  → decent first target
  //   TP2  3.0×ATR standard  / 4.5×ATR bigMove  / 6.0×ATR hunt
  //   TP3  5.0×ATR standard  / 7.5×ATR bigMove  / 10.0×ATR hunt
  // v395 — TP multipliers boosted for higher-pip targets.
  //   normal: TP1 1.5→2, TP2 3→4, TP3 5→7  (40% more pips on TP3)
  //   bigMove: TP2 4.5→6, TP3 7.5→10.5     (40% more pips)
  //   bigMoveHunt: TP2 6→8, TP3 10→14      (40% more pips)
  // v444 — ladder re-fitted to the 2.5 ATR stop.
  //
  // With the wider stop, TP1 at 2.0 ATR is only 0.80R, which fails the
  // tp1 >= 0.95R validator below — every signal would have been rejected.
  // Rather than weaken the validator, the ladder moves to where the price
  // action actually is. Measured over 5,963 signals:
  //
  //   SL 2.5   TP (2, 4, 7)     TP1 0.80R   +0.106R   REJECTED by validator
  //   SL 2.5   TP (2.5, 5, 7)   TP1 1.00R   +0.114R
  //   SL 2.5   TP (2.5, 5, 8)   TP1 1.00R   +0.120R
  //   SL 2.5   TP (2.5, 5, 9)   TP1 1.00R   +0.128R   <- chosen
  //   SL 1.5   TP (2, 4, 7)     TP1 1.33R   +0.072R   (what was live)
  //
  // v450 — TP1 WAS PINNED TO THE STOP DISTANCE. THAT WAS A REGRESSION.
  //
  // v444 widened the stop to atrV * 2.5 but left tp1Mult at 2.5, so whenever
  // the ATR term set the stop — the common case — tp1Dist came out EXACTLY
  // equal to slDist. Every signal offered 1.00R at the first target: risk 36
  // pips to make 36. Under the plan on the card that banks a third at TP1,
  // the first exit returned 0.33R. That is what "small pips" was.
  //
  // Measured by replaying this function over real hourly bars, 10 instruments,
  // 2.8 years, managed ladder, no lookahead:
  //
  //                        median TP1   FX pips   strike   avg win   expectancy
  //   tp1 2.5x (before)        1.00R        32     46.1%    +1.09R   -0.0205R
  //   tp1 4.0x (now)           1.58R        49     41.5%    +1.33R   +0.0015R
  //
  // The old ladder's 95% CI was [-0.037, -0.003] — it excluded zero on the
  // losing side, so it was measurably negative rather than merely unproven.
  // The new one is [-0.014, +0.017]. This removes a measured loss; it does
  // NOT create an edge, and the interval still contains zero.
  //
  // Targets are hit less often, as they must be when they sit further away —
  // strike falls 46% to 42% — but each winner is worth more, and the first
  // target is finally a real multiple of the risk taken to reach it.
  // Spacing keeps the three targets distinct rather than bunching TP1 and
  // TP2 together.
  const tp1Mult = 4.0;
  const tp2Mult = bigMoveHunt ? 11.0 : (bigMove ? 9.0 : 7.0);
  const tp3Mult = bigMoveHunt ? 18.0 : (bigMove ? 14.0 : 11.0);

  const pipSize = isGold ? 0.1
    : pair === 'BTC/USD' ? 1
    : pair === 'ETH/USD' ? 0.1
    : pair === 'SOL/USD' ? 0.01
    : pair.includes('JPY') ? 0.01
    : 0.0001;

  // v322 — SMART SL SIZING. Use the TIGHTER of three:
  //   1. Volatility-based:  1.5 × ATR (current default)
  //   2. Structure-based:   distance to recent swing high/low + 0.25×ATR buffer
  //   3. Per-pair max cap:  absolute ceiling as % of price (safety net)
  //
  // Why: during news spikes ATR balloons and 1.5×ATR becomes an unnecessarily
  // wide SL — risking 3× normal per trade. Structure-based SL uses the
  // recent swing that price would need to break to invalidate the setup —
  // which is the CORRECT technical SL, not just a volatility guess.
  // The per-pair cap is a safety net so we never risk > 1% of price.

  // v444 — 1.5 -> 2.5 ATR. THIS is the generator that produces the signals
  // users actually trade; v441 only corrected predict-next.js, so the stop
  // fix never reached the live feed. Same excursion evidence, 5,963 signals:
  //
  //   MAE p25 1.54 / median 1.74 / p75 2.12 ATR   vs a stop at ~1.47 ATR
  //   stop 1.5 ATR -> hit on 80.8% of trades
  //   stop 2.5 ATR -> hit on 14.1%
  //   expectancy   +0.073R -> +0.106R
  //
  // 31% of stopped-out trades had already run 2+ ATR in profit before
  // reversing: they reached target territory and were closed by a stop
  // sitting inside ordinary noise.
  // v462 — STOP TIGHTENED 2.5 -> 1.75 ATR (0.7x).
  //
  // Re-walked 159 tracked setups on real bars across a grid of stop widths and
  // target ladders. Tightening the stop improved expectancy at EVERY ladder
  // tested, without exception, because the targets move in with it and get
  // reached far more often:
  //
  //   stop 1.0x · TP 0.4/0.8/1.5   none 38.4%  TP3  8.8%   -0.129R
  //   stop 0.7x · TP 0.4/0.8/1.5   none 32.7%  TP3 18.9%   -0.025R
  //   stop 0.5x · TP 0.4/0.8/1.5   none 32.1%  TP3 22.6%   +0.017R
  //
  // The 0.5x line is the only positive figure this project has produced — but
  // it is an artifact of a simulation that ignores the spread. At half stop,
  // TP1 is a median of 6 pips on FX, and a 1-1.5 pip spread is a fifth of
  // that. Charging the real spread:
  //
  //   stop 1.0x  -0.209R      stop 0.7x  -0.140R      stop 0.5x  -0.143R
  //
  // 0.7x is chosen over 0.5x because they are level on expectancy while 0.7x
  // keeps TP1 at ~8.5 pips instead of 6, so a normal spread widening cannot
  // swallow the target. This changes geometry only — no gate, no filter, and
  // no change to which setups fire.
  // v610 — widened from 1.75 after measuring the cost model properly.
  //
  // Cost in R is spread DIVIDED BY STOP DISTANCE, not a flat figure. Every
  // backtest in this project charged a flat 0.02R regardless of stop width,
  // which penalised wide stops exactly as much as tight ones. Corrected, a
  // 3x ATR stop pays roughly half the relative cost of a 1.5x stop, and the
  // measured ranking changed completely: all ten best exit schemes use 3x ATR.
  //
  // Against the shipped 1.75x setting, on 7,070 of the engine's own entries
  // with the entries held constant so only the exit varied:
  //
  //     split       1.5x ATR     3.0x ATR    difference
  //     train        -0.0478      +0.0106      +0.0584
  //     validate     -0.1063      +0.0110      +0.1173
  //     sealed       -0.0629      -0.0272      +0.0357
  //
  // Better in all three splits, and positive in two of them. This does NOT make
  // the system profitable — the sealed interval still includes zero — but it is
  // a consistent improvement with a mechanical reason, so it ships.
  const atrSlDist = atrV * 3.0;

  // Structure-based SL: distance to swing extreme from last 20 bars + buffer
  const lookback = Math.min(20, ohlc.length - 1);
  const recentBars = ohlc.slice(-lookback);
  const swingLow = Math.min(...recentBars.map(b => b.l));
  const swingHigh = Math.max(...recentBars.map(b => b.h));
  const buffer = atrV * 0.25;  // small buffer past swing so wick doesn't stop us out
  let structureSlDist;
  if (direction === 'BUY') {
    // SL below recent swing low, but only if that's closer than 1.5×ATR
    const distToSwingLow = cur - swingLow + buffer;
    structureSlDist = distToSwingLow;
  } else {
    // SL above recent swing high, but only if that's closer than 1.5×ATR
    const distToSwingHigh = swingHigh - cur + buffer;
    structureSlDist = distToSwingHigh;
  }
  // Structure SL must be at least 0.5×ATR (avoid stops-too-tight noise)
  structureSlDist = Math.max(structureSlDist, atrV * 0.5);

  // Per-pair absolute cap as % of price — a safety net for volatility spikes.
  //
  // v610 — THE CAP WAS NOT A SAFETY NET, IT WAS THE STOP. Measured against
  // current ATR on every instrument, these fixed percentages bound routinely on
  // the most volatile ones, clamping the stop far below what the ATR logic
  // intended:
  //
  //     SOL/USD   wanted 1.415% of price, capped at 0.40%  -> 28% of intended
  //     XRP/USD   wanted 1.536%,          capped at 0.40%  -> 26%
  //     XAG/USD   wanted 1.201%,          capped at 0.80%  -> 67%
  //     NAS100    wanted 0.666%,          capped at 0.60%
  //     US30      wanted 0.545%,          capped at 0.50%
  //
  // A stop clamped to a quarter of its intended width is hit by ordinary noise,
  // closes quickly, and frees the engine to fire again — which is exactly what
  // the replay showed: SOL fired 4,968 signals and XRP 4,596 against about 500
  // for the majors. The cap was manufacturing churn on precisely the
  // instruments it was supposed to protect.
  //
  // A percentage of price cannot do this job, because what counts as an extreme
  // stop depends on volatility, which is what ATR already measures. The cap is
  // now expressed in ATR: it still catches a genuine spike, and it no longer
  // binds in ordinary conditions.
  const atrCapMult = 4.5;
  const pctFloor = isGold ? 0.008
    : pair === 'BTC/USD' ? 0.020
    : pair === 'ETH/USD' ? 0.025
    : pair.includes('JPY') ? 0.005
    : pair === 'US30' ? 0.005
    : pair === 'NAS100' ? 0.006
    : 0.004;
  // Whichever is LARGER: the old percentage, or 4.5x ATR. The percentage still
  // protects a quiet instrument; ATR protects a volatile one.
  const capSlDist = Math.max(cur * pctFloor, atrV * atrCapMult);

  // v444 — was "use the TIGHTEST valid SL". That objective is wrong here and
  // it also silently defeated the widening above: under Math.min(), raising
  // the ATR term changes nothing whenever the swing happens to sit nearer,
  // so the measured improvement would never appear in a live signal.
  //
  // A tighter stop is not a safer trade in this system — it is a trade that
  // gets closed by noise before it can work. ATR is now the FLOOR, structure
  // may only widen it (respect a swing that sits further out), and the
  // per-pair percentage stays a hard ceiling against volatility spikes.
  const slDist = Math.min(Math.max(atrSlDist, structureSlDist), capSlDist);

  const slMethod = slDist === capSlDist ? 'capped'
    : slDist === structureSlDist ? 'structure (beyond ATR floor)'
    : 'atr-floor';

  // v322b — TPs stay at ATR-based absolute pips (HIGH). SL got tight (smart
  // sizing), TPs stay high. R:R is now better than ever — tight risk,
  // big reward.
  // v450 — TP1 IS GUARANTEED TO BE WORTH THE RISK, NOT JUST ON AVERAGE.
  //
  // Raising tp1Mult alone fixed the median but not the worst cases: the stop
  // is min(max(atr, structure), cap), so when a wide swing sets the stop by
  // structure it swallowed the wider target and TP1 landed back near 1.0R.
  // Taking the larger of the two makes the first target a real multiple of
  // whatever the stop actually ended up being.
  //
  //                              median TP1   10th pct   FX pips   expectancy
  //   v444                          1.00R       0.99R       32      -0.0205R
  //   tp1 4x ATR only               1.58R       1.09R       49      +0.0015R
  //   this (max of the two)         1.57R       1.30R       53      +0.0127R
  //
  // The tenth percentile is the number that matters here: before, one signal
  // in ten offered essentially 1.0R at the first target. Now the weakest
  // tenth still offers 1.3R.
  // v458 — TARGETS GO WHERE PRICE ACTUALLY GOES.
  //
  // v450 pushed TP1 out to 1.3R chasing bigger pips. Measured against 155
  // tracked setups on real bars, that made the targets close to unreachable:
  //
  //   price ran >= 0.5R  34.8% of the time
  //   price ran >= 1.0R  17.4%
  //   price ran >= 1.3R   6.5%   <- where TP1 was placed
  //   median favourable move: 0.29R
  //
  // Re-walking those same setups (same entries, same stops, only the targets
  // moved) shows what that cost:
  //
  //   ladder              none    TP1    TP2    TP3     avg R
  //   1.3 / 2.4 / 3.7    85.2%  12.9%   1.9%   0.0%   -0.494R
  //   0.4 / 0.8 / 1.5    36.8%  35.5%  18.7%   9.0%   -0.123R
  //
  // TP3 had never once been reached at the old distance. The ladder below is
  // set as multiples of the real risk rather than of ATR, so the relationship
  // holds whatever sets the stop. This changes NO entry logic and filters out
  // no signals — the same setups fire, their targets are simply placed where
  // this engine's moves actually reach.
  // v466 — THE LADDER HAD TO PAY MORE THAN IT COULD LOSE.
  //
  // v458 set these at 0.4 / 0.8 / 1.5 because v450's targets were never
  // reached — TP3 hit 0.0%. Making them reachable was right; making them
  // reachable by putting TP1 and TP2 INSIDE the stop was not. Under the v442
  // managed ladder (a third banked at each target) that geometry paid:
  //
  //     perfect trade, all three targets  =  (0.4+0.8+1.5)/3  =  +0.900R
  //     full loss                                            =  -1.000R
  //
  // The best possible outcome was smaller than the worst possible outcome. No
  // entry signal, however good, can win against that — a trade that hit TP1
  // and reversed banked +0.133R, so it took seven and a half of them to pay
  // for one stop-out.
  //
  // Chosen from the measured excursion distribution over 122 resolved setups:
  // of the ladders whose perfect run clears 1R, this has the highest TP1 reach
  // (31%), and TP1 is the target that matters most because reaching it moves
  // the stop to break-even and takes the trade out of risk.
  //
  //     perfect trade  =  (0.5+1.2+2.5)/3  =  +1.400R  against -1.000R
  //
  // This does not create an edge and is not claimed to. It removes a
  // structural guarantee of losing that sat underneath every signal.
  // v467 — TP1 MUST CLEAR THE STOP.
  //
  // v466 fixed the perfect-run arithmetic but left TP1 at 0.5R, so the first
  // target still banked less than the trade risked. Taking profit smaller than
  // your risk means the first exit can never pay for the loss that follows it.
  // TP1 now sits above 1R, so reaching the first target books more than the
  // stop would have cost.
  //
  //     TP1 1.2R   TP2 2.0R   TP3 3.5R   ->  perfect run +2.233R
  //
  // The measured cost, stated plainly: across 122 resolved setups price
  // reached 1.2R about 11% of the time, against 31% for the old 0.5R target.
  // TP1 becomes a real target rather than a near-certain scratch — hit less
  // often, but worth more than the risk when it lands, and it still moves the
  // stop to break-even. Stop width was left alone: sweeping it changed the
  // measured average by 0.02R, comfortably inside noise, and widening the
  // change would have risked the signal flow for nothing.
  const tp1Dist = slDist * 1.2;
  const tp2Dist = slDist * 2.0;
  const tp3Dist = slDist * 3.5;

  // The invariants that keep it fixed. Any future ladder that violates either
  // is rejected here rather than published, so neither flaw can be
  // reintroduced by tuning a multiplier in isolation.
  //   1. a perfect run must beat a full stop-out       (the v458 flaw)
  //   2. the first target must clear the stop          (the v466 leftover)
  const _perfectRunR = (tp1Dist + tp2Dist + tp3Dist) / (3 * slDist);
  if (!(_perfectRunR > 1.0)) return null;
  if (!(tp1Dist > slDist)) return null;
  const slPips = Math.round(slDist / pipSize);
  const tp1Pips = Math.round(tp1Dist / pipSize);
  const tp2Pips = Math.round(tp2Dist / pipSize);
  const tp3Pips = Math.round(tp3Dist / pipSize);

  // v298 — HIGH-PIPS MINIMUM. User asked for "only high-pips" signals.
  // Any signal where the pip potential to TP3 is below the per-pair floor
  // is a scalpy setup that shouldn't be shown. Rejected outright here so
  // it never reaches the brain gate or user.
  const minTp3Pips = pair === 'XAU/USD' ? 80
    : pair === 'XAG/USD' ? 40
    // v316 — BTC floor lowered from 400 → 250 (~0.4% at current $63.9k).
    // 400 was blocking all BTC signals during low-ATR regimes. TP3 at 3.0×
    // ATR only reaches 400 when ATR ≥ 133 — BTC often trades at 60-110 ATR.
    : pair === 'BTC/USD' ? 250
    : pair === 'ETH/USD' ? 25
    : pair.includes('JPY') ? 40
    : pair === 'USD/CHF' ? 30
    : pair === 'US30' ? 100
    : pair === 'NAS100' ? 60
    : 30;  // default for forex majors/minors
  if (tp3Pips < minTp3Pips) {
    return null;  // scalpy setup — skip
  }

  // v450 — THE FLOOR ONLY EVER GUARDED TP3. TP1 IS WHAT YOU ACTUALLY BANK.
  //
  // Nothing checked the first target, so a signal squeaking past the TP3
  // floor could still offer a TP1 of a few pips — and the spread takes its
  // cut of that before you see any of it. Measured over 17,925 signals, the
  // ones whose TP1 netted under 10 pips after a typical spread returned
  // -0.236R against -0.020R for everything else. Only 36 signals, so this
  // is a small tail rather than the main problem, but it is the worst tail
  // and it costs nothing to remove.
  //
  // Spreads are typical retail figures in the pair's own pips. They are
  // deliberately a little pessimistic: a floor that assumes a tight spread
  // stops protecting you exactly when spreads widen, which is when thin
  // targets fail.
  const typicalSpreadPips = isGold ? 25
    : pair === 'BTC/USD' ? 50
    : pair === 'ETH/USD' ? 30
    : pair === 'USD/JPY' || pair === 'EUR/USD' ? 1.0
    : pair === 'AUD/USD' ? 1.2
    : pair === 'NZD/USD' ? 1.8
    : 1.5;
  // v458 — floor lowered with the ladder. It exists to stop a target the
  // spread would swallow, not to filter setups; at TP1 = 0.4R the old
  // 10-pip net floor would have started rejecting normal signals.
  if (tp1Pips - typicalSpreadPips < 4) {
    return null;  // first target too thin once the spread is paid
  }
  // v298 — HARD R:R VALIDATOR. Sanity check the mathematics one more time
  // before the signal ships. TP1 must be ≥ SL distance. TP3 must be ≥ 2× SL.
  // Any violation → drop the signal (defensive — shouldn't happen with the
  // multipliers above but catches anything that slips through).
  // v458 — the R:R floors were written for the old far-target ladder and
  // would now reject every signal. They are re-expressed against the ladder
  // that is actually in use, so they still catch genuinely broken geometry
  // (targets on the wrong side, inverted ordering) without blocking the
  // normal case. Signal flow is unchanged; this guard only rejects the
  // malformed.
  if (tp1Dist < slDist * 0.3 || tp3Dist < slDist * 1.2 || tp1Dist >= tp3Dist) {
    return null;
  }

  // v267/v268 — STUDY THE CHART BEFORE PRODUCING A SIGNAL.
  // Chart study still runs on every candidate so the user sees the reasoning
  // on each card. v268 dropped the hard threshold to 35 (was 55) so it
  // doesn't filter out otherwise-valid signals during slower market periods
  // when structural features are subtle. Below 35 = clearly unsuitable
  // (no trend, no HTF, no conviction at all). Otherwise let the Brain Gate
  // do the final filtering — chart score is then surfaced as a quality
  // indicator and contributes to the probability factors there.
  const chartStudy = studyChart(ohlc, direction, atrV);
  // v268/v269b — weakSignal candidates get an even lower chart-study floor
  // so quiet-market opportunities reach the feed labeled accordingly.
  const chartMinScore = isEliteBrainPattern ? 20 : (weakSignal ? 25 : 35);
  if (chartStudy.score < chartMinScore) {
    return null;
  }

  // v274 — MULTI-TIMEFRAME ANALYSIS. The brain now confirms every signal
  // against the higher 4H timeframe. Counter-HTF signals (where the 4H
  // trend opposes the 1H signal) get rejected outright unless the brain
  // pattern is elite — that's the single biggest professional edge. Signals
  // that align with HTF trend get a boost.
  const htfStudy = studyHigherTimeframe(ohlc, direction);
  // Reject counter-HTF unless we have very strong reasons (elite pattern)
  if (htfStudy.alignment === 'opposed' && !isEliteBrainPattern && htfStudy.adx4h >= 25) {
    return null; // strong 4H trend opposes us — no entry
  }

  // v185 — TP1 distance fixed to 0.5R (was 1.0R = 1.5×ATR same as SL).
  // SL stays at 1.5×ATR, TP1 now at 0.75×ATR = 0.5R. Matches client v184
  // math. Old 1:1 R:R meant TP1 = SL distance — to hit TP1 price had to
  // travel as far as it would to lose. Now TP1 is half that distance,
  // dramatically higher hit rate at first profit target.
  return {
    pair, direction, confidence, tier,
    // v267 — Chart study result attached so the UI + Brain Gate can see it.
    chartStudy: { score: chartStudy.score, reasons: chartStudy.reasons },
    // v274 — Multi-timeframe analysis result. UI badges by alignment, Brain
    // Gate uses it as a factor (aligned = boost, opposed = penalty).
    htfStudy: {
      direction: htfStudy.htfDirection,
      strength: htfStudy.htfStrength,
      alignment: htfStudy.alignment,
      score: htfStudy.score,
      adx4h: htfStudy.adx4h,
      reasons: htfStudy.reasons,
    },
    // v324 — Daily timeframe alignment. Signals aligned with BOTH 4H AND
    // daily trend are institutional-grade. Signals against daily get flagged.
    dailyHtf: _dailyHtfCheck(ohlc, direction),
    // v325 — Market regime + strategy weight profile. UI shows which
    // regime the market is in and which strategies are prioritized.
    regime: {
      label: regimeInfo.regime,
      adx: regimeInfo.adx,
      atrRatio: regimeInfo.atrRatio,
      compression: regimeInfo.compression,
    },
    entry: r5(cur),
    sl: r5(direction === 'BUY' ? cur - slDist : cur + slDist),
    tp1: r5(direction === 'BUY' ? cur + tp1Dist : cur - tp1Dist),
    tp2: r5(direction === 'BUY' ? cur + tp2Dist : cur - tp2Dist),
    tp3: r5(direction === 'BUY' ? cur + tp3Dist : cur - tp3Dist),
    adx: Math.round(ad),
    agreement: Math.round(agreement * 100),
    indicators: total,
    strategies: stratVotes.length,
    // v216 — expose the exact named strategy combo so the brain can score it
    namedStrategies: namedStrats.slice(),
    comboKey: `${direction}_${namedStrats.slice().sort().join('+')}`,
    // v465 — how many of those are actually independent (see
    // independentConfirmation above). Reported alongside the raw count so the
    // gap between "six strategies" and "one kind of evidence" is visible.
    ...independentConfirmation(namedStrats),
    // v218 — brain-blessed pattern markers
    isEliteBrainPattern,
    eliteBrainWR: eliteBrainWR != null ? Math.round(eliteBrainWR * 100) : null,
    inKillzone: inKZ,
    weakSignal, // v269b — quiet-market candidate; reduced indicator support
    // v238 — BIG-PIPS metadata. UI can badge these and filter on pipPotential.
    bigMove,
    bigMoveHunt,  // v309 — targets 500-1000+ pip runners (8R TP3)
    atrExpansion: Math.round(atrExpansion * 100) / 100,
    pipPotential: tp3Pips,  // headline number for "how big is this move"
    pipsToTp1: tp1Pips,
    pipsToTp2: tp2Pips,
    pipsToTp3: tp3Pips,
    pipsToSl: slPips,
    // v356 — Raw ATR-relative distances so quantumSimulate can simulate THIS
    // signal's actual TP/SL levels instead of a generic hardcoded target.
    // Without these, bigMove/bigMoveHunt signals (TP3 stretched to 7.5-10×ATR)
    // were being probability-tested against a fixed, much closer 3.0×ATR
    // target — silently overstating the odds of reaching the real, larger TP.
    atrV,
    slDistAtr: +(slDist / atrV).toFixed(3),
    tp1DistAtr: +(tp1Dist / atrV).toFixed(3),
    tp2DistAtr: +(tp2Dist / atrV).toFixed(3),
    tp3DistAtr: +(tp3Dist / atrV).toFixed(3),
    // v322 — SL sizing transparency. `slMethod` = which of atr/structure/capped
    // was tightest. `slSavedPips` = pips saved vs the naive 1.5×ATR fallback.
    slMethod,
    slSavedPips: Math.max(0, Math.round((atrSlDist - slDist) / pipSize)),
    // v328 — TRAILING STOP PROTOCOL. After each TP hits, SL should trail up
    // (or down for SELL) to lock in profits and eliminate loss risk.
    // Standard pro-trader protocol:
    //   • After TP1 hit → move SL to BREAKEVEN (entry price). No more loss possible.
    //   • After TP2 hit → move SL to TP1 (locks in 1R profit even if reversal).
    //   • After TP3 hit → trade closed at max profit.
    // Advice only: nothing here moves a stop. The record is graded by
    // shared/walk.mjs, which uses entry after TP1 and does not use the TP2 step.
    trailStops: {
      afterTp1: r5(cur),   // move SL to entry (breakeven)
      afterTp2: r5(direction === 'BUY' ? cur + tp1Dist : cur - tp1Dist),  // to TP1 (locks 1R)
      protocol: 'After TP1 → SL to breakeven. After TP2 → SL to TP1. After TP3 → closed.',
    },
    detectedAt: new Date().toISOString(),
    // v314 — MONTE CARLO probabilistic outcome. Runs 1000 random price
    // paths using recent ATR as volatility, direction determined by drift
    // matching the signal's HTF trend. Counts hit-rates for each level.
    // Real quantitative simulation — not marketing "quantum" hype.
    monteCarloOutcome: _runMonteCarlo(cur, slDist, tp1Dist, tp2Dist, tp3Dist, atrV, direction, htfStudy.htfDirection),
  };
}

// v314 — Monte Carlo random-walk simulator. Runs 1000 stochastic price
// paths for each signal to estimate probability of hitting each target
// before SL. Uses ATR-scaled Gaussian noise with tiny drift toward HTF.
// Returns hit-rates that let the user see probabilistic outcomes.
function _runMonteCarlo(entry, slDist, tp1Dist, tp2Dist, tp3Dist, atrV, direction, htfDir) {
  // v483 — SIMULATE THE TRADE THE APP ACTUALLY TELLS YOU TO MAKE.
  //
  // The previous version modelled a trade nobody was being asked to take. It
  // set the stop once and never moved it, exited the moment TP1 was touched,
  // and credited 1.0R for that exit — while TP1 sits at 1.2R and the plan banks
  // only a third of the position there. Every card prints the protocol
  // directly above: "After TP1 -> SL to breakeven. After TP2 -> SL to TP1."
  // The simulation ignored all of it.
  //
  // The consequence was not cosmetic. It reported expectancy of -0.09R and a
  // 0% chance of reaching TP2 or TP3 on setups that, simulated against the real
  // managed ladder on the same volatility, return about +0.08R. A number that
  // pessimistic, computed from the engine's own data, is worse than no number:
  // it looks authoritative and describes a different trade.
  //
  // This runs the ladder the record is graded by (shared/walk.mjs): thirds
  // banked at each target, stop to entry after TP1, and nothing more. Until
  // 22 Dec 2026 it also moved the stop to TP1 after TP2, which the grader never
  // does, so the modelled figure described a slightly better trade than the
  // one every result on the page is scored on.
  if (!isFinite(entry) || !isFinite(atrV) || atrV <= 0 || !(slDist > 0)) return null;
  const RUNS = 1000;
  const MAX_BARS = 48;                 // ~2 days on 1H bars
  const sigma = atrV * 0.85;           // per-bar close-to-close volatility
  const buy = direction === 'BUY';
  // Small drift only when the higher timeframe agrees. Unchanged from before:
  // it is a tilt, not a forecast.
  const drift = (buy && htfDir === 'up') || (!buy && htfDir === 'down') ? sigma * 0.05 : 0;

  const lv = [tp1Dist, tp2Dist, tp3Dist].map(d => buy ? entry + d : entry - d);
  const rOf = [tp1Dist, tp2Dist, tp3Dist].map(d => d / slDist);
  const W = [1 / 3, 1 / 3, 1 / 3];

  const gauss = () => {
    let u = 0, v = 0;
    while (u === 0) u = Math.random();
    while (v === 0) v = Math.random();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };

  let hitTp1 = 0, hitTp2 = 0, hitTp3 = 0, hitSl = 0, undecided = 0, sumR = 0;

  for (let r = 0; r < RUNS; r++) {
    let px = entry;
    let stop = buy ? entry - slDist : entry + slDist;
    let reached = 0;          // targets banked so far
    let banked = 0;           // R already secured
    let done = false;

    for (let b = 0; b < MAX_BARS && !done; b++) {
      px += (buy ? drift : -drift) + sigma * gauss();

      // Stop first — the conservative ordering when both could trigger.
      if (buy ? px <= stop : px >= stop) {
        // Remaining size exits at the stop: -1R if it never moved, otherwise
        // at entry (0R), as the grader does.
        const remaining = 1 - W.slice(0, reached).reduce((a, c) => a + c, 0);
        const exitR = reached === 0 ? -1 : 0;
        sumR += banked + remaining * exitR;
        if (reached === 0) hitSl++;
        done = true;
        break;
      }

      // Then targets, in order, allowing several within one bar.
      while (reached < 3 && (buy ? px >= lv[reached] : px <= lv[reached])) {
        banked += W[reached] * rOf[reached];
        reached++;
        if (reached === 1) { hitTp1++; stop = entry; }                       // breakeven
        else if (reached === 2) { hitTp2++; }                                // stop stays at entry
        else { hitTp3++; }
      }
      if (reached === 3) { sumR += banked; done = true; }
    }

    if (!done) {
      // Ran out of time. Whatever is still open closes at the current price.
      const remaining = 1 - W.slice(0, reached).reduce((a, c) => a + c, 0);
      const openR = (buy ? px - entry : entry - px) / slDist;
      sumR += banked + remaining * openR;
      undecided++;
    }
  }

  const pct = (n) => Math.round((n / RUNS) * 100);
  return {
    runs: RUNS,
    expectedR: Math.round((sumR / RUNS) * 100) / 100,
    hitTp1Pct: pct(hitTp1), hitTp2Pct: pct(hitTp2), hitTp3Pct: pct(hitTp3),
    hitSlPct: pct(hitSl), undecidedPct: pct(undecided),
    winProbability: pct(hitTp1),
    models: 'the graded ladder — thirds at each target, stop to entry after TP1, nothing more',
  };
}
// v447 — exported so tools/generate-signals.mjs can run the REAL engine
// outside Cloudflare. One source of truth: the offline generator and the
// live endpoint are the same function, so the fallback can never drift into
// being a different, untested algorithm.
export { strictAnalyze };

// The address still answers, with the published list. Phones holding an older
// copy of the page ask for it, and must see the same signals as everyone else.
// The scan that used to run here was a second engine: see _published.js.
export { publishedSignals as onRequest } from './_published.js';
