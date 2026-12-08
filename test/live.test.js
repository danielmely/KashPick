import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import * as live from '../src/live.js';

const NOW = Date.UTC(2026, 11, 8, 17, 0, 0);
const S = { enabled: true, perTrade: 5, daily: 20 };
const pick = (o = {}) => ({ type: 'single', estProb: 0.479, legs: [{ ticker: 'T1', side: 'yes', price: 0.44, fee: 0.017, title: 't', subtitle: 's' }], ...o });
const quote = (o = {}) => ({ ticker: 'T1', status: 'active', closeTs: NOW + 2 * 3600e3, yesAsk: 0.44, noAsk: 0.57, ...o });
const plan = (o = {}) => live.planOrder({ pick: pick(), amount: 5, quote: quote(), settings: S, spent: 0, balance: 100, now: NOW, ...o });
const err = r => (r.ok ? null : r.error);

test('planOrder: happy path sizes the order from the fresh price', () => {
  const r = plan();
  assert.ok(r.ok);
  assert.deepEqual({ ...r.order, notional: undefined }, { ticker: 'T1', side: 'yes', count: 10, limitCents: 44, notional: undefined, estProb: 0.479 });
  assert.ok(r.order.notional <= 5 && r.order.notional > 4.5);
});

test('planOrder: every refusal', () => {
  assert.match(err(plan({ settings: { ...S, enabled: false } })), /switched off/);
  assert.match(err(plan({ pick: pick({ type: 'pair', legs: [pick().legs[0], pick().legs[0]] }) })), /paper-only/);
  assert.match(err(plan({ amount: 0.5 })), /at least \$1/);
  assert.match(err(plan({ amount: NaN })), /at least \$1/);
  assert.match(err(plan({ amount: 5.01 })), /per-trade limit/);
  assert.match(err(plan({ quote: quote({ status: 'closed' }) })), /not open/);
  assert.match(err(plan({ quote: quote({ closeTs: NOW + 5 * 60e3 }) })), /closes too soon/);
  assert.match(err(plan({ quote: quote({ ticker: 'OTHER' }) })), /did not match/);
  assert.match(err(plan({ quote: quote({ yesAsk: 0.47 }) })), /Price moved from 44c to 47c/);
  assert.match(err(plan({ pick: pick({ estProb: 0.45 }) })), /edge is gone/);
  assert.match(err(plan({ spent: 18 })), /Daily limit/);
  assert.match(err(plan({ balance: 3 })), /Not enough Kalshi balance/);
});

test('planOrder: small price drift inside the 2c allowance is accepted and limit is the fresh ask', () => {
  const r = plan({ quote: quote({ yesAsk: 0.46 }) });
  assert.ok(r.ok);
  assert.equal(r.order.limitCents, 46);
});

test('orderBody uses explicit side/action and IOC', () => {
  const b = live.orderBody({ ticker: 'T1', side: 'no', count: 3, limitCents: 57 }, 'cid');
  assert.deepEqual(b, { ticker: 'T1', side: 'ask', count: '3.00', price: '0.43', time_in_force: 'immediate_or_cancel', self_trade_prevention_type: 'taker_at_cross', client_order_id: 'cid' });
  const y = live.orderBody({ ticker: 'T1', side: 'yes', count: 1, limitCents: 44 }, 'c');
  assert.deepEqual([y.side, y.price, y.count], ['bid', '0.44', '1.00']);
});

test('summarizeResponse: fills, partial, unfilled, and unknown shapes', () => {
  const o = { count: 10, notional: 4.57 };
  const full = live.summarizeResponse({ order: { order_id: 'x', fill_count: 10, taker_fill_cost: 440, taker_fees: 18 } }, o);
  assert.deepEqual({ s: full.status, f: full.fills, spend: full.spend }, { s: 'filled', f: 10, spend: 4.58 });
  assert.equal(live.summarizeResponse({ order: { fill_count: 4, taker_fill_cost: 176, taker_fees: 7 } }, o).status, 'partial');
  const v2 = live.summarizeResponse({ order_id: 'z', fill_count: '10.00', remaining_count: '0.00', average_fill_price: '0.4400', average_fee_paid: '0.0172' }, { ...o, side: 'yes' });
  assert.deepEqual({ s: v2.status, f: v2.fills, spend: v2.spend, id: v2.orderId }, { s: 'filled', f: 10, spend: 4.57, id: 'z' });
  const v2no = live.summarizeResponse({ order_id: 'n', fill_count: '10.00', average_fill_price: '0.6800', average_fee_paid: '0.0170' }, { ...o, side: 'no' });
  assert.equal(v2no.spend, 3.37, 'NO bought at 32c = YES sold at 68c');
  assert.equal(live.summarizeResponse({ order_id: 'u', fill_count: '0.00', remaining_count: '0.00' }, o).status, 'unfilled');
  const none = live.summarizeResponse({ order: { fill_count: 0 } }, o);
  assert.deepEqual({ s: none.status, spend: none.spend }, { s: 'unfilled', spend: 0 });
  const odd = live.summarizeResponse({ order: { order_id: 'y' } }, o);
  assert.deepEqual({ s: odd.status, spend: odd.spend }, { s: 'submitted', spend: 4.57 });
});

