import test from 'node:test';
import assert from 'node:assert/strict';
import { parse1m, aggregate, detect, scanSeries } from '../src/screener.js';

const C = (o, h, l, c, ts = 0, v = 10) => ({ ts, o, h, l, c, v });
const down = [C(.60, .61, .55, .56), C(.56, .57, .50, .51), C(.51, .52, .45, .46)]; // falling market
const up = [C(.40, .46, .39, .45), C(.45, .51, .44, .50), C(.50, .56, .49, .55)];

test('1-minute candles: trade prices first, bid/ask middle when nothing traded', () => {
  const j = { candlesticks: [
    { end_period_ts: 1800000060, price: { open_dollars: '0.50', high_dollars: '0.55', low_dollars: '0.48', close_dollars: '0.52' }, volume_fp: '4.00' },
    { end_period_ts: 1800000120, price: {}, yes_bid: { open_dollars: '0.50', high_dollars: '0.52', low_dollars: '0.49', close_dollars: '0.51' }, yes_ask: { open_dollars: '0.54', high_dollars: '0.56', low_dollars: '0.53', close_dollars: '0.55' }, volume_fp: '0.00' },
  ] };
  const r = parse1m(j);
  assert.equal(r.length, 2);
  assert.equal(r[0].ts, 1800000000 * 1000); assert.equal(r[0].h, 0.55); assert.equal(r[0].v, 4);
  assert.ok(Math.abs(r[1].c - 0.53) < 1e-9);
});

test('aggregate groups on clock boundaries and drops the unfinished bucket', () => {
  const m = i => C(0.50 + i * 0.01, 0.52 + i * 0.01, 0.49 + i * 0.01, 0.51 + i * 0.01, i * 60000);
  const mins = Array.from({ length: 12 }, (_, i) => m(i));
  const five = aggregate(mins, 5, 11 * 60000 + 1);
  assert.equal(five.length, 2); // minutes 0-4 and 5-9 are done; 10-11 is still forming
  assert.equal(five[0].o, 0.50); assert.equal(five[0].c, 0.55); assert.equal(five[0].v, 50);
  assert.equal(aggregate(mins, 15, 11 * 60000).length, 0);
});

test('doji family', () => {
  assert.equal(detect([...down, C(.50, .53, .47, .502)])[0].pattern, 'Long-legged doji');
  assert.equal(detect([...down, C(.50, .501, .45, .5005)])[0].pattern, 'Dragonfly doji');
  assert.equal(detect([...down, C(.50, .55, .499, .5005)])[0].pattern, 'Gravestone doji');
  assert.equal(detect([...down, C(.50, .52, .497, .501)])[0].pattern, 'Doji');
});

test('hammer vs hanging man, inverted hammer vs shooting star depend on the trend before', () => {
  const hammer = C(.50, .505, .44, .51);
  assert.deepEqual(detect([...down, hammer]).map(d => d.pattern), ['Hammer']);
  assert.deepEqual(detect([...up, C(.55, .555, .49, .56)]).map(d => [d.pattern, d.bias]), [['Hanging man', 'bearish']]);
  const inv = C(.50, .56, .498, .51);
  assert.deepEqual(detect([...down, inv]).map(d => [d.pattern, d.bias]), [['Inverted hammer', 'bullish']]);
  assert.deepEqual(detect([...up, C(.55, .61, .548, .56)]).map(d => d.pattern), ['Shooting star']);
});

test('marubozu, engulfing, piercing, stars', () => {
  assert.equal(detect([...down, C(.46, .54, .46, .54)])[0].pattern, 'Bullish marubozu');
  const e = detect([C(.55, .56, .50, .51), C(.51, .52, .48, .49), C(.48, .56, .47, .55)]);
  assert.ok(e.some(d => d.pattern === 'Bullish engulfing'));
  const b = detect([C(.50, .56, .49, .55), C(.54, .58, .53, .57), C(.58, .59, .49, .50)]);
  assert.ok(b.some(d => d.pattern === 'Bearish engulfing'));
  const ms = detect([C(.60, .61, .50, .51), C(.50, .51, .48, .49), C(.49, .60, .48, .58)]);
  assert.ok(ms.some(d => d.pattern === 'Morning star'));
  const pl = detect([C(.60, .61, .50, .51), C(.50, .58, .49, .57)]);
  assert.ok(pl.some(d => d.pattern === 'Piercing line'));
});

