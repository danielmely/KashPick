import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fee, calAdj, scoreMarkets } from '../src/scoring.js';
import { normalizeMarket } from '../src/kalshi.js';

const load = f => JSON.parse(fs.readFileSync(new URL(f, import.meta.url), 'utf8'));
const NOW = 1_800_000_000_000;
const withTimes = fx => fx.markets.map(m => ({ ...m, closeTs: NOW + m.closeInMin * 60000 }));

test('fee peaks at 50c and shrinks toward the edges', () => {
  assert.ok(Math.abs(fee(0.5) - 0.0175) < 1e-9);
  assert.ok(fee(0.95) < fee(0.5));
});

test('calibration prior: favorites up, longshots down, 50c neutral', () => {
  assert.ok(calAdj(0.95) > 0);
  assert.ok(calAdj(0.05) < 0);
  assert.equal(calAdj(0.5), 0);
  assert.ok(Math.abs(calAdj(0.95)) <= 0.03);
});

test('filters out wide-spread, illiquid, too-soon and too-far markets', () => {
  const r = scoreMarkets(withTimes(load('./fixtures.json')), NOW);
  const tickers = new Set(r.top.flatMap(c => c.legs.map(l => l.ticker)));
  for (const bad of ['WIDE-1', 'ILLIQ-1', 'SOON-1', 'FAR-1']) assert.ok(!tickers.has(bad), bad);
  assert.ok(r.eligible < r.scanned);
});

test('returns a pick whose net return clears the bar and is sorted best-first', () => {
  const r = scoreMarkets(withTimes(load('./fixtures.json')), NOW);
  assert.ok(r.pick);
  assert.ok(r.pick.ev >= 0.02);
  for (let i = 1; i < r.top.length; i++) assert.ok(r.top[i - 1].score >= r.top[i].score);
});

test('ladder dislocation produces a ladder-flagged signal on the cheap rung', () => {
  const r = scoreMarkets(withTimes(load('./fixtures.json')), NOW);
  const lad = r.top.find(c => c.signals.includes('ladder'));
  assert.ok(lad, 'expected a ladder-flagged candidate');
});

test('inconsistent ladder is detected as a two-leg lock and wins', () => {
  const r = scoreMarkets(withTimes(load('./fixtures_arb.json')), NOW);
  assert.equal(r.pick.type, 'pair');
  assert.equal(r.pick.legs.length, 2);
  const cost = r.pick.legs.reduce((s, l) => s + l.price + l.fee, 0);
  assert.ok(cost < 1, 'locked pair must cost less than the $1 minimum payout');
  assert.equal(r.pick.legs[0].side, 'yes');
  assert.equal(r.pick.legs[1].side, 'no');
});

test('a perfectly efficient book yields no bet', () => {
  const m = [{ ticker: 'A', eventTicker: 'A', title: 't', subtitle: 'x', yesBid: 0.49, yesAsk: 0.51, noBid: 0.49, noAsk: 0.51, vol24: 9999, oi: 9999, closeTs: NOW + 3600000 }];
  assert.equal(scoreMarkets(m, NOW).pick, null);
});

test('normalizeMarket reads dollar-string fields from the live format', () => {
  const n = normalizeMarket({
    ticker: 'KXBTCD-26DEC0813-T46799.99', event_ticker: 'KXBTCD-26DEC0813', yes_sub_title: '$46,800 or above',
    close_time: '2026-12-08T18:00:00Z', yes_bid_dollars: '0.5100', yes_ask_dollars: '0.5200',
    no_bid_dollars: '0.4800', no_ask_dollars: '0.4900', volume_24h_fp: '140299.87', open_interest_fp: '57920.08', status: 'active',
  }, { title: 'BTC price today at 1pm EST?' });
  assert.equal(n.yesAsk, 0.52);
  assert.equal(n.noAsk, 0.49);
  assert.equal(n.vol24, 140299.87);
  assert.equal(n.closeTs, Date.parse('2026-12-08T18:00:00Z'));
});

test('normalizeMarket falls back to integer cents and derives the missing side', () => {
  const n = normalizeMarket({ ticker: 'T', yes_bid: 40, yes_ask: 44, close_time: '2026-12-08T18:00:00Z' });
  assert.equal(n.yesBid, 0.4);
  assert.ok(Math.abs(n.noAsk - 0.6) < 1e-9);
});