test('daily spend resets at midnight Eastern, and settings are bounded', () => {
  const l = { orders: [{ ts: Date.UTC(2026, 11, 8, 4, 30), spend: 7 }, { ts: Date.UTC(2026, 11, 8, 5, 30), spend: 3 }, { ts: NOW, spend: 2 }] };
  assert.equal(live.spentToday(l, NOW), 5);
  const cur = { enabled: false, perTrade: 5, daily: 20 };
  assert.equal(live.validateSettings({ perTrade: 0 }, cur).error.includes('between $1 and $100'), true);
  assert.ok(live.validateSettings({ daily: 501 }, cur).error);
  assert.ok(live.validateSettings({ perTrade: 30, daily: 20 }, cur).error.includes('cannot be higher'));
  assert.deepEqual(live.validateSettings({ enabled: true, perTrade: 10, daily: 40 }, cur).settings, { enabled: true, perTrade: 10, daily: 40 });
});

// ---------- end to end against a fake Kalshi that verifies signatures ----------
const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' });

function fakeKalshi() {
  const f = { orders: [], ask: 0.44, orderMode: 'fill', balance: 5000, posts: 0, delayMs: 0 };
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      const json = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.method === 'GET' && req.url.startsWith('/trade-api/v2/markets/')) {
        const t = decodeURIComponent(req.url.split('/').pop());
        return json(200, { market: { ticker: t, status: 'active', close_time: new Date(Date.now() + 2 * 3600e3).toISOString(),
          yes_bid_dollars: (f.ask - 0.01).toFixed(4), yes_ask_dollars: f.ask.toFixed(4), no_bid_dollars: (0.99 - f.ask).toFixed(4), no_ask_dollars: (1 - f.ask + 0.01).toFixed(4),
          volume_24h_fp: '9999', open_interest_fp: '9999' } });
      }
      const ts = req.headers['kalshi-access-timestamp'], sig = req.headers['kalshi-access-signature'];
      const signed = sig && req.headers['kalshi-access-key'] === 'good-key-id-1234' && crypto.verify('sha256', Buffer.from(`${ts}${req.method}${req.url}`),
        { key: rsa.publicKey, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST }, Buffer.from(sig, 'base64'));
      if (!signed) return json(401, { error: { code: 'bad_signature' } });
      if (req.method === 'GET' && req.url === '/trade-api/v2/portfolio/balance') return json(200, { balance: f.balance, portfolio_value: 0 });
      if (req.method === 'POST' && req.url === '/trade-api/v2/portfolio/events/orders') {
        f.posts++;
        if (f.delayMs) await new Promise(r => setTimeout(r, f.delayMs));
        const o = JSON.parse(body); f.orders.push(o);
        if (f.orderMode === 'reject') return json(400, { error: { code: 'insufficient_balance' } });
        if (f.orderMode === 'crash') return json(500, { error: { code: 'internal' } });
        if (f.orderMode === 'nofill') return json(201, { order_id: 'o1', fill_count: '0.00', remaining_count: '0.00', ts_ms: 1 });
        const px = Number(o.price);
        return json(201, { order_id: 'o' + f.posts, fill_count: o.count, remaining_count: '0.00', average_fill_price: o.price, average_fee_paid: (0.07 * px * (1 - px)).toFixed(4), ts_ms: 1 });
      }
      json(404, {});
    });
  });
  return new Promise(r => srv.listen(0, () => r({ srv, f, port: srv.address().port })));
}

