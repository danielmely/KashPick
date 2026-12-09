import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { scoreMarkets, CFG } from '../src/scoring.js';
import * as filters from '../src/filters.js';

const load = f => JSON.parse(fs.readFileSync(new URL(f, import.meta.url), 'utf8'));
const NOW = 1_800_000_000_000;
const withTimes = fx => fx.markets.map(m => ({ ...m, closeTs: NOW + m.closeInMin * 60000 }));
const withFilters = (over, fn) => {
  const saved = { ...CFG };
  try { filters.apply({ ...filters.DEFAULTS, ...over }); return fn(); } finally { Object.assign(CFG, saved); }
};

test('filters: defaults match the built-in scoring settings, bounds are enforced', () => {
  const saved = { ...CFG };
  filters.apply(filters.DEFAULTS);
  for (const k of ['minEv', 'maxSpread', 'minAsk', 'maxAsk', 'minVolume24', 'maxCloseHours']) assert.equal(CFG[k], saved[k], k);
  Object.assign(CFG, saved);
  assert.match(filters.validate({ minEvPct: 99 }).error, /Minimum expected profit/);
  assert.match(filters.validate({ maxHours: 72 }).error, /Time until it closes/);
  assert.match(filters.validate({ minPriceC: 50, maxPriceC: 50 }).error, /Lowest price must be below/);
  assert.equal(filters.validate({ minEvPct: 5 }).settings.minEvPct, 5);
});

test('filters change what the best bet can be', () => {
  const mk = withTimes(load('./fixtures.json'));
  const base = scoreMarkets(mk, NOW);
  assert.ok(base.pick);
  assert.equal(withFilters({ minEvPct: 50 }, () => scoreMarkets(mk, NOW).pick), null, 'nothing clears 50%');
  const hi = withFilters({ minWinPct: 40 }, () => scoreMarkets(mk, NOW));
  for (const c of hi.top) { const cost = c.legs.reduce((a, l) => a + l.price + l.fee, 0); assert.ok((1 - cost) / cost >= 0.4 - 1e-9); }
  const sure = withFilters({ minProbPct: 60 }, () => scoreMarkets(mk, NOW));
  for (const c of sure.top) assert.ok(c.estProb >= 0.6 || c.type === 'pair', 'only bets with a high enough chance to win');
  const conf = withFilters({ minConfPct: 60 }, () => scoreMarkets(mk, NOW));
  for (const c of conf.top) assert.ok(c.confidence >= 0.6);
  const range = withFilters({ minPriceC: 20, maxPriceC: 80 }, () => scoreMarkets(mk, NOW));
  for (const c of range.top) for (const l of c.legs) assert.ok(l.price >= 0.2 && l.price <= 0.8);
  const arb = withTimes(load('./fixtures_arb.json'));
  assert.equal(scoreMarkets(arb, NOW).pick.type, 'pair');
  assert.ok(withFilters({ allowPairs: false }, () => scoreMarkets(arb, NOW).top.every(c => c.type === 'single')));
});

test('filters API: saved, validated, applied to the live best bet, survives restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'filt-'));
  const PORT = 5100 + Math.floor(Math.random() * 200);
  const start = async () => {
    const child = spawn(process.execPath, ['src/server.js'], { env: { ...process.env, MOCK: '1', PORT: String(PORT), DATA_DIR: dir, APP_PASSCODE: 'letmein' }, cwd: new URL('..', import.meta.url).pathname });
    await new Promise((res, rej) => { child.stdout.on('data', d => String(d).includes('KashPick on') && res()); child.on('exit', c => rej(new Error('exit ' + c))); setTimeout(() => rej(new Error('timeout')), 8000); });
    return child;
  };
  const call = async (p, body, pass = 'letmein') => { const r = await fetch(`http://localhost:${PORT}${p}`, { method: body ? 'POST' : 'GET', headers: { 'x-passcode': pass, 'content-type': 'application/json' }, body: body && JSON.stringify(body) }); return { status: r.status, json: await r.json() }; };
  let app = await start();
  try {
    assert.equal((await call('/api/filters')).json.settings.minEvPct, 2);
    assert.equal((await call('/api/filters', { minEvPct: 5 }, 'bad')).status, 401);
    assert.equal((await call('/api/filters', { minEvPct: 500 })).status, 400);
    assert.ok((await call('/api/state')).json.pick, 'mock data has a best bet at the defaults');
    assert.equal((await call('/api/filters', { minEvPct: 50 })).status, 200);
    assert.equal((await call('/api/state')).json.pick, null, 'applied immediately');
    app.kill(); app = await start();
    assert.equal((await call('/api/filters')).json.settings.minEvPct, 50, 'saved on disk');
    assert.equal((await call('/api/filters', { reset: true })).json.settings.minEvPct, 2);
    assert.ok((await call('/api/state')).json.pick);
  } finally { app.kill(); }
});
