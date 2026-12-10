// Candle-pattern screener. Kalshi serves 1-minute candles, so 5, 10 and 15 minute candles are built by grouping them.
// Prices are probabilities (0 to 1): a candle needs a range of at least 2c to count, or tick noise would flag everything.

export const TIMEFRAMES = [5, 10, 15];
export const MIN_RANGE = 0.02;

const num = v => (v === undefined || v === null || v === '' ? null : Number(v));
const field = (o, k) => num(o?.[`${k}_dollars`] ?? o?.[k]);

// One Kalshi candlestick -> { ts (period start, ms), o, h, l, c, v }. Trade prices when there were trades, otherwise the middle of bid and ask.
export function parse1m(json) {
  const out = [];
  for (const c of json?.candlesticks || []) {
    const end = Number(c.end_period_ts);
    if (!Number.isFinite(end)) continue;
    const pick = k => {
      const t = field(c.price, k);
      if (t != null && Number.isFinite(t) && t > 0) return t;
      const b = field(c.yes_bid, k), a = field(c.yes_ask, k);
      return b > 0 && a > 0 ? (b + a) / 2 : null;
    };
    const o = pick('open'), h = pick('high'), l = pick('low'), cl = pick('close');
    if ([o, h, l, cl].some(x => x == null || !Number.isFinite(x))) continue;
    out.push({ ts: (end - 60) * 1000, o, h: Math.max(h, o, cl), l: Math.min(l, o, cl), c: cl, v: num(c.volume_fp ?? c.volume) || 0 });
  }
  return out.sort((a, b) => a.ts - b.ts);
}

// Group 1-minute candles into N-minute candles on clock boundaries. Only buckets that have finished are returned.
export function aggregate(candles, minutes, now = Date.now()) {
  const size = minutes * 60000, buckets = new Map();
  for (const c of candles) {
    const k = Math.floor(c.ts / size) * size;
    if (k + size > now) continue;
    const b = buckets.get(k);
    if (!b) buckets.set(k, { ts: k, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v });
    else { b.h = Math.max(b.h, c.h); b.l = Math.min(b.l, c.l); b.c = c.c; b.v += c.v; }
  }
  return [...buckets.values()].sort((a, b) => a.ts - b.ts);
}

const parts = c => { const range = c.h - c.l, top = Math.max(c.o, c.c), bot = Math.min(c.o, c.c); return { range, body: top - bot, upper: c.h - top, lower: bot - c.l, up: c.c > c.o, down: c.c < c.o }; };
const trendOf = (cs, end) => { // direction of the closes just before candle index `end`
  const a = cs[end - 3], b = cs[end - 1];
  if (!a || !b) return 0;
  const d = b.c - a.c;
  return d >= 0.01 ? 1 : d <= -0.01 ? -1 : 0;
};

// Patterns that end on the last candle of `cs`. Each: { pattern, bias: 'bullish'|'bearish'|'neutral', kind }.
export function detect(cs) {
  const n = cs.length, out = [];
  if (n < 1) return out;
  const c = cs[n - 1], x = parts(c);
  if (x.range < MIN_RANGE) return out;
  const trend = trendOf(cs, n - 1);
  const add = (pattern, bias, kind) => out.push({ pattern, bias, kind });

  if (x.body <= 0.1 * x.range) {
    if (x.upper <= 0.1 * x.range && x.lower >= 0.6 * x.range) add('Dragonfly doji', 'bullish', 'doji');
    else if (x.lower <= 0.1 * x.range && x.upper >= 0.6 * x.range) add('Gravestone doji', 'bearish', 'doji');
    else if (x.upper >= 0.3 * x.range && x.lower >= 0.3 * x.range) add('Long-legged doji', 'neutral', 'doji');
    else add('Doji', 'neutral', 'doji');
  } else if (x.body <= 0.35 * x.range && x.lower >= 2 * x.body && x.upper <= 0.15 * x.range) {
    if (trend <= 0) add('Hammer', 'bullish', 'hammer'); else add('Hanging man', 'bearish', 'hammer');
  } else if (x.body <= 0.35 * x.range && x.upper >= 2 * x.body && x.lower <= 0.15 * x.range) {
    if (trend <= 0) add('Inverted hammer', 'bullish', 'inverted'); else add('Shooting star', 'bearish', 'inverted');
  } else if (x.body >= 0.9 * x.range) {
    add(x.up ? 'Bullish marubozu' : 'Bearish marubozu', x.up ? 'bullish' : 'bearish', 'marubozu');
  } else if (x.body <= 0.3 * x.range && x.upper >= 0.25 * x.range && x.lower >= 0.25 * x.range) {
    add('Spinning top', 'neutral', 'spinning');
  }

  if (n >= 2) {
    const p = cs[n - 2], y = parts(p);
    const pT = trendOf(cs, n - 2);
    if (y.body >= 0.02 && x.body >= y.body) {
      const engulfs = Math.max(c.o, c.c) >= Math.max(p.o, p.c) && Math.min(c.o, c.c) <= Math.min(p.o, p.c);
      if (engulfs && y.down && x.up) add('Bullish engulfing', 'bullish', 'engulfing');
      else if (engulfs && y.up && x.down) add('Bearish engulfing', 'bearish', 'engulfing');
    }
    const mid = (p.o + p.c) / 2;
    if (y.down && y.body >= 0.03 && x.up && c.o <= p.c && c.c > mid && c.c < p.o) add('Piercing line', 'bullish', 'piercing');
    if (y.up && y.body >= 0.03 && x.down && c.o >= p.c && c.c < mid && c.c > p.o) add('Dark cloud cover', 'bearish', 'piercing');
    if (n >= 3) {
      const q = cs[n - 3], z = parts(q);
      if (z.down && z.body >= 0.03 && y.body <= 0.35 * z.body && x.up && c.c > (q.o + q.c) / 2) add('Morning star', 'bullish', 'star');
      if (z.up && z.body >= 0.03 && y.body <= 0.35 * z.body && x.down && c.c < (q.o + q.c) / 2) add('Evening star', 'bearish', 'star');
    }
  }
  return out;
}

