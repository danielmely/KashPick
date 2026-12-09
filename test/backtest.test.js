import test from 'node:test';
import assert from 'node:assert/strict';
import { snapshotMarkets, runBacktest, summarize, parseCandles } from '../src/backtest.js';

const H = 3600e3;
const CLOSE = Date.UTC(2026, 11, 8, 20, 0, 0);
// A 4-rung "above" ladder; rung T3 is priced far below its neighbours so it looks cheap.
const mk = (i, bid, ask, result) => ({
  meta: { ticker: `EV-T${i}`, eventTicker: 'EV', title: 'Index above?', subtitle: `Above ${i}`, closeTs: CLOSE, result },
  candles: [24, 12, 6, 3, 2].map(h => ({ ts: CLOSE - h * H, yesBid: bid, yesAsk: ask, vol: 500, oi: 2000 })),
});
const sample = [mk(1, 0.84, 0.86, 'yes'), mk(2, 0.62, 0.64, 'yes'), mk(3, 0.18, 0.20, 'yes'), mk(4, 0.10, 0.12, 'no')];

test('parseCandles reads dollar strings and drops empty quotes', () => {
  const c = parseCandles({ candlesticks: [
    { end_period_ts: 1700000000, yes_bid: { close_dollars: '0.4800' }, yes_ask: { close_dollars: '0.5000' }, volume_fp: '12.00', open_interest_fp: '300.00' },
    { end_period_ts: 1700003600, yes_bid: { close_dollars: null }, yes_ask: { close_dollars: null } },
  ] });
  assert.equal(c.length, 1);
  assert.deepEqual([c[0].ts, c[0].yesBid, c[0].yesAsk, c[0].vol, c[0].oi], [1700000000000, 0.48, 0.5, 12, 300]);
});

test('snapshotMarkets uses only data at or before t, skips stale and closed markets', () => {
  const t = CLOSE - 5 * H;
  const m = snapshotMarkets(sample, t);
  assert.equal(m.length, 4);
  assert.equal(m[0].yesAsk, 0.86);
  assert.equal(m[0].vol24, 1500, 'sums the 24h, 12h and 6h candles only (3h and 2h are in the future)');
  assert.equal(snapshotMarkets(sample, CLOSE - 10 * 60e3 + H).length, 0, 'closed markets drop out');
  assert.equal(snapshotMarkets(sample, CLOSE - 30 * H).length, 0, 'no candle yet');
  assert.equal(snapshotMarkets([{ ...sample[0], candles: [{ ts: CLOSE - 24 * H, yesBid: .5, yesAsk: .52, vol: 1, oi: 1 }] }], CLOSE - 10 * H).length, 0, 'stale quote ignored');
});

test('runBacktest never peeks past the scan time and books each market once', () => {
  const r = runBacktest(sample, { stake: 10, minEv: 0.0 });
  const keys = r.list.map(x => x.ticker + x.side);
  assert.equal(new Set(keys).size, keys.length);
  for (const x of r.list) assert.ok(x.ts < CLOSE - 10 * 60e3, 'bet placed before the close');
  assert.equal(r.trades, r.wins + r.list.filter(x => !x.won).length);
  const d = r.diag;
  assert.ok(d.scans > 0);
  assert.equal(d.scans, d.thin + d.noCandidate + d.allTaken + r.trades, 'every check is accounted for');
  assert.ok(d.bestEv.n > 0 && d.bestEv.max >= d.bestEv.median, 'near misses are measured too');
  assert.equal(d.best, undefined);
});

test('sell-at-target exit: sells when the bid reaches the gain, holds when it never does, off means settle', () => {
  const base = runBacktest(sample, { stake: 10, minEv: 0.0 });
  const first = base.list[base.list.length - 1];
  assert.equal(first.soldEarly, false);
  const close = sample.find(x => x.meta.ticker === first.ticker).meta.closeTs;
  assert.ok(first.ts + H < close);
  const spike = sample.map(x => x.meta.ticker !== first.ticker ? x : { ...x, candles: [...x.candles.filter(c => c.ts <= first.ts),
    first.side === 'yes' ? { ts: first.ts + H, yesBid: 0.97, yesAsk: 0.98, vol: 1, oi: 1 } : { ts: first.ts + H, yesBid: 0.02, yesAsk: 0.03, vol: 1, oi: 1 }] });
  const r = runBacktest(spike, { stake: 10, minEv: 0.0, sellPct: 50 });
  const t = r.list.find(x => x.ticker === first.ticker && x.ts === first.ts);
  assert.equal(t.soldEarly, true); assert.ok(t.pnl / t.cost >= 0.5, 'locked in at least the target'); assert.equal(t.won, true);
  assert.equal(runBacktest(spike, { stake: 10, minEv: 0.0, sellPct: 0 }).list.find(x => x.ticker === first.ticker && x.ts === first.ts).soldEarly, false);
  assert.equal(r.soldEarly >= 1, true);
});

