// The one list of markets ForexSight publishes, and where each one's prices
// come from. The engine, the record keeper, the candle publisher and the alert
// checker all read THIS list.
//
// Until 20 Dec 2026 each had its own copy. The engine's grew to 19 markets and
// the record keeper's stayed at 10, so every signal on the other nine (silver,
// SOL, XRP, US30, NAS100, EUR/GBP, EUR/JPY, GBP/JPY, AUD/JPY) sat as "open" for
// ever: 1,005 published signals since 28 September that no win rate counted.
export const MARKETS = {
  'EUR/USD': 'EURUSD=X', 'GBP/USD': 'GBPUSD=X', 'USD/JPY': 'USDJPY=X',
  'AUD/USD': 'AUDUSD=X', 'USD/CAD': 'USDCAD=X', 'NZD/USD': 'NZDUSD=X',
  'USD/CHF': 'USDCHF=X', 'EUR/GBP': 'EURGBP=X', 'EUR/JPY': 'EURJPY=X',
  'GBP/JPY': 'GBPJPY=X', 'AUD/JPY': 'AUDJPY=X',
  'XAU/USD': 'GC=F', 'XAG/USD': 'SI=F',
  'US30': '^DJI', 'NAS100': '^NDX',
  'BTC/USD': 'BTC-USD', 'ETH/USD': 'ETH-USD', 'SOL/USD': 'SOL-USD', 'XRP/USD': 'XRP-USD',
};

// Crypto trades through the weekend; nothing else here does.
export const isCrypto = (pair) => /^(BTC|ETH|SOL|XRP)\//.test(String(pair || ''));

// When a market is shut. Used to tell "closed" from "broken" when prices stop:
// the Nasdaq and Dow series are the exchange's own index, which stops at the
// 16:00 New York close, so every morning they looked 14 hours stale and were
// counted as faults.
export const isUsIndex = (pair) => pair === 'US30' || pair === 'NAS100';
// NYSE full-day closures (nyse.com holiday calendar).
const NYSE_SHUT = new Set(['2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19',
  '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25', '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26',
  '2027-05-31', '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24']);
const NY = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', year: 'numeric',
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
function newYork(ms) {
  const p = Object.fromEntries(NY.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday),
    min: (Number(p.hour) % 24) * 60 + Number(p.minute), date: `${p.year}-${p.month}-${p.day}` };
}
// null when the market is open; otherwise why it is shut, in plain words.
export function marketShut(pair, nowMs = Date.now()) {
  if (isCrypto(pair)) return null;
  const { dow, min, date } = newYork(nowMs);
  if (isUsIndex(pair)) {
    if (dow === 0 || dow === 6) return 'closed for the weekend';
    if (NYSE_SHUT.has(date)) return 'closed for a US market holiday';
    if (min < 9 * 60 + 30 || min >= 16 * 60) return 'closed outside US trading hours (9:30 to 16:00 New York)';
    return null;
  }
  // Currencies and metals: Sunday 17:00 to Friday 17:00 New York.
  if (dow === 6 || (dow === 0 && min < 17 * 60) || (dow === 5 && min >= 17 * 60)) return 'closed for the weekend';
  if (/-12-25$|-01-01$/.test(date)) return 'closed for the holiday';
  return null;
}

// The address of one market's hourly bars from a moment in time until now.
export function hourlyBarsUrl(symbol, fromMs, nowMs = Date.now(), host = 'query1.finance.yahoo.com') {
  const p1 = Math.floor(fromMs / 1000), p2 = Math.ceil(nowMs / 1000);
  return `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1h&period1=${p1}&period2=${p2}`;
}

// Yahoo's reply -> [{t,o,h,l,c}], dropping any bar with a hole in it.
export function parseBars(json) {
  const r = json && json.chart && json.chart.result && json.chart.result[0];
  if (!r) return null;
  const ts = r.timestamp || [], q = (r.indicators && r.indicators.quote && r.indicators.quote[0]) || {};
  const out = [];
  for (let i = 0; i < ts.length; i++) {
    const o = q.open && q.open[i], h = q.high && q.high[i], l = q.low && q.low[i], c = q.close && q.close[i];
    if ([o, h, l, c].some((v) => v == null || !Number.isFinite(v))) continue;
    out.push({ t: ts[i] * 1000, o, h, l, c });
  }
  return out;
}
