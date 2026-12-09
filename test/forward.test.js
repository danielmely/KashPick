import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as fw from '../src/forward.js';

const file = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fw-')), 'forward.json');
const pick = (over = {}) => ({ type: 'single', signals: ['calibration'], ev: 0.04, estProb: 0.6, confidence: 0.4, closeTs: 1000,
  legs: [{ ticker: 'A', side: 'yes', price: 0.5, fee: 0.0175, subtitle: 'Over 3' }], ...over });

test('logs each distinct bet once with a flat stake', () => {
  const f = file();
  const e = fw.record(pick(), 1, { file: f });
  assert.equal(e.n, 19);
  assert.equal(fw.record(pick(), 2, { file: f }), null);
  assert.ok(fw.record(pick({ legs: [{ ticker: 'B', side: 'no', price: 0.4, fee: 0.02 }] }), 3, { file: f }));
  assert.equal(fw.load(f).entries.length, 2);
});

test('settles winners and losers, waits for unresolved markets', async () => {
  const f = file();
  fw.record(pick(), 1, { file: f });
  await fw.settle(async () => ({ status: 'active' }), 2000, { file: f });
  assert.equal(fw.load(f).entries[0].status, 'open');
  await fw.settle(async () => ({ status: 'settled', result: 'yes' }), 2000, { file: f });
  const s = fw.stats(fw.load(f));
  assert.equal(s.wins, 1);
  assert.ok(s.pnl > 0 && s.roi > 0);
  assert.equal(s.byGroup.calibration.settled, 1);
});

test('two-leg locks and ladder bets are grouped separately', async () => {
  const f = file();
  fw.record(pick({ signals: ['calibration', 'ladder'] }), 1, { file: f });
  fw.record(pick({ type: 'pair', signals: ['ladder-arb'], legs: [{ ticker: 'C', side: 'yes', price: 0.4, fee: 0.02 }, { ticker: 'D', side: 'no', price: 0.5, fee: 0.02 }] }), 1, { file: f });
  const s = fw.stats(fw.load(f));
  assert.equal(s.byGroup.ladder.open, 1);
  assert.equal(s.byGroup.lock.open, 1);
  assert.equal(s.enough, false);
});