async function startApp(env) {
  const child = spawn(process.execPath, ['src/server.js'], { env: { ...process.env, MOCK: '1', ...env }, cwd: new URL('..', import.meta.url).pathname });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', d => String(d).includes('KashPick on') && resolve());
    child.on('exit', c => reject(new Error('app exited ' + c)));
    setTimeout(() => reject(new Error('app start timeout')), 8000);
  });
  return child;
}

test('live orders end to end', async () => {
  const fake = await fakeKalshi();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-'));
  const PORT = 4700 + Math.floor(Math.random() * 200);
  const base = `http://localhost:${fake.port}/trade-api/v2`;
  const app = await startApp({ PORT: String(PORT), DATA_DIR: dir, APP_PASSCODE: 'letmein', KALSHI_AUTH_BASE: base, KALSHI_BASE: base });
  const call = async (p, { method = 'GET', pass = 'letmein', body } = {}) => {
    const r = await fetch(`http://localhost:${PORT}${p}`, { method, headers: { 'x-passcode': pass, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, json: JSON.parse(text), text };
  };
  try {
    const st = await call('/api/state', { pass: '' });
    assert.equal(st.json.live.enabled, false);
    const key = st.json.pick.legs.map(l => `${l.ticker}:${l.side}`).join('|');
    const order = (o = {}) => call('/api/live/order', { method: 'POST', body: { key, amount: 5, confirm: true, ...o } });

    // locked down by default
    assert.equal((await call('/api/live/status', { pass: 'bad' })).status, 401);
    assert.equal((await order()).status, 400);
    assert.equal(fake.f.posts, 0);

    // cannot arm without a Kalshi key
    assert.match((await call('/api/live/settings', { method: 'POST', body: { enabled: true } })).json.error, /Connect your Kalshi key/);
    assert.equal((await call('/api/kalshi/connect', { method: 'POST', body: { keyId: 'good-key-id-1234', privateKey: pem } })).status, 200);

    // bounds
    assert.equal((await call('/api/live/settings', { method: 'POST', body: { enabled: true, perTrade: 500, daily: 900 } })).status, 400);
    const armed = await call('/api/live/settings', { method: 'POST', body: { enabled: true, perTrade: 5, daily: 8 } });
    assert.equal(armed.status, 200);
    assert.equal((await call('/api/state', { pass: '' })).json.live.enabled, true);

    // guards
    assert.match((await order({ confirm: false })).json.error, /Confirmation required/);
    assert.match((await order({ confirm: undefined })).json.error, /Confirmation required/);
    assert.match((await order({ amount: 6 })).json.error, /per-trade limit/);
    assert.equal((await order({ key: 'nope' })).status, 409);
    fake.f.ask = 0.49;
    assert.match((await order()).json.error, /Price moved/);
    assert.equal(fake.f.posts, 0, 'no order sent for any refused request');
    fake.f.ask = 0.44;

    // Kalshi says no: nothing is spent
    fake.f.orderMode = 'reject';
    const rej = await order();
    assert.equal(rej.status, 400);
    assert.match(rej.json.error, /Nothing was spent/);
    assert.equal((await call('/api/live/status')).json.spentToday, 0);

    // IOC that fills nothing: nothing is spent
    fake.f.orderMode = 'nofill';
    assert.equal((await order()).json.status, 'unfilled');
    assert.equal((await call('/api/live/status')).json.spentToday, 0);

    // good order: exact body, signed, fresh ask, correct spend
    fake.f.orderMode = 'fill'; fake.f.orders.length = 0;
    const ok = await order();
    assert.equal(ok.status, 200);
    assert.equal(ok.json.status, 'filled');
    const sent = fake.f.orders[0];
    assert.equal(sent.ticker, st.json.pick.legs[0].ticker);
    assert.equal(sent.side, 'bid');
    assert.equal(sent.count, '10.00'); assert.equal(sent.price, '0.44');
    assert.equal(sent.time_in_force, 'immediate_or_cancel');
    assert.match(sent.client_order_id, /^[0-9a-f-]{36}$/);
    const spent = (await call('/api/live/status')).json.spentToday;
    assert.ok(spent > 4.4 && spent < 4.7, 'spent ' + spent);

    const clearOpen = () => {
      const f = path.join(dir, 'live.json'); const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      for (const o of j.orders) if (live.isOpen(o)) { o.settled = true; o.settledAt = Date.now(); o.pnl = 0; }
      fs.writeFileSync(f, JSON.stringify(j));
    };
    // daily cap: second $5 order would pass $8
    const second = await order();
    assert.equal(second.status, 400);
    assert.match(second.json.error, /Daily limit/);

    clearOpen();
    // an ambiguous failure (500) stays counted against the day
    await call('/api/live/settings', { method: 'POST', body: { perTrade: 3, daily: 100 } });
    fake.f.orderMode = 'crash';
    const before = (await call('/api/live/status')).json.spentToday;
    const unk = await order({ amount: 3 });
    assert.equal(unk.status, 502);
    assert.match(unk.json.error, /Check Kalshi before trying again/);
    assert.ok((await call('/api/live/status')).json.spentToday > before + 2.5);

    clearOpen();
    // two simultaneous taps place at most one order
    fake.f.orderMode = 'fill'; fake.f.delayMs = 400; fake.f.orders.length = 0;
    const [a, b] = await Promise.all([order({ amount: 3 }), order({ amount: 3 })]);
    assert.deepEqual([a.status, b.status].sort(), [200, 429]);
    assert.equal(fake.f.orders.length, 1);

    // the log is on disk, records every attempt, and contains no secrets
    const log = JSON.parse(fs.readFileSync(path.join(dir, 'live.json'), 'utf8'));
    assert.deepEqual(log.orders.map(o => o.status), ['rejected', 'unfilled', 'filled', 'unknown', 'filled']);
    assert.ok(!JSON.stringify(log).includes('PRIVATE KEY'));

    // switch off = immediately refused
    await call('/api/live/settings', { method: 'POST', body: { enabled: false } });
    const posts = fake.f.posts;
    assert.equal((await order({ amount: 3 })).status, 400);
    assert.equal(fake.f.posts, posts);
  } finally { app.kill(); fake.srv.close(); }
});

// ---------- risk management ----------
const L = (o = {}) => ({ settings: { ...live.DEFAULTS, enabled: true }, orders: [], notified: {}, pausedReason: null, streakResetAt: 0, ...o });
const settledOrder = (pnl, at, extra = {}) => ({ ticker: 'X' + at, side: 'yes', status: 'filled', fills: 10, spend: 4.5, settled: true, settledAt: at, pnl, ts: at, ...extra });
const openOrder = (ticker, spend = 4.5) => ({ ticker, side: 'yes', status: 'filled', fills: 10, spend, ts: NOW });

test('riskStatus: today P/L, open exposure, streak, and block reasons', () => {
  const l = L({ orders: [
    settledOrder(5, NOW - 5 * 3600e3), settledOrder(-4, NOW - 3 * 3600e3), settledOrder(-4, NOW - 2 * 3600e3),
    settledOrder(-9, Date.UTC(2026, 11, 7, 12)),          // yesterday: not today's P/L, still part of the streak
    openOrder('OPEN-1', 3), openOrder('OPEN-2', 2.5), { ...openOrder('UNFILLED'), status: 'unfilled', spend: 0 },
    { ...openOrder('REJ'), status: 'rejected', spend: 0 },
  ] });
  const r = live.riskStatus(l, NOW);
  assert.equal(r.realizedToday, -3);
  assert.equal(r.dailyLoss, 3);
  assert.equal(r.openExposure, 5.5);
  assert.equal(r.openCount, 2);
  assert.deepEqual([...r.openTickers].sort(), ['OPEN-1', 'OPEN-2']);
  assert.equal(r.streak, 2, 'two newest losses, stopped by the win');
  assert.equal(r.blocked, null);
  assert.match(live.riskStatus(L({ settings: { ...live.DEFAULTS, maxDailyLoss: 3 }, orders: l.orders }), NOW).blocked, /Daily loss limit/);
  assert.match(live.riskStatus(L({ settings: { ...live.DEFAULTS, streakLimit: 2 }, orders: l.orders }), NOW).blocked, /2 losses in a row/);
  assert.equal(live.riskStatus(L({ orders: l.orders, streakResetAt: NOW - 150 * 60e3 }), NOW).streak, 1, 're-arming resets the streak');
});

test('planOrder: risk refusals', () => {
  const risk = (o = {}) => ({ dailyLoss: 0, streak: 0, openExposure: 0, openTickers: new Set(), ...o });
  const plan = (o = {}) => live.planOrder({ pick: pick(), amount: 5, quote: quote(), settings: { ...live.DEFAULTS, enabled: true, perTrade: 5, daily: 20 }, spent: 0, balance: 100, now: NOW, ...o });
  assert.match(err(plan({ risk: risk({ dailyLoss: 10 }) })), /Daily loss limit reached/);
  assert.match(err(plan({ risk: risk({ streak: 3 }) })), /3 losses in a row/);
  assert.match(err(plan({ risk: risk({ openTickers: new Set(['T1']) }) })), /already have an open real order on this market/);
  assert.match(err(plan({ risk: risk({ openExposure: 12 }) })), /Open exposure limit/);
  assert.ok(plan({ risk: risk({ openExposure: 10 }) }).ok, 'exactly at the open limit is allowed');
  assert.match(err(plan({ balance: 30 })), /Over your 10% of balance limit \(\$3\.00 on a \$30\.00 balance\)/);
  assert.ok(plan({ balance: 50 }).ok);
  assert.match(err(plan({ risk: risk({ openCount: 10 }) })), /Open bets limit: you already have 10 of 10/);
  assert.ok(plan({ risk: risk({ openCount: 9 }) }).ok, 'the tenth bet is allowed');
  assert.match(err(plan({ risk: risk({ openCount: 3 }), settings: { ...live.DEFAULTS, enabled: true, perTrade: 5, daily: 20, maxOpenBets: 3 } })), /3 of 3/);
});

test('settleLive: books wins and losses, ignores unresolved markets, never touches unfilled orders', async () => {
  const l = L({ orders: [
    { ...openOrder('WIN'), closeTs: NOW - 60e3, spend: 4.58 },
    { ...openOrder('LOSE'), closeTs: NOW - 60e3, spend: 4.58 },
    { ...openOrder('PENDING'), closeTs: NOW - 60e3 },
    { ...openOrder('FUTURE'), closeTs: NOW + 3600e3 },
    { ticker: 'UNKNOWN', side: 'yes', status: 'unknown', spend: 3, closeTs: NOW - 60e3, ts: NOW },
    { ticker: 'NOFILL', side: 'yes', status: 'unfilled', spend: 0, closeTs: NOW - 60e3, ts: NOW },
  ] });
  const results = { WIN: 'yes', LOSE: 'no', UNKNOWN: 'no', NOFILL: 'no' };
  const asked = [];
  const events = await live.settleLive(l, async t => { asked.push(t); return results[t] ? { status: 'settled', result: results[t] } : { status: 'active', result: '' }; }, NOW);
  const by = t => l.orders.find(o => o.ticker === t);
  assert.equal(by('WIN').pnl, 5.42);            // 10 contracts pay $10 for $4.58
  assert.equal(by('LOSE').pnl, -4.58);
  assert.equal(by('UNKNOWN').settled, true);
  assert.equal(by('UNKNOWN').pnl, null, 'unknown fills: no P/L booked');
  assert.ok(!by('PENDING').settled && !by('FUTURE').settled);
  assert.ok(!asked.includes('FUTURE') && !asked.includes('NOFILL'));
  assert.deepEqual(events, []);
});

test('settleLive: losing streak switches real orders off once, daily loss notifies once per day', async () => {
  const mk = () => L({ settings: { ...live.DEFAULTS, enabled: true, streakLimit: 2, maxDailyLoss: 6 },
    orders: ['A', 'B'].map(t => ({ ...openOrder(t, 4.58), closeTs: NOW - 60e3 })) });
  const l = mk();
  const lose = async () => ({ status: 'settled', result: 'no' });
  const ev = await live.settleLive(l, lose, NOW);
  assert.deepEqual(ev.map(e => e.kind).sort(), ['dailyLoss', 'streak']);
  assert.equal(l.settings.enabled, false);
  assert.equal(l.pausedReason, 'streak');
  assert.match(ev.find(e => e.kind === 'streak').text, /after 2 losses in a row/);
  assert.match(ev.find(e => e.kind === 'dailyLoss').text, /−\$9\.16/);
  assert.deepEqual(await live.settleLive(l, lose, NOW + 60e3), [], 'no repeat notifications');
  assert.equal((await live.settleLive(l, lose, NOW + 25 * 3600e3)).length, 0, 'streak already paused; next-day loss total is zero');
});

test('validateSettings: risk fields are bounded', () => {
  const cur = { ...live.DEFAULTS };
  assert.match(live.validateSettings({ maxDailyLoss: 0 }, cur).error, /Daily loss limit must be between \$1 and \$500/);
  assert.match(live.validateSettings({ maxPctBalance: 30 }, cur).error, /between 1% and 25%/);
  assert.match(live.validateSettings({ streakLimit: 2.5 }, cur).error, /whole number/);
  assert.match(live.validateSettings({ streakLimit: 11 }, cur).error, /whole number from 1 to 10/);
  assert.match(live.validateSettings({ maxOpen: 3 }, cur).error, /cannot be lower than the per-order limit/);
  assert.match(live.validateSettings({ maxOpenBets: 11 }, cur).error, /Open bets limit must be a whole number from 1 to 10/);
  assert.equal(live.validateSettings({ maxOpenBets: 10 }, cur).settings.maxOpenBets, 10);
  const ok = live.validateSettings({ maxDailyLoss: 7.5, maxOpen: 40, maxPctBalance: 5, streakLimit: 4 }, cur);
  assert.deepEqual([ok.settings.maxDailyLoss, ok.settings.maxOpen, ok.settings.maxPctBalance, ok.settings.streakLimit], [7.5, 40, 5, 4]);
});

test('a runner-up can be taken as a paper trade by its key', async () => {
  const PORT = 4950 + Math.floor(Math.random() * 40), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ru-'));
  const app = await startApp({ PORT: String(PORT), DATA_DIR: dir, MOCK_FIXTURE: path.resolve('test/fixtures_multi.json') });
  try {
    const st = await (await fetch(`http://localhost:${PORT}/api/state`)).json();
    assert.ok(st.top.length >= 3, 'fixture yields runners-up');
    const ru = st.top[1], key = ru.legs.map(l => `${l.ticker}:${l.side}`).join('|');
    const r = await fetch(`http://localhost:${PORT}/api/take`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key, amount: 5 }) });
    const j = await r.json();
    assert.equal(r.status, 200); assert.equal(j.ok, true);
    const after = await (await fetch(`http://localhost:${PORT}/api/state`)).json();
    assert.ok(after.positions.some(p => p.label.includes(ru.legs[0].subtitle)), 'the runner-up is in the paper ledger');
    const bad = await fetch(`http://localhost:${PORT}/api/take`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: 'NOPE:yes', amount: 5 }) });
    assert.equal(bad.status, 409);
  } finally { app.kill(); }
});