test('summarize: pnl, win rate, drawdown, calibration', () => {
  const t = (won, price, estProb, ev) => ({ ts: 0, ticker: 'x', side: 'yes', price, fee: 0.02, contracts: 10, cost: 10 * (price + 0.02), estProb, ev, won, pnl: won ? 10 - 10 * (price + 0.02) : -10 * (price + 0.02) });
  const s = summarize([t(true, 0.4, 0.5, 0.06), t(false, 0.4, 0.5, 0.06), t(false, 0.4, 0.5, 0.06), t(true, 0.8, 0.9, 0.03)], 10);
  assert.equal(s.trades, 4); assert.equal(s.wins, 2); assert.equal(s.winRate, 0.5);
  assert.equal(Math.round(s.pnl * 100) / 100, Math.round((5.8 - 4.2 - 4.2 + 1.8) * 100) / 100);
  assert.ok(s.maxDrawdown > 0);
  assert.equal(s.calibration.find(b => b.lo === 0.5).n, 3);
  assert.equal(summarize([], 10).trades, 0);
});

// ---------- end to end against a fake Kalshi ----------
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

test('backtest job end to end: validates, loads history, reports results', async () => {
  const nowS = Math.floor(Date.now() / 1000), closeS = nowS - 6 * 3600;
  const markets = [1, 2, 3, 4, 5].map(i => ({ ticker: `KXFAKE-26-T${i * 10}`, event_ticker: 'KXFAKE-26', title: 'Fake index?', yes_sub_title: `Above ${i * 10}`,
    close_time: new Date(closeS * 1000).toISOString(), result: i <= 3 ? 'yes' : 'no', volume_fp: '9000.00' }));
  const price = { 1: [.9, .92], 2: [.7, .72], 3: [.18, .2], 4: [.3, .32], 5: [.1, .12] };
  const hits = { markets: 0, candles: 0 };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'); res.setHeader('content-type', 'application/json');
    if (u.pathname.endsWith('/markets') && u.searchParams.get('status') === 'settled') { hits.markets++; return res.end(JSON.stringify({ markets, cursor: '' })); }
    const cs = n => { const [b, a] = price[n / 10]; const out = []; for (let h = 40; h >= 0; h--) out.push({ end_period_ts: closeS - h * 3600, yes_bid: { close_dollars: String(b) }, yes_ask: { close_dollars: String(a) }, volume_fp: '400.00', open_interest_fp: '3000.00' }); return out; };
    if (u.pathname.endsWith('/markets/candlesticks')) {
      hits.candles++;
      return res.end(JSON.stringify({ markets: u.searchParams.get('market_tickers').split(',').map(t => ({ market_ticker: t, candlesticks: cs(Number(/T(\d+)$/.exec(t)[1])) })) }));
    }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise(r => srv.listen(0, r));
  const PORT = 5000 + Math.floor(Math.random() * 200), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-'));
  const child = spawn(process.execPath, ['src/server.js'], { cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, MOCK: '1', PORT: String(PORT), DATA_DIR: dir, APP_PASSCODE: 'pw', KALSHI_BASE: `http://localhost:${srv.address().port}/trade-api/v2`, BACKTEST_PAUSE_MS: '0' } });
  await new Promise((resolve, reject) => { child.stdout.on('data', d => String(d).includes('KashPick on') && resolve()); setTimeout(() => reject(new Error('start timeout')), 8000); });
  const call = async (p, body, pass = 'pw') => { const r = await fetch(`http://localhost:${PORT}${p}`, { method: body ? 'POST' : 'GET', headers: { 'x-passcode': pass, 'content-type': 'application/json' }, body: body && JSON.stringify(body) }); return { status: r.status, json: await r.json() }; };
  try {
    assert.equal((await call('/api/backtest/status', null, 'bad')).status, 401);
    assert.match((await call('/api/backtest/run', { days: 181, stake: 10, minEvPct: 2, maxEvents: 20 })).json.error, /Days must be/);
    assert.match((await call('/api/backtest/run', { days: 7, stake: 0, minEvPct: 2, maxEvents: 20 })).json.error, /Stake/);
    assert.equal((await call('/api/backtest/run', { days: 3, stake: 10, minEvPct: 0, maxEvents: 20 })).json.ok, true);
    let st;
    for (let i = 0; i < 50; i++) { st = (await call('/api/backtest/status')).json; if (!st.running && st.finishedAt) break; await new Promise(r => setTimeout(r, 100)); }
    assert.equal(st.error, null);
    assert.equal(st.result.sampleInfo.markets, 5);
    assert.equal(st.result.sampleInfo.withHistory, 5);
    assert.ok(st.result.trades > 0, 'finds at least one bet');
    assert.equal(st.result.wins + st.result.list.filter(x => !x.won).length, st.result.trades);
    assert.ok(Math.abs(st.result.pnl - st.result.list.reduce((a, x) => a + x.pnl, 0)) < 1e-6);
    assert.equal(hits.candles, 1, 'one batch call for all five markets');
    const lock = st.result.list.find(x => x.type === 'pair');
    assert.ok(lock && lock.won && lock.pnl > 0, 'a two-leg lock is scored from both legs and pays');
    assert.equal(st.result.learnCompare, null, 'learning only runs when asked');
    // second run uses the on-disk cache: no new candle requests
    await call('/api/backtest/run', { days: 3, stake: 10, minEvPct: 0, maxEvents: 20 });
    for (let i = 0; i < 50; i++) { st = (await call('/api/backtest/status')).json; if (!st.running) break; await new Promise(r => setTimeout(r, 100)); }
    assert.equal(hits.candles, 1, 'cached: no new candle requests');
    // asking for the learning comparison on a tiny sample degrades to a clear message instead of failing
    await call('/api/backtest/run', { days: 3, stake: 10, minEvPct: 0, maxEvents: 20, learn: true });
    for (let i = 0; i < 50; i++) { st = (await call('/api/backtest/status')).json; if (!st.running) break; await new Promise(r => setTimeout(r, 100)); }
    assert.equal(st.error, null);
    assert.match(st.result.learnCompare.error, /Not enough settled markets/);
  } finally { child.kill(); srv.close(); }
});

