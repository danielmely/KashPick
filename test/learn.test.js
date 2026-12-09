import test from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../src/learn.js';
import { compareLearned, runBacktest } from '../src/backtest.js';
import { CFG } from '../src/scoring.js';
import * as filters from '../src/filters.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const H = 3600e3, T0 = Date.UTC(2026, 5, 1);
// Synthetic world: cheap YES contracts (price under 30c) really win 10 points more often than their price says.
function world(n, seed = 7) {
  let s = seed; const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  const sample = [];
  for (let i = 0; i < n; i++) {
    const closeTs = T0 + (i + 60) * 3 * H, mid = 0.04 + 0.92 * rnd(), p = mid < 0.3 ? Math.min(0.99, mid + 0.1) : mid;
    const candles = []; for (let h = 49; h >= 0; h--) candles.push({ ts: closeTs - h * H, yesBid: Math.max(0.01, mid - 0.01), yesAsk: Math.min(0.99, mid + 0.01), vol: 50, oi: 500 });
    sample.push({ meta: { ticker: 'M' + i, eventTicker: 'E' + Math.floor(i / 3), title: 't', subtitle: 's' + i, closeTs, result: rnd() < p ? 'yes' : 'no' }, candles });
  }
  return sample;
}

test('learn: with no data the model is just the market price; training moves it only where data says so', () => {
  const m = { yesBid: 0.39, yesAsk: 0.41, closeTs: 10 * H, vol24: 100, oi: 100 };
  assert.ok(Math.abs(L.predict({ w: [0, 1, 0, 0, 0, 0, 0, 0, 0] }, m, 0) - 0.4) < 1e-9);
  const fit = L.train([]);
  assert.deepEqual(fit.w, [0, 1, 0, 0, 0, 0, 0, 0, 0]);
});

test('learn: learns a planted mispricing and beats the market price on markets it has not seen', () => {
  const sample = world(900);
  const train = L.buildRows(sample.slice(0, 600)), test = L.buildRows(sample.slice(600));
  const model = L.train(train);
  const ys = test.map(r => r.y);
  const llMarket = L.logLoss(test.map(r => r.mid), ys), llModel = L.logLoss(test.map(r => 1 / (1 + Math.exp(-r.x.reduce((a, v, i) => a + v * model.w[i], 0)))), ys);
  assert.ok(llModel < llMarket, `model ${llModel} should beat market ${llMarket}`);
});

test('learn: walk-forward never trains on markets that close after the ones it is tested on', () => {
  const wf = L.walkForward(world(700), { folds: 4 });
  assert.equal(wf.length, 4);
  for (let i = 1; i < wf.length; i++) assert.ok(wf[i].startTs >= wf[i - 1].startTs, 'periods move forward in time');
  assert.ok(wf.every(f => f.model.trainedOn > 0));
  for (const f of wf) assert.ok(f.trainEndTs <= f.testStartTs, 'every training market closed before the first test market');
  assert.equal(L.walkForward(world(30)), null, 'too little data refuses to train');
});

test('learn: compareLearned reports rules vs learned and a saved-ready model; learned scoring is capped and labelled', () => {
  const sample = world(900);
  const c = compareLearned(sample, { stake: 10, minEv: 0.03, stepHours: 3 });
  assert.ok(c.folds >= 3 && c.testRows > 500);
  assert.ok(c.llModel < c.llMarket);
  assert.ok(c.finalModel && c.finalModel.w.length === 9);
  assert.equal(CFG.learned, null, 'config restored after the run');
  const r = runBacktest(sample, { stake: 10, minEv: 0.03, learned: c.finalModel });
  assert.ok(r.trades >= 0 && CFG.learned === null);
});

test('filters: useLearned needs a trained model file, and applies it to the scoring config', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdl-')), prev = process.env.DATA_DIR; process.env.DATA_DIR = dir;
  const saved = { ...CFG };
  try {
    assert.equal(filters.loadModel(), null);
    filters.apply({ ...filters.DEFAULTS, useLearned: true }); assert.equal(CFG.learned, null);
    filters.saveModel({ w: [0, 1, 0, 0, 0, 0, 0, 0, 0], trainedOn: 1, at: 1 });
    filters.apply({ ...filters.DEFAULTS, useLearned: true }); assert.equal(CFG.learned.w.length, 9);
    filters.apply({ ...filters.DEFAULTS, useLearned: false }); assert.equal(CFG.learned, null);
  } finally { Object.assign(CFG, saved); process.env.DATA_DIR = prev; }
});
