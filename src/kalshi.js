// Kalshi public market-data client (no auth needed for reads).
const BASE = process.env.KALSHI_BASE || 'https://api.elections.kalshi.com/trade-api/v2';

let coolUntil = 0; // shared cooldown after Kalshi says "too many requests"
const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function getJson(path, params = {}, tries = 4) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') url.searchParams.set(k, v);
  let lastErr;
  for (let i = 0; i < tries; i++) {
    const wait = coolUntil - Date.now();
    if (wait > 0) await sleep(Math.min(wait, 20000));
    try {
      const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
      if (res.status === 429) {
        const ra = Number(res.headers.get('retry-after'));
        const ms = Math.min(30000, (Number.isFinite(ra) && ra > 0 ? ra * 1000 : 2000 * 2 ** i));
        coolUntil = Date.now() + ms;
        throw new Error('HTTP 429 (Kalshi is rate limiting; backing off)');
      }
      if (res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url.pathname}`);
      return await res.json();
    } catch (e) {
      lastErr = e;
      if (i < tries - 1 && Date.now() >= coolUntil) await sleep(500 * (i + 1) ** 2);
    }
  }
  throw lastErr;
}

// Prices arrive either as dollar strings ("0.5200", *_dollars) or integer cents.
function px(m, key) {
  const d = m[`${key}_dollars`];
  if (d !== undefined && d !== null && d !== '') return Number(d);
  const c = m[key];
  if (c !== undefined && c !== null && c !== '') return Number(c) / 100;
  return null;
}
const num = v => (v === undefined || v === null || v === '' ? 0 : Number(v));

export function normalizeMarket(m, event = {}) {
  let yesBid = px(m, 'yes_bid');
  let yesAsk = px(m, 'yes_ask');
  let noBid = px(m, 'no_bid');
  let noAsk = px(m, 'no_ask');
  if (noAsk === null && yesBid !== null) noAsk = 1 - yesBid;
  if (noBid === null && yesAsk !== null) noBid = 1 - yesAsk;
  if (yesAsk === null && noBid !== null) yesAsk = 1 - noBid;
  if (yesBid === null && noAsk !== null) yesBid = 1 - noAsk;
  return {
    ticker: m.ticker,
    eventTicker: m.event_ticker || event.event_ticker,
    title: event.title || m.title || m.ticker,
    subtitle: m.yes_sub_title || m.subtitle || '',
    closeTs: m.close_time ? Date.parse(m.close_time) : null,
    status: m.status,
    yesBid, yesAsk, noBid, noAsk,
    vol24: num(m.volume_24h_fp ?? m.volume_24h),
    oi: num(m.open_interest_fp ?? m.open_interest),
    mutuallyExclusive: Boolean(event.mutually_exclusive),
  };
}

export const debugSamples = { generic: [], crypto: [] };

// Pull every open market closing within the scoring window (one paginated sweep).
// Filtering server-side by close time keeps this to the markets that can actually be scored.
export const scanInfo = { pages: 0, truncated: false };

export async function fetchOpenMarkets({ maxPages = 100, windowHours = 48 } = {}) {
  const out = [];
  const nowSec = Math.floor(Date.now() / 1000);
  let cursor;
  let page = 0;
  for (; page < maxPages; page++) {
    const data = await getJson('/markets', {
      status: 'open', limit: 1000, cursor,
      min_close_ts: nowSec, max_close_ts: nowSec + windowHours * 3600,
    });
    for (const m of data.markets || []) {
      const n = normalizeMarket(m);
      out.push(n);
      if (debugSamples.generic.length < 3 && n.yesAsk && n.yesBid) debugSamples.generic.push({ raw: m, normalized: n });
      if (debugSamples.crypto.length < 3 && /^KX(BTC|ETH)/.test(m.ticker)) debugSamples.crypto.push({ raw: m, normalized: n });
    }
    cursor = data.cursor;
    if (!cursor) break;
    await sleep(300); // be gentle between pages
  }
  scanInfo.pages = page + 1;
  scanInfo.truncated = Boolean(cursor);
  return out;
}

// Used to settle paper trades.
export async function fetchMarket(ticker) {
  const data = await getJson(`/markets/${encodeURIComponent(ticker)}`);
  const m = data.market || data;
  return { ticker: m.ticker, status: m.status, result: m.result };
}

// Fresh public quote for one market (used to re-check the price right before a real order).
export async function fetchQuote(ticker) {
  const data = await getJson(`/markets/${encodeURIComponent(ticker)}`, {}, 2);
  return normalizeMarket(data.market || data);
}

// Fresh quotes for a handful of markets in one call (used by the 5-second re-check).
export async function fetchMarketsByTickers(tickers) {
  if (!tickers.length) return [];
  const data = await getJson('/markets', { tickers: tickers.slice(0, 100).join(','), limit: 100 }, 2);
  return (data.markets || []).map(m => normalizeMarket(m));
}

// Events where at most one market can resolve YES. Buying NO on every market of such an event pays at least (N-1) dollars.
// Cached for 30 minutes; if the lookup fails the scanner simply skips set locks.
let exclusiveCache = { at: 0, set: new Set() };
export async function fetchExclusiveEvents(windowHours = 48) {
  if (Date.now() - exclusiveCache.at < 30 * 60000) return exclusiveCache.set;
  const set = new Set(), nowSec = Math.floor(Date.now() / 1000);
  let cursor;
  try {
    for (let page = 0; page < 40; page++) {
      const data = await getJson('/events', { status: 'open', limit: 200, cursor, min_close_ts: nowSec, max_close_ts: nowSec + windowHours * 3600 }, 2);
      for (const e of data.events || []) if (e.mutually_exclusive && e.event_ticker) set.add(e.event_ticker);
      cursor = data.cursor; if (!cursor) break;
      await sleep(300);
    }
    exclusiveCache = { at: Date.now(), set };
  } catch (e) { console.error('exclusive events lookup failed:', e.message); exclusiveCache = { at: Date.now() - 25 * 60000, set: exclusiveCache.set }; } // retry in ~5 min, keep the old list
  return exclusiveCache.set;
}

// 1-minute candles for a batch of markets (the screener builds 5/10/15 minute candles from these). Returns Map ticker -> raw JSON.
export async function fetchMinuteCandles(tickers, hours = 3) {
  const end = Math.floor(Date.now() / 1000), j = await getJson('/markets/candlesticks', { market_tickers: tickers.join(','), start_ts: end - hours * 3600, end_ts: end, period_interval: 1 }, 2);
  return new Map((j.markets || []).map(e => [e.market_ticker || e.ticker, e]));
}