// Every pattern on the most recent `lookback` candles, newest first. `age` 0 means the latest finished candle.
export function scanSeries(candles1m, minutes, { now = Date.now(), lookback = 2, minVolume = 0 } = {}) {
  const cs = aggregate(candles1m, minutes, now);
  const hits = [];
  if (cs.length < 3) return { hits, candles: cs.slice(-14) };
  for (let age = 0; age < lookback && cs.length - age >= 3; age++) {
    const upto = cs.slice(0, cs.length - age);
    if (upto[upto.length - 1].v < minVolume) continue;
    const last = upto[upto.length - 1], trend = trendOf(upto, upto.length - 1);
    const prior = upto.slice(-7, -1), avgV = prior.length ? prior.reduce((a, c) => a + c.v, 0) / prior.length : 0;
    let streak = 0; // how many candles in a row led into this one in the trend direction
    for (let i = upto.length - 2; i > 0 && streak < 5 && trend; i--) { if ((upto[i].c - upto[i - 1].c) * trend > 0) streak++; else break; }
    for (const d of detect(upto)) {
      const side = d.bias === 'bullish' ? 'yes' : d.bias === 'bearish' ? 'no' : trend ? (trend > 0 ? 'no' : 'yes') : null; // indecision after a move: bet on the turn
      hits.push({ ...d, age, ts: last.ts, minutes, side, trend, streak, volRatio: avgV > 0 ? last.v / avgV : null, range: last.h - last.l });
    }
  }
  return { hits, candles: cs.slice(-14) };
}

// Which markets are worth scanning: liquid, quoted, closing at least 20 minutes from now (and within 48 hours).
export function pickUniverse(markets, now = Date.now(), limit = 60) {
  return markets
    .filter(m => m.yesBid > 0 && m.yesAsk > 0 && m.yesAsk - m.yesBid <= 0.1 && m.closeTs && m.closeTs - now > 20 * 60000 && m.closeTs - now <= 48 * 3600e3)
    .sort((a, b) => (b.vol24 || 0) - (a.vol24 || 0))
    .slice(0, limit);
}

// Scan a list of markets. `fetch1m(tickers)` returns a Map of ticker -> raw candlestick JSON (one batch at a time).
export async function screen(markets, fetch1m, { now = Date.now(), batch = 25, sleep = () => Promise.resolve(), minVolume = 0 } = {}) {
  const rows = [];
  let scanned = 0, failed = 0;
  for (let i = 0; i < markets.length; i += batch) {
    const group = markets.slice(i, i + batch);
    let got;
    try { got = await fetch1m(group.map(m => m.ticker)); } catch { failed += group.length; continue; }
    for (const m of group) {
      const raw = got.get(m.ticker);
      if (!raw) continue;
      scanned++;
      const ones = parse1m(raw);
      for (const tf of TIMEFRAMES) {
        const { hits, candles } = scanSeries(ones, tf, { now, minVolume });
        for (const h of hits) rows.push({ ticker: m.ticker, label: `${m.title}${m.subtitle ? ' — ' + m.subtitle : ''}`, yesBid: m.yesBid, yesAsk: m.yesAsk, closeTs: m.closeTs, vol24: m.vol24 || 0, ...h, candles: candles.map(c => [c.o, c.h, c.l, c.c]) });
      }
    }
    await sleep();
  }
  rows.sort((a, b) => a.age - b.age || a.minutes - b.minutes || (b.vol24 - a.vol24));
  return { rows, scanned, failed, at: now };
}


