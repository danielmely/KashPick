// Backtester: replays the live scoring engine over recently settled Kalshi markets.
// For each scan time it rebuilds "what the scanner would have seen" from hourly candlesticks,
// takes the single best bet, and scores it against how the market actually settled.
import fs from 'node:fs';
import path from 'node:path';
import { getJson, normalizeMarket } from './kalshi.js';
import { scoreMarkets, CFG, fee as feeOf } from './scoring.js';
import { marketAt, walkForward, train, buildRows, logLoss } from './learn.js';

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
    // some history responses carry no volume at all; fall back to the market's total volume so it is not rejected as untraded
    if (!candles.some(c => c.vol > 0)) vol24 = Number(meta.lifeVol) || 0;
    out.push({ ...normalizeMarket({ ticker: meta.ticker, event_ticker: meta.eventTicker, title: meta.title, yes_sub_title: meta.subtitle,
      yes_bid_dollars: last.yesBid, yes_ask_dollars: last.yesAsk, close_time: new Date(meta.closeTs).toISOString(), status: 'active' }),
      vol24, oi: last.oi || 0, ...momentum({ meta, candles }, t) });
  }
  return out;
}

function momentum(entry, t) { const m = marketAt(entry, t, 99 * H); return m ? { mom3: m.mom3, mom12: m.mom12 } : {}; }

function withCfg(over, fn) {
  const saved = { ...CFG };
  Object.assign(CFG, over);
  try { return fn(); } finally { Object.assign(CFG, saved); }
}

