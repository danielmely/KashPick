// Backtester: replays the live scoring engine over recently settled Kalshi markets.
// For each scan time it rebuilds "what the scanner would have seen" from hourly candlesticks,
// takes the single best bet, and scores it against how the market actually settled.
import fs from 'node:fs';
import path from 'node:path';
import { getJson, normalizeMarket } from './kalshi.js';
import { scoreMarkets, CFG } from './scoring.js';

const H = 3600e3;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const dollars = v => (v === undefined || v === null || v === '' ? null : Number(v));

// ---------- pure engine (unit-tested) ----------

// sample: [{ meta: {ticker,eventTicker,title,subtitle,closeTs,result}, candles: [{ts,yesBid,yesAsk,vol,oi}] }] (ts ascending, ms)
export function snapshotMarkets(sample, t, staleMs = 2 * H) {
  const out = [];
  for (const { meta, candles } of sample) {
    if (!meta.closeTs || meta.closeTs <= t) continue;
    let last = null, vol24 = 0;
    for (const c of candles) {
      if (c.ts > t) break;
      last = c;
      if (c.ts > t - 24 * H) vol24 += c.vol || 0;
    }
    if (!last || t - last.ts > staleMs) continue;
    out.push({ ...normalizeMarket({ ticker: meta.ticker, event_ticker: meta.eventTicker, title: meta.title, yes_sub_title: meta.subtitle,
      yes_bid_dollars: last.yesBid, yes_ask_dollars: last.yesAsk, close_time: new Date(meta.closeTs).toISOString(), status: 'active' }),
      vol24, oi: last.oi || 0 });
  }
  return out;
}

function withCfg(over, fn) {
  const saved = { ...CFG };
  Object.assign(CFG, over);
  try { return fn(); } finally { Object.assign(CFG, saved); }
}

export function runBacktest(sample, { stepHours = 3, stake = 10, minEv = 0.02, startTs, endTs } = {}) {
  const resultOf = new Map(sample.map(x => [x.meta.ticker, x.meta.result]));
  const closes = sample.map(x => x.meta.closeTs).filter(Boolean);
  if (!closes.length) return summarize([], stake);
  const t0 = startTs ?? Math.min(...closes) - CFG.maxCloseHours * H, t1 = endTs ?? Math.max(...closes);
  const taken = new Set(), trades = [];
  withCfg({ minEv }, () => {
    for (let t = Math.ceil(t0 / (stepHours * H)) * stepHours * H; t <= t1; t += stepHours * H) {
      const mk = snapshotMarkets(sample, t);
      if (mk.length < 2) continue;
      const pick = scoreMarkets(mk, t).pick;
      if (!pick) continue;
      const legs = pick.legs, key = legs.map(l => l.ticker + ':' + l.side).join('|');
      const results = legs.map(l => resultOf.get(l.ticker));
      if (taken.has(key) || results.some(r => r !== 'yes' && r !== 'no')) continue;
      const per = legs.reduce((a, l) => a + l.price + l.fee, 0), n = Math.floor(stake / per);
      if (n < 1) continue;
      taken.add(key);
      const wonLegs = legs.filter((l, i) => results[i] === l.side).length;
      const pair = pick.type === 'pair', won = pair ? wonLegs >= 1 : wonLegs === 1;
      const pnl = n * wonLegs - n * per;
      trades.push({ ts: t, ticker: legs[0].ticker, label: legs.map(l => `${l.side.toUpperCase()} ${l.subtitle || l.title}`).join(' + '), type: pick.type,
        side: pair ? 'lock' : legs[0].side, price: per - legs.reduce((a, l) => a + l.fee, 0), fee: legs.reduce((a, l) => a + l.fee, 0), contracts: n,
        cost: n * per, estProb: pair ? 1 : pick.estProb, ev: pick.ev, confidence: pick.confidence, won, pnl });
    }
  });
  return summarize(trades, stake);
}