test('quick check re-prices the top picks every few seconds without a full sweep', async () => {
  const closeMs = Date.now() + 3 * 3600e3;
  let ask = 0.44, sweeps = 0, quick = 0;
  const mkt = (i, bid, ask) => ({ ticker: `KXQ-T${i}`, event_ticker: 'KXQ', title: 'Q?', yes_sub_title: `Above ${i}`, status: 'active', close_time: new Date(closeMs).toISOString(),
    yes_bid_dollars: bid.toFixed(2), yes_ask_dollars: ask.toFixed(2), volume_24h_fp: '5000.00', open_interest_fp: '9000.00' });
  const all = () => [mkt(1, .79, .81), mkt(2, .64, .66), mkt(3, ask - .02, ask), mkt(4, .37, .39), mkt(5, .24, .26)];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'); res.setHeader('content-type', 'application/json');
    if (u.pathname.endsWith('/markets') && u.searchParams.get('tickers')) { quick++; const want = u.searchParams.get('tickers').split(','); return res.end(JSON.stringify({ markets: all().filter(m => want.includes(m.ticker)) })); }
    if (u.pathname.endsWith('/markets')) { sweeps++; return res.end(JSON.stringify({ markets: all(), cursor: '' })); }
    res.end('{}');
  });
  await new Promise(r => srv.listen(0, r));
  const PORT = 5300 + Math.floor(Math.random() * 100);
  const child = spawn(process.execPath, ['src/server.js'], { cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, PORT: String(PORT), DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'qc-')), KALSHI_BASE: `http://localhost:${srv.address().port}/trade-api/v2`, SCAN_SECONDS: '600', CHECK_SECONDS: '1' } });
  await new Promise((resolve, reject) => { child.stdout.on('data', d => String(d).includes('KashPick on') && resolve()); setTimeout(() => reject(new Error('start timeout')), 8000); });
  const state = async () => (await fetch(`http://localhost:${PORT}/api/state`)).json();
  try {
    await new Promise(r => setTimeout(r, 800));
    const s1 = await state();
    const before = s1.top.find(c => c.legs[0].ticker === 'KXQ-T3');
    assert.ok(before, 'rung 3 is a candidate at 44c');
    assert.equal(sweeps, 1);
    ask = 0.40; // the market moves; only a quick check can notice before the next 10-minute sweep
    await new Promise(r => setTimeout(r, 2600));
    const s2 = await state();
    const after = s2.top.find(c => c.legs[0].ticker === 'KXQ-T3' && c.legs[0].side === 'yes');
    assert.ok(after && Math.abs(after.legs[0].price - 0.40) < 1e-9, 'price updated to 40c');
    assert.equal(sweeps, 1, 'no extra full sweep');
    assert.ok(quick >= 2, 'quick checks ran');
    assert.ok(s2.lastCheckAt > s1.lastCheckAt);
  } finally { child.kill(); srv.close(); }
});