export function runBacktest(sample, { stepHours = 3, stake = 10, minEv = 0.02, startTs, endTs, sellPct = 0, learned = null } = {}) {
  if (learned) return withCfg({ learned }, () => runBacktest(sample, { stepHours, stake, minEv, startTs, endTs, sellPct }));
  const resultMeta = new Map(sample.map(x => [x.meta.ticker, x.meta.closeTs]));
  const candlesOf = new Map(sample.map(x => [x.meta.ticker, x.candles]));
  const resultOf = new Map(sample.map(x => [x.meta.ticker, x.meta.result]));
  const closes = sample.map(x => x.meta.closeTs).filter(Boolean);
  if (!closes.length) return summarize([], stake);
  const t0 = startTs ?? Math.min(...closes) - CFG.maxCloseHours * H, t1 = endTs ?? Math.max(...closes);
  const taken = new Set(), trades = [], diag = { scans: 0, thin: 0, noCandidate: 0, allTaken: 0, rejected: {}, best: [] };
  withCfg({ minEv }, () => {
    for (let t = Math.ceil(t0 / (stepHours * H)) * stepHours * H; t <= t1; t += stepHours * H) {
      const mk = snapshotMarkets(sample, t);
      diag.scans++;
      if (mk.length < 2) { diag.thin++; continue; }
      const sc = scoreMarkets(mk, t);
      for (const [k, v] of Object.entries(sc.rejected)) diag.rejected[k] = (diag.rejected[k] || 0) + v;
      diag.marketsSeen = (diag.marketsSeen || 0) + mk.length;
      diag.marketsPassed = (diag.marketsPassed || 0) + Math.max(0, mk.length - Object.values(sc.rejected).reduce((a, v) => a + v, 0));
      if (!sc.top.length) { // near miss: what was the best bet at this moment if the minimum return were ignored?
        diag.noCandidate++;
        const nm = withCfg({ minEv: -1, minConf: 0, minWinPct: 0, minProb: 0 }, () => scoreMarkets(mk, t)).pick; // ignoring your filters: how good was the best bet at all?
        if (nm) diag.best.push(nm.ev);
        if (withCfg({ minEv: -1 }, () => scoreMarkets(mk, t)).pick) diag.passFilters = (diag.passFilters || 0) + 1; // any bet that meets your confidence/win filters
        continue;
      }
      diag.best.push(sc.top[0].ev);
      // take the best bet we have not already taken and can settle; fall through to the runner-ups like the live app would
      let chosen = null;
      for (const pick of sc.top) {
        const legs = pick.legs, key = legs.map(l => l.ticker + ':' + l.side).join('|');
        const results = legs.map(l => resultOf.get(l.ticker));
        if (taken.has(key) || results.some(r => r !== 'yes' && r !== 'no')) continue;
        const per = legs.reduce((a, l) => a + l.price + l.fee, 0), n = Math.floor(stake / per);
        if (n < 1) continue;
        chosen = { pick, legs, key, results, per, n }; break;
      }
      if (!chosen) { diag.allTaken++; continue; }
      const { pick, legs, key, results, per, n } = chosen;
      taken.add(key);
      const wonLegs = legs.filter((l, i) => results[i] === l.side).length;
      const pair = pick.type === 'pair';
      let pnl = n * wonLegs - n * per, soldEarly = false;
      if (sellPct > 0 && !pair) { // sell as soon as the best bid would lock in the target return (after exit fees); hourly prices, so a spike inside an hour is missed
        const l = legs[0], cost = n * per, closeTs = resultMeta.get(l.ticker);
        for (const c of candlesOf.get(l.ticker) || []) {
          if (c.ts <= t) continue;
          if (c.ts >= closeTs) break;
          const bid = l.side === 'yes' ? c.yesBid : 1 - c.yesAsk;
          if (!(bid > 0 && bid < 1)) continue;
          const value = n * (bid - feeOf(bid));
          if ((value - cost) / cost >= sellPct / 100) { pnl = value - cost; soldEarly = true; break; }
        }
      }
      const won = pair ? wonLegs >= 1 : (soldEarly ? pnl > 0 : wonLegs === 1);
      trades.push({ ts: t, ticker: legs[0].ticker, label: legs.map(l => `${l.side.toUpperCase()} ${l.subtitle || l.title}`).join(' + '), type: pick.type,
        side: pair ? 'lock' : legs[0].side, price: per - legs.reduce((a, l) => a + l.fee, 0), fee: legs.reduce((a, l) => a + l.fee, 0), contracts: n,
        cost: n * per, estProb: pair ? 1 : pick.estProb, ev: pick.ev, confidence: pick.confidence, won, pnl, soldEarly });
    }
  });
  const b = diag.best.sort((x, y) => x - y), at = q => b.length ? b[Math.min(b.length - 1, Math.floor(q * b.length))] : null;
  const share = x => b.length ? b.filter(v => v >= x).length / b.length : null;
  diag.bestEv = { n: b.length, median: at(0.5), p90: at(0.9), max: b.length ? b[b.length - 1] : null, atLeast: { 1: share(0.01), 2: share(0.02), 3: share(0.03), 5: share(0.05) } };
  delete diag.best;
  return { ...summarize(trades, stake), diag };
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
    soldEarly: trades.filter(x => x.soldEarly).length, trades: n, wins, winRate: n ? wins / n : null, staked, pnl, roi: staked ? pnl / staked : null, maxDrawdown: dd, stake,
    avgPredicted: avg(x => x.estProb), avgPaid: avg(x => x.price + x.fee), curve,
    calibration: [bucket(0, 0.3), bucket(0.3, 0.5), bucket(0.5, 0.7), bucket(0.7, 1.01)].filter(b => b.n),
    byEdge: [edgeB(0, 0.05), edgeB(0.05, 0.1), edgeB(0.1, 10)].filter(b => b.n),
    list: trades.slice(-40).reverse(),
  };
}

// ---------- data loading ----------

const pick = (o, ...keys) => { for (const k of keys) if (o?.[k] !== undefined && o[k] !== null) return o[k]; return null; };
export function parseCandles(json) {
  return (json?.candlesticks || []).map(c => ({
    ts: Number(c.end_period_ts) * 1000,
    yesBid: dollars(pick(c.yes_bid, 'close_dollars', 'close')), yesAsk: dollars(pick(c.yes_ask, 'close_dollars', 'close')),
    vol: dollars(pick(c, 'volume_fp', 'volume')) || 0, oi: dollars(pick(c, 'open_interest_fp', 'open_interest')) || 0,
  })).filter(c => Number.isFinite(c.ts) && c.yesBid > 0 && c.yesAsk > 0);
}