test('realStats: entered and completed real trades roll into running totals', () => {
  const l = L({ orders: [
    settledOrder(5.4, NOW - 3 * 3600e3, { fills: 10, spend: 4.6 }),
    settledOrder(-4.5, NOW - 2 * 3600e3, { fills: 10, spend: 4.5 }),
    settledOrder(7, Date.UTC(2026, 11, 7, 15), { fills: 12, spend: 5 }),
    { ...openOrder('OPEN-1', 3), fills: 8, estProb: 0.5 },
    { ...openOrder('OPEN-2', 2), fills: 5, estProb: 0.6 },
    { ...openOrder('NOFILL'), status: 'unfilled', spend: 0 },
  ] });
  const s = live.realStats(l, NOW);
  assert.equal(s.entered, 5);
  assert.deepEqual([s.completed.n, s.completed.wins, s.completed.losses, s.completed.pnl, s.completed.staked], [3, 2, 1, 7.9, 14.1]);
  assert.equal(s.today.pnl, 0.9);
  assert.deepEqual([s.open.n, s.open.atRisk, s.open.ifAllWin, s.open.ifAllLose], [2, 5, 8, -5]);
  assert.equal(s.open.expected, 2, '0.5*8-3 + 0.6*5-2 = 1 + 1');
  const o1 = s.trades.find(t => t.ticker === 'OPEN-1');
  assert.deepEqual([o1.contracts, o1.ifWin, o1.ifLose, o1.settled], [8, 5, -3, false]);
  const noEst = live.realStats(L({ orders: [{ ...openOrder('X', 3), fills: 8 }] }), NOW);
  assert.equal(noEst.open.expected, null, 'no win-chance on file, no expected value');
});
