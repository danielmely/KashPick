import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import * as tg from '../src/telegram.js';

const TOKEN = '123456789:AAEhBOweik6ad9r_QXaTesttoken_abcdefghijk';
const pick = (o = {}) => ({ type: 'single', ev: 0.05, legs: [{ ticker: 'T1', side: 'yes', price: 0.44, fee: 0.017, title: 'ETH price today?', subtitle: '$1,420 or above' }], reason: 'Buy YES @ 44c.', ...o });

test('token and chat id validation', () => {
  assert.ok(tg.validToken(TOKEN));
  for (const bad of ['', 'abc', '123:short', 'nocolon' + 'x'.repeat(40)]) assert.ok(!tg.validToken(bad));
  assert.ok(tg.validChat('123456789') && tg.validChat('-1001234567890') && tg.validChat('@mychannel'));
  for (const bad of ['', 'abc', '12', '1 2 3 4 5 6']) assert.ok(!tg.validChat(bad));
});

test('shouldAlert: threshold, pair override, disabled, dedupe, cooldown, daily cap', () => {
  const now = Date.UTC(2026, 11, 8, 15, 0, 0);
  const cfg = { enabled: true, minEv: 0.04 };
  assert.ok(tg.shouldAlert(pick(), now, {}, cfg));
  assert.ok(!tg.shouldAlert(pick({ ev: 0.03 }), now, {}, cfg), 'below threshold');
  assert.ok(tg.shouldAlert(pick({ ev: 0.025, type: 'pair' }), now, {}, cfg), 'locks always alert');
  assert.ok(!tg.shouldAlert(pick(), now, {}, { ...cfg, enabled: false }));
  assert.ok(!tg.shouldAlert(null, now, {}, cfg));

  const st = {};
  tg.markSent(st, tg.keyOf(pick()), now);
  assert.ok(!tg.shouldAlert(pick(), now + 3600e3, st, cfg), 'same pick within 6h');
  const other = pick({ legs: [{ ...pick().legs[0], ticker: 'T2' }] });
  assert.ok(!tg.shouldAlert(other, now + 2 * 60e3, st, cfg), 'global cooldown');
  assert.ok(tg.shouldAlert(other, now + 4 * 60e3, st, cfg), 'new pick after cooldown');
  assert.ok(tg.shouldAlert(pick(), now + 7 * 3600e3, st, cfg), 'same pick again after 6h');

  const busy = { day: '2026-12-08', n: 30, lastAt: 0, sent: {} };
  assert.ok(!tg.shouldAlert(pick(), now, busy, cfg), 'daily cap');
  assert.ok(tg.shouldAlert(pick(), now + 24 * 3600e3, busy, cfg), 'cap resets next day');
});

test('formatAlert is short, readable, and has no secrets', () => {
  const m = tg.formatAlert(pick(), { appUrl: 'https://x.example' });
  assert.match(m, /good bet \(\+5\.0% net/);
  assert.match(m, /YES @ 44c — ETH price today\? — \$1,420 or above/);
  assert.match(m, /Open: https:\/\/x\.example/);
  assert.ok(m.length < 1000);
  assert.match(tg.formatAlert(pick({ type: 'pair' })), /two-leg lock/);
});

function startFakeTelegram() {
  const msgs = [];
  const fake = { updates: [] };
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      if (req.url.startsWith(`/bot${TOKEN}/getUpdates`)) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, result: fake.updates }));
      }
      const ok = req.url === `/bot${TOKEN}/sendMessage`;
      const j = body ? JSON.parse(body) : {};
      if (ok) msgs.push(j);
      res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
      res.end(JSON.stringify(ok ? { ok: true, result: {} } : { ok: false, error_code: 401, description: 'Unauthorized' }));
    });
  });
  return new Promise(r => srv.listen(0, () => { fake.srv = srv; fake.msgs = msgs; fake.port = srv.address().port; r(fake); }));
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
const wait = ms => new Promise(r => setTimeout(r, ms));