const seriesOf = m => m.series_ticker || String(m.event_ticker || m.ticker).split('-')[0];
const mvol = m => Number(m.volume_fp ?? m.volume ?? 0);
const LOOKBACK_H = 49; // the scorer only looks at markets closing within 48h

// Settled markets, fetched one day at a time so a long range is covered evenly, then whole events (ladders need
// their neighbours) are chosen per day by volume. Hourly candles come from the batch endpoint, with a per-market fallback.
export async function loadSample({ days = 30, maxEvents = 100, maxMarkets = 1500, onProgress = () => {}, cacheFile, pauseMs = 350 } = {}) {
  const cache = (cacheFile && fs.existsSync(cacheFile)) ? JSON.parse(fs.readFileSync(cacheFile, 'utf8')) : {};
  const nowSec = Math.floor(Date.now() / 1000);
  const seen = new Set(), perDay = [];
  for (let d = 0; d < days; d++) {
    onProgress(`Finding settled markets… day ${d + 1} of ${days}`);
    const found = [];
    let cursor;
    for (let page = 0; page < 2; page++) {
      const data = await getJson('/markets', { status: 'settled', limit: 1000, cursor, min_settled_ts: nowSec - (d + 1) * 86400, max_settled_ts: nowSec - d * 86400 });
      for (const m of data.markets || []) if ((m.result === 'yes' || m.result === 'no') && m.close_time && !seen.has(m.ticker)) { seen.add(m.ticker); found.push(m); }
      cursor = data.cursor; if (!cursor) break;
      await sleep(pauseMs);
    }
    const byEvent = new Map();
    for (const m of found) { const k = m.event_ticker || m.ticker; if (!byEvent.has(k)) byEvent.set(k, []); byEvent.get(k).push(m); }
    perDay.push([...byEvent.values()].filter(a => a.length >= 3).sort((a, b) => b.reduce((x, m) => x + mvol(m), 0) - a.reduce((x, m) => x + mvol(m), 0)));
    await sleep(pauseMs);
  }
  const quota = Math.max(1, Math.ceil(maxEvents / days)), chosen = [];
  let total = 0;
  const take = ev => { if (chosen.length >= maxEvents || total + ev.length > maxMarkets) return false; chosen.push(ev); total += ev.length; return true; };
  for (const evs of perDay) for (const ev of evs.slice(0, quota)) take(ev);
  // days with few events leave part of their share unused: top up from what is left, spread across the days
  for (let round = 1; chosen.length < maxEvents && round < 400; round++) {
    let any = false;
    for (const evs of perDay) { const ev = evs[quota + round - 1]; if (ev) { any = true; take(ev); } }
    if (!any) break;
  }
  const markets = chosen.flat();

  const need = markets.filter(m => !cache[m.ticker]).map(m => ({ m, closeTs: Date.parse(m.close_time) })).sort((a, b) => a.closeTs - b.closeTs);
  const chunks = [];
  for (const x of need) {
    const cur = chunks[chunks.length - 1];
    if (cur && cur.length < 100 && x.closeTs - cur[0].closeTs <= 6 * 3600e3) cur.push(x); else chunks.push([x]);
  }
  let done = 0;
  for (const ch of chunks) {
    done++; onProgress(`Loading price history… ${done} of ${chunks.length} batches`);
    const start = Math.floor(ch[0].closeTs / 1000) - LOOKBACK_H * 3600, end = Math.floor(ch[ch.length - 1].closeTs / 1000);
    let ok = false;
    try {
      const j = await getJson('/markets/candlesticks', { market_tickers: ch.map(x => x.m.ticker).join(','), start_ts: start, end_ts: end, period_interval: 60 }, 3);
      if (!globalThis.__candleLogged && (j.markets || [])[0]) { globalThis.__candleLogged = true; try { console.log('[backtest-debug] raw candle response', JSON.stringify(j.markets[0]).slice(0, 1500)); } catch {} }
      for (const e of j.markets || []) cache[e.market_ticker || e.ticker] = parseCandles(e);
      ok = Array.isArray(j.markets);
    } catch { /* fall back to one market at a time */ }
    if (!ok) {
      for (const { m, closeTs } of ch) {
        try {
          const j = await getJson(`/series/${encodeURIComponent(seriesOf(m))}/markets/${encodeURIComponent(m.ticker)}/candlesticks`,
            { start_ts: Math.floor(closeTs / 1000) - LOOKBACK_H * 3600, end_ts: Math.floor(closeTs / 1000), period_interval: 60 }, 3);
          cache[m.ticker] = parseCandles(j);
        } catch { cache[m.ticker] = []; }
        await sleep(pauseMs);
      }
    }
    await sleep(pauseMs);
  }
  const sample = [];
  for (const m of markets) {
    const candles = cache[m.ticker];
    if (candles?.length) sample.push({ meta: { lifeVol: mvol(m), ticker: m.ticker, eventTicker: m.event_ticker, title: m.title || m.ticker, subtitle: m.yes_sub_title || m.subtitle || '', closeTs: Date.parse(m.close_time), result: m.result }, candles });
  }
  if (cacheFile) {
    try { // keep the cache bounded to markets seen recently
      const keep = Object.fromEntries(Object.entries(cache).filter(([k]) => seen.has(k)));
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true }); fs.writeFileSync(cacheFile, JSON.stringify(keep));
    } catch { /* cache is optional */ }
  }
  try { const withVol = sample.filter(x => x.candles.some(c => c.vol > 0)).length; console.log('[backtest-debug] sample', JSON.stringify({ markets: sample.length, withVolume: withVol, avgCandles: sample.length ? Math.round(sample.reduce((a, x) => a + x.candles.length, 0) / sample.length) : 0 })); } catch {}
  return { sample, events: chosen.length, markets: markets.length, withHistory: sample.length };
}