export function summarize(trades, stake) {
  const n = trades.length, wins = trades.filter(x => x.won).length;
  const staked = trades.reduce((a, x) => a + x.cost, 0), pnl = trades.reduce((a, x) => a + x.pnl, 0);
  let eq = 0, peak = 0, dd = 0;
  const curve = trades.map(x => { eq += x.pnl; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); return Math.round(eq * 100) / 100; });
  const avg = f => (n ? trades.reduce((a, x) => a + f(x), 0) / n : null);
  const bucket = (lo, hi) => { const b = trades.filter(x => x.estProb >= lo && x.estProb < hi); return { lo, hi, n: b.length, predicted: b.length ? b.reduce((a, x) => a + x.estProb, 0) / b.length : null, actual: b.length ? b.filter(x => x.won).length / b.length : null }; };
  const edgeB = (lo, hi) => { const b = trades.filter(x => x.ev >= lo && x.ev < hi); const c = b.reduce((a, x) => a + x.cost, 0); return { lo, hi, n: b.length, roi: c ? b.reduce((a, x) => a + x.pnl, 0) / c : null }; };
  return {
    trades: n, wins, winRate: n ? wins / n : null, staked, pnl, roi: staked ? pnl / staked : null, maxDrawdown: dd, stake,
    avgPredicted: avg(x => x.estProb), avgPaid: avg(x => x.price + x.fee), curve,
    calibration: [bucket(0, 0.3), bucket(0.3, 0.5), bucket(0.5, 0.7), bucket(0.7, 1.01)].filter(b => b.n),
    byEdge: [edgeB(0, 0.05), edgeB(0.05, 0.1), edgeB(0.1, 10)].filter(b => b.n),
    list: trades.slice(-40).reverse(),
  };
}

// ---------- data loading ----------

export function parseCandles(json) {
  return (json?.candlesticks || []).map(c => ({
    ts: Number(c.end_period_ts) * 1000,
    yesBid: dollars(c.yes_bid?.close_dollars), yesAsk: dollars(c.yes_ask?.close_dollars),
    vol: dollars(c.volume_fp) || 0, oi: dollars(c.open_interest_fp) || 0,
  })).filter(c => Number.isFinite(c.ts) && c.yesBid > 0 && c.yesAsk > 0);
}

const seriesOf = m => m.series_ticker || String(m.event_ticker || m.ticker).split('-')[0];

// Pull recently settled markets, keep whole events (ladders need their neighbours), then fetch hourly candles.
export async function loadSample({ days = 7, maxEvents = 30, maxMarkets = 250, onProgress = () => {}, cacheFile, pauseMs = 350 } = {}) {
  const cache = (cacheFile && fs.existsSync(cacheFile)) ? JSON.parse(fs.readFileSync(cacheFile, 'utf8')) : {};
  const nowSec = Math.floor(Date.now() / 1000);
  onProgress('Finding settled markets…');
  const found = [];
  let cursor;
  for (let page = 0; page < 6; page++) {
    const data = await getJson('/markets', { status: 'settled', limit: 1000, cursor, min_settled_ts: nowSec - days * 86400 });
    for (const m of data.markets || []) if ((m.result === 'yes' || m.result === 'no') && m.close_time) found.push(m);
    cursor = data.cursor; if (!cursor) break;
    await sleep(pauseMs);
  }
  const byEvent = new Map();
  for (const m of found) { const k = m.event_ticker || m.ticker; if (!byEvent.has(k)) byEvent.set(k, []); byEvent.get(k).push(m); }
  const events = [...byEvent.values()].filter(a => a.length >= 3)
    .sort((a, b) => b.reduce((x, m) => x + Number(m.volume_fp ?? m.volume ?? 0), 0) - a.reduce((x, m) => x + Number(m.volume_fp ?? m.volume ?? 0), 0));
  const chosen = [];
  for (const ev of events) { if (chosen.length >= maxEvents || chosen.reduce((a, e) => a + e.length, 0) + ev.length > maxMarkets) continue; chosen.push(ev); }
  const markets = chosen.flat();
  const sample = [];
  let done = 0;
  for (const m of markets) {
    done++; onProgress(`Loading price history ${done} of ${markets.length}…`);
    const closeTs = Date.parse(m.close_time);
    let candles = cache[m.ticker];
    if (!candles) {
      try {
        const j = await getJson(`/series/${encodeURIComponent(seriesOf(m))}/markets/${encodeURIComponent(m.ticker)}/candlesticks`,
          { start_ts: Math.floor(closeTs / 1000) - 72 * 3600, end_ts: Math.floor(closeTs / 1000), period_interval: 60 }, 3);
        candles = parseCandles(j);
        if (cacheFile) cache[m.ticker] = candles;
      } catch { candles = []; }
      await sleep(pauseMs);
    }
    if (candles.length) sample.push({ meta: { ticker: m.ticker, eventTicker: m.event_ticker, title: m.title || m.ticker, subtitle: m.yes_sub_title || m.subtitle || '', closeTs, result: m.result }, candles });
  }
  if (cacheFile) { try { fs.mkdirSync(path.dirname(cacheFile), { recursive: true }); fs.writeFileSync(cacheFile, JSON.stringify(cache)); } catch { /* cache is optional */ } }
  return { sample, events: chosen.length, markets: markets.length, withHistory: sample.length };
}