test('tiny candles are ignored (under 2c range)', () => {
  assert.deepEqual(detect([...down, C(.50, .505, .49, .5)]), []);
});

test('scanSeries finds a signal on the latest finished 5-minute candle', () => {
  const mk = (min, o, h, l, c) => C(o, h, l, c, min * 60000);
  const ones = [];
  // three falling 5-minute candles, then a hammer built from 1-minute candles
  for (let b = 0; b < 3; b++) for (let i = 0; i < 5; i++) { const base = .60 - b * .05 - i * .01; ones.push(mk(b * 5 + i, base, base + .005, base - .01, base - .01)); }
  ones.push(mk(15, .45, .455, .44, .445), mk(16, .445, .45, .40, .42), mk(17, .42, .43, .39, .43), mk(18, .43, .44, .42, .44), mk(19, .44, .48, .43, .475));
  const r = scanSeries(ones, 5, { now: 21 * 60000 });
  assert.ok(r.hits.some(h => h.age === 0 && /Hammer/.test(h.pattern)), JSON.stringify(r.hits));
  assert.equal(r.candles.length, 4);
});

import { pickUniverse, screen } from '../src/screener.js';
test('pickUniverse keeps liquid, tightly quoted, not-about-to-close markets, most traded first', () => {
  const now = 1e12, m = (t, o = {}) => ({ ticker: t, yesBid: .4, yesAsk: .42, closeTs: now + 3 * 3600e3, vol24: 100, ...o });
  const r = pickUniverse([m('A', { vol24: 50 }), m('B', { vol24: 900 }), m('C', { closeTs: now + 5 * 60000 }), m('D', { yesAsk: .6 }), m('E', { closeTs: now + 80 * 3600e3 })], now);
  assert.deepEqual(r.map(x => x.ticker), ['B', 'A']);
});

test('screen scans in batches and reports hits with the mini chart', async () => {
  const now = 25 * 60000, calls = [];
  const raw = (end, o, h, l, c) => ({ end_period_ts: end, price: { open_dollars: String(o), high_dollars: String(h), low_dollars: String(l), close_dollars: String(c) }, volume_fp: '5.00' });
  const cs = [];
  for (let b = 0; b < 3; b++) for (let i = 0; i < 5; i++) { const base = .60 - b * .05 - i * .01; cs.push(raw((b * 5 + i) * 60 + 60, base, base + .005, base - .01, base - .01)); }
  cs.push(raw(16 * 60, .45, .455, .44, .445), raw(17 * 60, .445, .45, .40, .42), raw(18 * 60, .42, .43, .39, .43), raw(19 * 60, .43, .44, .42, .44), raw(20 * 60, .44, .48, .43, .475));
  const mk = t => ({ ticker: t, title: 'T', subtitle: t, yesBid: .4, yesAsk: .42, closeTs: now + 3600e3, vol24: 500 });
  const r = await screen([mk('A'), mk('B'), mk('C')], async ts => { calls.push(ts.length); return new Map(ts.filter(t => t !== 'C').map(t => [t, { candlesticks: cs }])); }, { now, batch: 2 });
  assert.deepEqual(calls, [2, 1]);
  assert.equal(r.scanned, 2);
  assert.ok(r.rows.some(x => x.ticker === 'A' && x.minutes === 5 && /Hammer/.test(x.pattern) && x.candles.length));
  const failed = await screen([mk('A')], async () => { throw new Error('x'); }, { now });
  assert.equal(failed.failed, 1); assert.deepEqual(failed.rows, []);
});