test('paper ledger: logs a pick, never double-books a ticker, settles correctly', async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-'));
  const paper = await import('../src/paper.js?' + Date.now());
  const r = scoreMarkets(withTimes(load('./fixtures_arb.json')), NOW);
  let l = paper.autoLog(r.pick, NOW);
  assert.equal(l.positions.length, 2);
  l = paper.autoLog(r.pick, NOW + 31 * 60000, l); // same tickers still open
  assert.equal(l.positions.length, 2);

  const closeAfter = l.positions[0].closeTs + 1000;
  // YES leg wins, NO leg loses on this outcome
  await paper.settleOpen(async t => ({ ticker: t, status: 'settled', result: 'yes' }), l, closeAfter);
  const won = l.positions.find(p => p.status === 'won');
  const lost = l.positions.find(p => p.status === 'lost');
  assert.ok(won && lost);
  assert.ok(Math.abs(won.pnl - (won.contracts - won.cost)) < 1e-9);
  assert.ok(Math.abs(lost.pnl + lost.cost) < 1e-9);
  const s = paper.stats(l);
  assert.equal(s.trades, 2);
});

test('scan reports why markets were rejected', () => {
  const r = scoreMarkets(withTimes(load('./fixtures.json')), NOW);
  assert.equal(r.rejected.wideSpread, 1);
  assert.equal(r.rejected.illiquid, 1);
  assert.equal(r.rejected.closingSoon, 1);
  assert.equal(r.rejected.closesTooFar, 1);
});

test('Take Trade: honors the chosen amount, blocks duplicates and overspend', async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-'));
  const paper = await import('../src/paper.js?take' + Date.now());
  const r = scoreMarkets(withTimes(load('./fixtures.json')), NOW);
  const per = r.pick.legs.reduce((s, g) => s + g.price + g.fee, 0);
  let l = paper.load();
  assert.equal(paper.takeTrade(r.pick, 0.5, NOW, l).ok, false);          // below $1
  assert.equal(paper.takeTrade(r.pick, 5000, NOW, l).ok, false);         // more than cash
  const out = paper.takeTrade(r.pick, 25, NOW, l);
  assert.ok(out.ok);
  assert.equal(out.contracts, Math.floor(25 / per));
  assert.ok(out.cost <= 25);
  assert.equal(l.positions.at(-1).manual, true);
  assert.equal(paper.takeTrade(r.pick, 25, NOW, l).ok, false);           // already held
  assert.ok(Math.abs(paper.cash(l) - (1000 - out.cost)) < 1e-9);
});

test('multi-outcome set lock: NO on every market of an exclusive event pays at least N-1', async () => {
  const { scoreMarkets } = await import('../src/scoring.js');
  const now = Date.now(), mk = (i, bid) => ({ ticker: `S${i}`, eventTicker: 'EV', title: 'Winner', subtitle: `P${i}`, closeTs: now + 6 * 3600e3,
    yesBid: bid, yesAsk: bid + 0.02, noBid: 1 - bid - 0.02, noAsk: 1 - bid, vol24: 500, oi: 900, mutuallyExclusive: true });
  const r = scoreMarkets([mk(1, 0.3), mk(2, 0.3), mk(3, 0.3), mk(4, 0.25)], now);
  const set = r.top.find(c => c.signals.includes('set-lock'));
  assert.ok(set, 'set lock found');
  assert.equal(set.legs.length, 4);
  assert.equal(set.payout, 3);
  assert.ok(set.ev > 0.02 && set.legs.every(l => l.side === 'no'));
  // not exclusive, or priced fairly: no lock
  assert.ok(!scoreMarkets([mk(1, 0.3), mk(2, 0.3), mk(3, 0.3), mk(4, 0.25)].map(m => ({ ...m, mutuallyExclusive: false })), now).top.some(c => c.signals.includes('set-lock')));
  assert.ok(!scoreMarkets([mk(1, 0.25), mk(2, 0.25), mk(3, 0.25), mk(4, 0.2)], now).top.some(c => c.signals.includes('set-lock')));
});