// Rules vs. a model that learns: each period is traded by a model trained only on earlier periods, then compared with the built-in rules over the same periods.
export function compareLearned(sample, opts = {}) {
  const wf = walkForward(sample, { folds: 5 });
  if (!wf || !wf.length) return null;
  const rules = [], learned = [];
  for (const f of wf) {
    const win = { ...opts, startTs: f.startTs, endTs: f.endTs };
    rules.push(runBacktest(sample, win));
    learned.push(runBacktest(sample, { ...win, learned: f.model }));
  }
  const total = rs => { const t = rs.reduce((a, r) => ({ trades: a.trades + r.trades, wins: a.wins + r.wins, pnl: a.pnl + r.pnl, staked: a.staked + r.staked }), { trades: 0, wins: 0, pnl: 0, staked: 0 }); return { ...t, pnl: Math.round(t.pnl * 100) / 100, staked: Math.round(t.staked * 100) / 100, roi: t.staked ? Math.round(t.pnl / t.staked * 1000) / 10 : null }; };
  const llM = wf.reduce((a, f) => a + f.llMarket * f.test, 0) / wf.reduce((a, f) => a + f.test, 0), llL = wf.reduce((a, f) => a + f.llModel * f.test, 0) / wf.reduce((a, f) => a + f.test, 0);
  const all = buildRows(sample.filter(e => e.meta.result === 'yes' || e.meta.result === 'no'));
  const finalModel = all.length >= 200 ? train(all.length > 60000 ? all.filter((_, i) => i % Math.ceil(all.length / 60000) === 0) : all) : null;
  return { folds: wf.length, testRows: wf.reduce((a, f) => a + f.test, 0), llMarket: llM, llModel: llL, rules: total(rules), learned: total(learned), finalModel };
}