// ---- confidence ----
// A transparent score from 30 to 90, NOT a win probability: how textbook the candle is, whether it follows a real move,
// volume and size of the signal candle, the time frame, and how many time frames agree.
const BASE = { star: 58, engulfing: 56, hammer: 54, inverted: 54, piercing: 54, doji: 48, marubozu: 50, spinning: 42 };
export function scoreHit(h) {
  let s = BASE[h.kind] ?? 45;
  if (h.kind === 'doji') s += /Dragonfly|Gravestone/.test(h.pattern) ? 4 : h.bias === 'neutral' ? -3 : 0;
  if (h.kind !== 'marubozu' && h.trend) s += (h.side === 'yes' && h.trend < 0) || (h.side === 'no' && h.trend > 0) ? 8 : -6; // reversal after a move vs. against the move
  if (h.streak >= 3) s += 4;
  if (h.volRatio != null) s += h.volRatio >= 1.5 ? 6 : h.volRatio < 0.5 ? -6 : 0;
  s += h.range >= 0.08 ? 5 : h.range >= 0.04 ? 3 : 0;
  s += h.minutes >= 15 ? 4 : h.minutes >= 10 ? 2 : 0;
  return s;
}
export const ratingOf = c => (c >= 70 ? 'High' : c >= 55 ? 'Medium' : 'Low');

// One setup per market from the latest finished candles: tradable signals only (they have a side), merged across time frames.
// Time frames that agree add confidence; a market with conflicting sides is skipped.
export function buildSetups(rows) {
  const by = new Map();
  for (const r of rows) if (r.age === 0 && r.side) { if (!by.has(r.ticker)) by.set(r.ticker, []); by.get(r.ticker).push(r); }
  const out = [];
  for (const [ticker, hs] of by) {
    if (new Set(hs.map(h => h.side)).size > 1) continue;
    const side = hs[0].side, tfs = [...new Set(hs.map(h => h.minutes))].sort((a, b) => a - b);
    const best = hs.map(h => ({ h, s: scoreHit(h) })).sort((a, b) => b.s - a.s)[0];
    const ask = side === 'yes' ? hs[0].yesAsk : 1 - hs[0].yesBid;
    let conf = best.s + Math.min(2, tfs.length - 1) * 8;
    if (ask > 0.9 || ask < 0.1) conf -= 8; // almost no payout, or a longshot
    conf = Math.max(30, Math.min(90, Math.round(conf)));
    out.push({ ticker, label: hs[0].label, side, ask, yesBid: hs[0].yesBid, yesAsk: hs[0].yesAsk, closeTs: hs[0].closeTs, tfs, patterns: hs.map(h => `${h.minutes}m ${h.pattern}`), confidence: conf, rating: ratingOf(conf),
      key: `${ticker}|${side}|${Math.max(...hs.map(h => h.ts))}` });
  }
  return out.sort((a, b) => b.confidence - a.confidence);
}

export function formatSetup(x, now = Date.now()) {
  const mins = Math.max(0, Math.round((x.closeTs - now) / 60000));
  return [`📊 Bet ${x.side.toUpperCase()} (${Math.round(x.ask * 100)}c): ${x.label}`,
    `${x.patterns.join(' + ')}`,
    `Confidence ${x.confidence}% (${x.rating}) · closes in ${mins >= 60 ? Math.floor(mins / 60) + 'h ' + (mins % 60) + 'm' : mins + 'm'}`].join('\n');
}

// Which setups to send now: not already sent, not a repeat on the same market and side within 15 minutes, at or above the minimum confidence.
export function pickAlerts(setups, state, now = Date.now(), { minConf = 55, repeatMs = 15 * 60000, cap = 60 } = {}) {
  state.sent ||= {}; state.last ||= {}; state.day ||= { d: '', n: 0 };
  const today = new Date(now).toISOString().slice(0, 10);
  if (state.day.d !== today) state.day = { d: today, n: 0 };
  for (const [k, t] of Object.entries(state.sent)) if (now - t > 6 * 3600e3) delete state.sent[k];
  const out = [];
  for (const x of setups) {
    if (x.confidence < minConf || state.sent[x.key]) continue;
    const prev = state.last[x.ticker + '|' + x.side];
    if (prev && now - prev < repeatMs) continue;
    if (state.day.n >= cap) break;
    state.sent[x.key] = now; state.last[x.ticker + '|' + x.side] = now; state.day.n++;
    out.push(x);
  }
  return out;
}

// ---- saved settings and the sent-list ----
import fs from 'node:fs';
import path from 'node:path';
const FILE = () => path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'screener.json');
export const DEFAULT_SETTINGS = { alerts: false, minConf: 55 };
export function loadState() {
  try { const j = JSON.parse(fs.readFileSync(FILE(), 'utf8')); return { settings: { ...DEFAULT_SETTINGS, ...(j.settings || {}) }, state: j.state || {} }; }
  catch { return { settings: { ...DEFAULT_SETTINGS }, state: {} }; }
}
export function saveState(v) { fs.mkdirSync(path.dirname(FILE()), { recursive: true }); fs.writeFileSync(FILE(), JSON.stringify(v)); }
export function validateSettings(inp, cur) {
  const out = { ...cur };
  if (typeof inp.alerts === 'boolean') out.alerts = inp.alerts;
  if (inp.minConf !== undefined) { const v = Number(inp.minConf); if (!Number.isInteger(v) || v < 40 || v > 90) return { error: 'Minimum confidence must be a whole number from 40 to 90' }; out.minConf = v; }
  return { settings: out };
}
