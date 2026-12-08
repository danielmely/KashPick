import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchOpenMarkets, fetchMarket, debugSamples, scanInfo } from './kalshi.js';
import { scoreMarkets } from './scoring.js';
import * as paper from './paper.js';
import crypto from 'node:crypto';
import * as vault from './vault.js';
import * as tg from './telegram.js';
import { parsePrivateKey, getBalance } from './kalshiAuth.js';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const SCAN_MS = Number(process.env.SCAN_SECONDS || 120) * 1000;
const MOCK = process.env.MOCK === '1';
const PASSCODE = process.env.APP_PASSCODE || '';

const state = { lastScanAt: null, scanned: 0, eligible: 0, rejected: {}, pick: null, top: [], error: null };

async function loadMarkets() {
  if (!MOCK) return fetchOpenMarkets();
  const fx = JSON.parse(fs.readFileSync(path.join(__dir, '..', 'test', 'fixtures.json'), 'utf8'));
  const base = Date.now();
  return fx.markets.map(m => ({ ...m, closeTs: base + m.closeInMin * 60000 }));
}


// ---- Telegram alerts ----
let tgCache = null;
function tgCreds() {
  const t = process.env.TELEGRAM_BOT_TOKEN, c = process.env.TELEGRAM_CHAT_ID;
  if (t && c) return { token: t, chatId: c, source: 'env' };
  if (tgCache) return tgCache;
  if (!PASSCODE) return null;
  const saved = vault.load(PASSCODE, 'telegram');
  if (saved) tgCache = { token: saved.token, chatId: saved.chatId, source: 'saved' };
  return tgCache;
}
const appUrl = () => process.env.APP_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '');

async function maybeAlert(pick) {
  const creds = tgCreds();
  if (!creds || !pick) return;
  const a = tg.loadAlerts(), now = Date.now();
  if (!tg.shouldAlert(pick, now, a.state, a.settings)) return;
  const r = await tg.sendMessage(creds.token, creds.chatId, tg.formatAlert(pick, { appUrl: appUrl() }));
  if (r.ok) { tg.markSent(a.state, tg.keyOf(pick), now); tg.saveAlerts(a); }
  else console.error('telegram alert failed:', r.error);
}

async function scan() {
  try {
    const markets = await loadMarkets();
    const res = scoreMarkets(markets, Date.now());
    Object.assign(state, { lastScanAt: Date.now(), scanned: res.scanned, eligible: res.eligible, rejected: res.rejected, pick: res.pick, top: res.top, error: null });
    let ledger = paper.autoLog(res.pick);
    await maybeAlert(res.pick);
    if (!MOCK) await paper.settleOpen(fetchMarket, ledger);
  } catch (e) {
    state.error = e.message;
    console.error('scan failed:', e.message);
  }
}

const json = (res, obj) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
const sha = x => crypto.createHash('sha256').update(String(x)).digest();
const passOk = given => PASSCODE && crypto.timingSafeEqual(sha(given || ''), sha(PASSCODE));
const clientIp = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',').pop().trim();
const fails = new Map();
const WINDOW = 15 * 60 * 1000;
const limited = ip => { const e = fails.get(ip); return Boolean(e && e.n >= 10 && Date.now() - e.t < WINDOW); };
const noteFail = ip => { const e = fails.get(ip); if (!e || Date.now() - e.t >= WINDOW) fails.set(ip, { n: 1, t: Date.now() }); else e.n++; };

// Gate for anything that touches money-adjacent state. Returns true when the request may proceed.
function authCheck(req, res, { required }) {
  if (!PASSCODE) {
    if (!required) return true;
    send(res, 503, { ok: false, error: 'Set an APP_PASSCODE on the server first' });
    return false;
  }
  const ip = clientIp(req);
  if (limited(ip)) { send(res, 429, { ok: false, error: 'Too many wrong passcodes. Try again in 15 minutes.' }); return false; }
  if (!passOk(req.headers['x-passcode'])) { noteFail(ip); send(res, 401, { ok: false, error: 'Wrong passcode' }); return false; }
  return true;
}

const keyOf = c => c.legs.map(l => `${l.ticker}:${l.side}`).join('|');