test('telegram end to end: connect, alert once, settings, test, disconnect', async () => {
  const fake = await startFakeTelegram();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-'));
  const PORT = 4200 + Math.floor(Math.random() * 200);
  const app = await startApp({ PORT: String(PORT), DATA_DIR: dir, APP_PASSCODE: 'letmein', SCAN_SECONDS: '1',
    TELEGRAM_API_BASE: `http://localhost:${fake.port}`, APP_URL: 'https://kp.example' });
  const call = async (p, { method = 'GET', pass = 'letmein', body } = {}) => {
    const r = await fetch(`http://localhost:${PORT}${p}`, { method, headers: { 'x-passcode': pass, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, text, json: JSON.parse(text) };
  };
  try {
    assert.equal((await call('/api/telegram/status', { pass: 'bad' })).status, 401);
    assert.equal((await call('/api/state', { pass: '' })).json.telegram.configured, false);

    // nothing is sent before it is connected, even though the mock pick qualifies
    await wait(2500);
    assert.equal(fake.msgs.length, 0);

    // validation and Telegram rejection
    assert.equal((await call('/api/telegram/connect', { method: 'POST', body: { token: 'nope', chatId: '123456789' } })).status, 400);
    assert.equal((await call('/api/telegram/connect', { method: 'POST', body: { token: TOKEN, chatId: 'abc' } })).status, 400);
    const wrong = TOKEN.replace('AAEh', 'ZZZZ');
    assert.equal((await call('/api/telegram/connect', { method: 'POST', body: { token: wrong, chatId: '123456789' } })).status, 400);
    assert.ok(!fs.existsSync(path.join(dir, 'telegram.enc')), 'nothing saved when Telegram rejects the token');

    // connect: sends a confirmation, stores encrypted
    const ok = await call('/api/telegram/connect', { method: 'POST', body: { token: TOKEN, chatId: '123456789' } });
    assert.equal(ok.status, 200);
    assert.equal(fake.msgs[0].chat_id, '123456789');
    assert.match(fake.msgs[0].text, /connected/);
    assert.ok(!fs.readFileSync(path.join(dir, 'telegram.enc'), 'utf8').includes('AAEhBOweik6'));
    for (const r of [ok, await call('/api/telegram/status'), await call('/api/state', { pass: '' })]) assert.ok(!r.text.includes('AAEhBOweik6'));

    // the next scan sends exactly one alert, then dedupes
    await wait(3500);
    const alerts = fake.msgs.filter(m => /net after fees/.test(m.text));
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].text, /ETH price today\?/);
    assert.match(alerts[0].text, /Open: https:\/\/kp\.example/);
    await wait(3000);
    assert.equal(fake.msgs.filter(m => /net after fees/.test(m.text)).length, 1, 'no repeat for the same pick');

    // status, settings validation, test message
    let st = await call('/api/telegram/status');
    assert.equal(st.json.configured, true);
    assert.equal(st.json.chatHint, '6789');
    assert.equal(st.json.minEvPct, 4);
    assert.equal((await call('/api/telegram/settings', { method: 'POST', body: { minEvPct: 0 } })).status, 400);
    assert.equal((await call('/api/telegram/settings', { method: 'POST', body: { minEvPct: 7.5, enabled: false } })).json.minEvPct, 7.5);
    const before = fake.msgs.length;
    assert.equal((await call('/api/telegram/test', { method: 'POST' })).status, 200);
    assert.equal(fake.msgs.length, before + 1);

    // survives a restart (credentials and de-dupe state are on disk)
    app.kill(); await wait(300);
    const app2 = await startApp({ PORT: String(PORT + 1), DATA_DIR: dir, APP_PASSCODE: 'letmein', SCAN_SECONDS: '1', TELEGRAM_API_BASE: `http://localhost:${fake.port}` });
    try {
      const r2 = await fetch(`http://localhost:${PORT + 1}/api/telegram/status`, { headers: { 'x-passcode': 'letmein' } });
      assert.equal((await r2.json()).configured, true);
    } finally { app2.kill(); }

    // disconnect
    const app3 = await startApp({ PORT: String(PORT + 2), DATA_DIR: dir, APP_PASSCODE: 'letmein', SCAN_SECONDS: '1', TELEGRAM_API_BASE: `http://localhost:${fake.port}` });
    try {
      const d = await (await fetch(`http://localhost:${PORT + 2}/api/telegram/disconnect`, { method: 'POST', headers: { 'x-passcode': 'letmein' } })).json();
      assert.equal(d.configured, false);
      assert.ok(!fs.existsSync(path.join(dir, 'telegram.enc')));
    } finally { app3.kill(); }
  } finally { app.kill(); fake.srv.close(); }
});

