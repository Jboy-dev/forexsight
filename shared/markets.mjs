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