function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > limit) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/kalshi/status' && req.method === 'GET') {
    if (!authCheck(req, res, { required: true })) return;
    const m = vault.meta();
    if (!m.connected) return send(res, 200, { ok: true, connected: false });
    const creds = vault.load(PASSCODE);
    if (!creds) return send(res, 200, { ok: true, connected: true, keyHint: m.keyHint, error: 'Saved key cannot be read. Reconnect it.' });
    try {
      const b = await getBalance(creds.keyId, crypto.createPrivateKey(creds.pem));
      return send(res, 200, { ok: true, connected: true, keyHint: m.keyHint, ...b });
    } catch (e) {
      return send(res, 200, { ok: true, connected: true, keyHint: m.keyHint, error: `Kalshi did not accept the key (${e.message})` });
    }
  }
  if (url.pathname === '/api/kalshi/connect' && req.method === 'POST') {
    if (!authCheck(req, res, { required: true })) return;
    try {
      const { keyId, privateKey } = JSON.parse(await readBody(req, 16384));
      const id = String(keyId || '').trim();
      if (id.length < 8 || id.length > 100) return send(res, 400, { ok: false, error: 'Enter your Kalshi API key ID' });
      let key;
      try { key = parsePrivateKey(privateKey); } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      let bal;
      try { bal = await getBalance(id, key); }
      catch (e) { return send(res, 400, { ok: false, error: `Kalshi did not accept this key (${e.message}). Check the key ID and that the private key matches it.` }); }
      vault.save(PASSCODE, { keyId: id, pem: key.export({ type: 'pkcs8', format: 'pem' }) });
      return send(res, 200, { ok: true, connected: true, keyHint: id.slice(-4), ...bal });
    } catch { return send(res, 400, { ok: false, error: 'Bad request' }); }
  }
  if (url.pathname === '/api/kalshi/disconnect' && req.method === 'POST') {
    if (!authCheck(req, res, { required: true })) return;
    vault.remove();
    return send(res, 200, { ok: true, connected: false });
  }
  if (url.pathname === '/api/telegram/status' && req.method === 'GET') {
    if (!authCheck(req, res, { required: true })) return;
    const c = tgCreds(), a = tg.loadAlerts(), m = vault.meta('telegram');
    return send(res, 200, { ok: true, configured: Boolean(c), source: c?.source || null, chatHint: c ? String(c.chatId).slice(-4) : null,
      savedButUnreadable: !c && m.connected, enabled: a.settings.enabled, minEvPct: Math.round(a.settings.minEv * 1000) / 10 });
  }
  if (url.pathname === '/api/telegram/connect' && req.method === 'POST') {
    if (!authCheck(req, res, { required: true })) return;
    try {
      const b = JSON.parse(await readBody(req, 4096));
      const token = String(b.token || '').trim(), chatId = String(b.chatId || '').trim();
      if (!tg.validToken(token)) return send(res, 400, { ok: false, error: 'That does not look like a bot token (it looks like 123456789:ABC...)' });
      if (!tg.validChat(chatId)) return send(res, 400, { ok: false, error: 'Chat ID should be a number like 123456789' });
      const t = await tg.sendMessage(token, chatId, '✅ KashPick is connected. You will get a message here when a good bet comes up.');
      if (!t.ok) return send(res, 400, { ok: false, error: `Telegram said: ${t.error}. Make sure you pressed Start on the bot first.` });
      vault.save(PASSCODE, { token, chatId }, 'telegram', chatId.slice(-4));
      tgCache = { token, chatId, source: 'saved' };
      return send(res, 200, { ok: true, configured: true, chatHint: chatId.slice(-4) });
    } catch { return send(res, 400, { ok: false, error: 'Bad request' }); }
  }
  if (url.pathname === '/api/telegram/settings' && req.method === 'POST') {
    if (!authCheck(req, res, { required: true })) return;
    try {
      const b = JSON.parse(await readBody(req, 1024));
      const a = tg.loadAlerts();
      if (typeof b.enabled === 'boolean') a.settings.enabled = b.enabled;
      if (b.minEvPct !== undefined) {
        const v = Number(b.minEvPct);
        if (!Number.isFinite(v) || v < 1 || v > 50) return send(res, 400, { ok: false, error: 'Minimum return must be between 1% and 50%' });
        a.settings.minEv = v / 100;
      }
      tg.saveAlerts(a);
      return send(res, 200, { ok: true, enabled: a.settings.enabled, minEvPct: Math.round(a.settings.minEv * 1000) / 10 });
    } catch { return send(res, 400, { ok: false, error: 'Bad request' }); }
  }
  if (url.pathname === '/api/telegram/test' && req.method === 'POST') {
    if (!authCheck(req, res, { required: true })) return;
    const c = tgCreds();
    if (!c) return send(res, 400, { ok: false, error: 'Connect Telegram first' });
    const r = await tg.sendMessage(c.token, c.chatId, '🔔 KashPick test message');
    return send(res, r.ok ? 200 : 400, r.ok ? { ok: true } : { ok: false, error: `Telegram said: ${r.error}` });
  }
  if (url.pathname === '/api/telegram/disconnect' && req.method === 'POST') {
    if (!authCheck(req, res, { required: true })) return;
    vault.remove('telegram'); tgCache = null;
    return send(res, 200, { ok: true, configured: Boolean(tgCreds()) });
  }
  if (url.pathname === '/api/take' && req.method === 'POST') {
    if (!authCheck(req, res, { required: false })) return;
    try {
      const { key, amount } = JSON.parse(await readBody(req));
      const cand = state.top.find(c => keyOf(c) === key);
      if (!cand) { res.writeHead(409, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'That pick just changed. Check the new one.' })); }
      const out = paper.takeTrade(cand, Number(amount));
      res.writeHead(out.ok ? 200 : 400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: 'Bad request' }));
    }
  }
  if (url.pathname === '/api/state') return json(res, { ...state, mock: MOCK, kalshi: { enabled: Boolean(PASSCODE), ...vault.meta() }, passcodeRequired: Boolean(PASSCODE), telegram: { configured: Boolean((process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) || vault.meta('telegram').connected) }, paper: paper.stats(), positions: paper.load().positions.slice(-25).reverse() });
  if (url.pathname === '/api/debug') return json(res, { ...debugSamples, scanInfo });
  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(fs.readFileSync(path.join(__dir, '..', 'public', 'index.html')));
  }
  res.writeHead(404); res.end('not found');
}).listen(PORT, () => console.log(`KashPick on :${PORT}${MOCK ? ' (mock data)' : ''}`));

scan();
setInterval(scan, SCAN_MS);