test('env-configured Telegram works with no passcode and no saved file', async () => {
  const fake = await startFakeTelegram();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-'));
  const PORT = 4500 + Math.floor(Math.random() * 100);
  const app = await startApp({ PORT: String(PORT), DATA_DIR: dir, APP_PASSCODE: '', SCAN_SECONDS: '1',
    TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: '555000111', TELEGRAM_API_BASE: `http://localhost:${fake.port}` });
  try {
    await wait(3500);
    assert.equal(fake.msgs.filter(m => /net after fees/.test(m.text)).length, 1);
    assert.equal(fake.msgs[0].chat_id, '555000111');
  } finally { app.kill(); fake.srv.close(); }
});

test('connect without a chat ID finds it from the bot, and explains when nobody has pressed Start', async () => {
  const fake = await startFakeTelegram();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-'));
  const PORT = 4800 + Math.floor(Math.random() * 100);
  const app = await startApp({ PORT: String(PORT), DATA_DIR: dir, APP_PASSCODE: 'letmein', TELEGRAM_API_BASE: `http://localhost:${fake.port}` });
  const connect = async body => {
    const r = await fetch(`http://localhost:${PORT}/api/telegram/connect`, { method: 'POST', headers: { 'x-passcode': 'letmein', 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  };
  try {
    // nobody has messaged the bot yet
    const none = await connect({ token: TOKEN });
    assert.equal(none.status, 400);
    assert.match(none.json.error, /press Start/);
    assert.ok(!fs.existsSync(path.join(dir, 'telegram.enc')));

    // group chats are ignored; the latest private chat wins
    fake.updates = [
      { message: { chat: { id: 111111111, type: 'private', first_name: 'Old' } } },
      { message: { chat: { id: -100999999999, type: 'group' } } },
      { message: { chat: { id: 777000111, type: 'private', first_name: 'Danny' } } },
    ];
    const ok = await connect({ token: TOKEN });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.discovered, true);
    assert.equal(ok.json.chatHint, '0111');
    assert.equal(fake.msgs.at(-1).chat_id, '777000111');
    assert.ok(!JSON.stringify(ok.json).includes('AAEhBOweik6'));
  } finally { app.kill(); fake.srv.close(); }
});

test('alertDecision explains why nothing was sent', () => {
  const now = Date.UTC(2026, 11, 8, 15, 0, 0), cfg = { enabled: true, minEv: 0.04 };
  const pick = { type: 'single', ev: 0.03, legs: [{ ticker: 'A', side: 'yes' }] };
  assert.match(tg.alertDecision(pick, now, {}, cfg).reason, /under your alert minimum of 4\.0%/);
  assert.match(tg.alertDecision(null, now, {}, cfg).reason, /No best bet/);
  assert.match(tg.alertDecision(pick, now, {}, { ...cfg, enabled: false }).reason, /switched off/);
  assert.equal(tg.alertDecision({ ...pick, ev: 0.06 }, now, {}, cfg).send, true);
});
