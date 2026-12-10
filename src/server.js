import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchOpenMarkets, fetchExclusiveEvents, fetchMinuteCandles, fetchMarketsByTickers, fetchMarket, fetchQuote, debugSamples, scanInfo } from './kalshi.js';
import { scoreMarkets, CFG } from './scoring.js';
import * as paper from './paper.js';
import * as forward from './forward.js';
import * as screener from './screener.js';
import crypto from 'node:crypto';
import * as vault from './vault.js';
import * as tg from './telegram.js';
import { parsePrivateKey, getBalance, authedPost, authedGet, authedRequest } from './kalshiAuth.js';
import * as live from './live.js';
import * as filters from './filters.js';
import { loadSample, runBacktest, compareLearned } from './backtest.js';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const SCAN_MS = Number(process.env.SCAN_SECONDS || 60) * 1000;   // full sweep of every open market
const CHECK_MS = Number(process.env.CHECK_SECONDS || 5) * 1000;   // quick re-check of the markets that matter
const MOCK = process.env.MOCK === '1';
const PASSCODE = process.env.APP_PASSCODE || '';
const ORDER_PATH = process.env.KALSHI_ORDER_PATH || '/portfolio/events/orders';
let liveBusy = false;

filters.apply(filters.load());
const state = { lastCheckAt: null, lastScanAt: null, scanned: 0, eligible: 0, rejected: {}, pick: null, top: [], error: null };

async function loadMarkets() {
  if (!MOCK) {
    const [markets, excl] = await Promise.all([fetchOpenMarkets(), fetchExclusiveEvents().catch(() => new Set())]);
    for (const m of markets) if (excl.has(m.eventTicker)) m.mutuallyExclusive = true;
    return markets;
  }
  const fx = JSON.parse(fs.readFileSync(process.env.MOCK_FIXTURE || path.join(__dir, '..', 'test', 'fixtures.json'), 'utf8'));
  const base = Date.now();
  return fx.markets.map(m => ({ ...m, closeTs: base + m.closeInMin * 60000 }));
}


// ---- Telegram alerts ----
let balCache = null;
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
  const a = tg.loadAlerts(), now = Date.now();
  const note = (reason, force) => { // remember the latest decision so the Connections page can say why nothing was sent
    if (force || a.state.last?.reason !== reason) { a.state.last = { at: now, reason }; tg.saveAlerts(a); }
  };
  if (!creds) return note('Telegram is not connected');
  const d = tg.alertDecision(pick, now, a.state, a.settings);
  if (!d.send) return note(d.reason);
  const r = await tg.sendMessage(creds.token, creds.chatId, tg.formatAlert(pick, { appUrl: appUrl() }));
  if (r.ok) { tg.markSent(a.state, tg.keyOf(pick), now); a.state.last = { at: now, reason: 'Sent: ' + (pick.legs[0].subtitle || pick.legs[0].title) }; tg.saveAlerts(a); }
  else { console.error('telegram alert failed:', r.error); note('Telegram refused the message: ' + r.error); }
}

// How the current best bet fits the user's risk limits (shown on the Risk page).
function liveFit(l, r, key) {
  const p = (key && state.top.find(c => keyOf(c) === key)) || state.pick, s = l.settings;
  if (!p) return null;
  if (p.type !== 'single') return { single: false };
  const leg = p.legs[0], per = leg.price + leg.fee;
  const bal = balCache && Date.now() - balCache.at < 600000 ? balCache.b.balance : null;
  const { maxAmount, limitedBy } = live.capsFor(s, r, bal);
  const blockers = [];
  if (!s.enabled) blockers.push('Real orders are off');
  if (r.blocked) blockers.push(r.blocked);
  if (r.openCount >= (s.maxOpenBets ?? 10)) blockers.push('Open bets limit reached (' + r.openCount + ' of ' + (s.maxOpenBets ?? 10) + ')');
  if (r.openTickers.has(leg.ticker)) blockers.push('You already have an open real order on this market');
  if (maxAmount < 1) blockers.push('No room left under ' + limitedBy);
  return { single: true, ticker: leg.ticker, side: leg.side, priceCents: Math.round(leg.price * 100), perContract: per, maxAmount,
    maxContracts: Math.floor(maxAmount / per), limitedBy, balance: bal, blockers };
}


// Places one real order. Used by the Place real order button (after the confirmation) and by auto-trading.
async function placeRealOrder(cand, amount, { auto = false } = {}) {
  if (liveBusy) return { code: 429, body: { ok: false, error: 'Another order is being placed. Wait a moment.' } };
  liveBusy = true;
  try {
    const creds = vault.load(PASSCODE);
    if (!creds) return { code: 400, body: { ok: false, error: 'Connect your Kalshi key first' } };
    const key = crypto.createPrivateKey(creds.pem);
    let quote, bal;
    try { quote = await fetchQuote(cand.legs[0].ticker); } catch { return { code: 502, body: { ok: false, error: 'Could not get a fresh price. Nothing was ordered.' } }; }
    try { bal = await getBalance(creds.keyId, key); balCache = { at: Date.now(), b: bal }; } catch { return { code: 502, body: { ok: false, error: 'Could not read your Kalshi balance. Nothing was ordered.' } }; }

    const ledger = live.load();
    if (ledger.settings.entryMode === 'resting') { // fills of a resting order are read from positions, so note what is held now
      await syncAccount(true);
      if (!live.accountFresh()) return { code: 502, body: { ok: false, error: 'Could not read your Kalshi positions. Nothing was ordered.' } };
    }
    const plan = live.planOrder({ pick: cand, amount, quote, settings: ledger.settings, spent: live.spentToday(ledger), balance: bal.balance, risk: live.riskStatus(ledger) });
    if (!plan.ok) return { code: 400, body: { ok: false, error: plan.error } };

    // Write the intent to disk BEFORE calling Kalshi, so a crash can never lose track of an order. Spend is the full amount until we know better.
    const clientOrderId = crypto.randomUUID();
    const rec = { id: clientOrderId, ts: Date.now(), ...plan.order, auto, closeTs: quote.closeTs, label: `${cand.legs[0].title} — ${cand.legs[0].subtitle}`.slice(0, 160), status: 'pending', spend: plan.order.notional };
    if (plan.order.resting) { const h = live.heldOf(live.accountPositions(), plan.order.ticker, plan.order.side); rec.baseHeld = h.contracts; rec.baseExposure = h.exposure; }
    ledger.orders.push(rec); live.save(ledger);
    try {
      Object.assign(rec, live.summarizeResponse(await authedPost(creds.keyId, key, ORDER_PATH, live.orderBody(plan.order, clientOrderId)), plan.order));
    } catch (e) {
      if (e.status >= 400 && e.status < 500) { rec.status = 'rejected'; rec.spend = 0; rec.error = e.message; }
      else { rec.status = 'unknown'; rec.error = e.message || 'no response'; } // may have gone through: keep it counted
    }
    live.save(ledger);
    const summary = { count: rec.count, limitCents: rec.limitCents, fills: rec.fills ?? null, spend: rec.spend, label: rec.label, side: rec.side, resting: rec.status === 'resting', expiresAt: rec.expiresAt || null };
    if (rec.status === 'rejected') return { code: 400, body: { ok: false, error: `Kalshi rejected the order (${rec.error}). Nothing was spent.` } };
    if (rec.status === 'unknown') return { code: 502, body: { ok: false, unknown: true, error: `Could not confirm the order (${rec.error}). Check Kalshi before trying again; it is counted against today's limit.` } };
    return { code: 200, body: { ok: true, status: rec.status, ...summary } };
  } catch (e) { return { code: 500, body: { ok: false, error: 'Order failed before it was sent. Nothing was spent.' } }; }
  finally { liveBusy = false; }
}

// ---- Auto-trading: enter the best bet on its own, within every limit. Off unless you turn it on. ----
let autoBusy = false, autoLastAt = 0;
const autoSkip = new Map(); // pick key -> retry-after time, after a refusal
async function autoEnter() {
  if (autoBusy || liveBusy || !PASSCODE) return;
  const l = live.load();
  if (!l.settings.enabled || !l.settings.autoTrade) return;
  if (Date.now() - autoLastAt < 60000) return;
  const cand = live.autoCandidate(state.top.filter(c => !(autoSkip.get(keyOf(c)) > Date.now())), l, live.riskStatus(l));
  if (!cand) return;
  autoBusy = true;
  try {
    const bal = balCache && Date.now() - balCache.at < 120000 ? balCache.b.balance : undefined;
    const { maxAmount } = live.capsFor(l.settings, live.riskStatus(l), bal);
    const amount = Math.min(l.settings.autoAmount, maxAmount);
    if (amount < 1) return;
    autoLastAt = Date.now();
    const r = await placeRealOrder(cand, amount, { auto: true });
    const c = tgCreds(), leg = cand.legs[0];
    if (r.body.ok) {
      if (c) tg.sendMessage(c.token, c.chatId, r.body.resting ? `🤖 Auto-trade: resting order placed @ ${Math.round(r.body.limitCents)}c: ${r.body.label}` : r.body.fills === 0 ? `🤖 Auto-trade: order not filled (price moved): ${r.body.label}` : `🤖 Auto-bought ${leg.side.toUpperCase()} @ ${Math.round(leg.price * 100)}c: ${r.body.label}\n${r.body.fills ?? r.body.count} contracts for $${Number(r.body.spend).toFixed(2)}. Est. ${(cand.ev * 100).toFixed(1)}% net return.`).catch(() => {});
    } else {
      autoSkip.set(keyOf(cand), Date.now() + 5 * 60000);
      if (r.body.unknown) { // we cannot tell whether it went through: stop trading on its own until you look
        const l2 = live.load(); l2.settings.autoTrade = false; l2.pausedReason = 'unknown'; live.save(l2);
        if (c) tg.sendMessage(c.token, c.chatId, `🛑 Auto-trading switched off: an order could not be confirmed. Check Kalshi, then turn it back on.\n${r.body.error}`).catch(() => {});
      }
    }
  } catch (e) { console.error('auto-enter failed:', e.message); }
  finally { autoBusy = false; }
}

// ---- Candle screener (admin): 5/10/15 minute candle patterns on the most traded markets. Scans on request, at most once a minute. ----
const scr = { running: false, at: 0, rows: [], scanned: 0, failed: 0, error: null };
let scrSaved = screener.loadState(), scrHandledAt = 0;
async function runScreener() {
  if (scr.running || Date.now() - scr.at < 55000) return;
  scr.running = true;
  try {
    const list = screener.pickUniverse([...universe.values()]);
    if (!list.length) { Object.assign(scr, { rows: [], scanned: 0, failed: 0, at: Date.now(), error: universe.size ? null : 'The first market scan is still running' }); return; }
    const r = await screener.screen(list, MOCK ? async () => new Map() : fetchMinuteCandles, { sleep: () => new Promise(res => setTimeout(res, 350)) });
    Object.assign(scr, { rows: r.rows, scanned: r.scanned, failed: r.failed, at: r.at, error: r.scanned || !r.failed ? null : 'Kalshi did not return candles. Try again shortly.' });
  } catch (e) { scr.error = e.message; scr.at = Date.now(); console.error('screener failed:', e.message); }
  finally { scr.running = false; }
}

// Every minute, with alerts on: scan, then send one Telegram message per fresh setup (a side to bet, with a confidence score).
async function screenerTick() {
  if (!PASSCODE || !scrSaved.settings.alerts || !universe.size) return;
  await runScreener();
  if (scr.at <= scrHandledAt || scr.error) return;
  scrHandledAt = scr.at;
  const c = tgCreds();
  if (!c) return;
  const picks = screener.pickAlerts(screener.buildSetups(scr.rows), scrSaved.state, Date.now(), { minConf: scrSaved.settings.minConf });
  for (const x of picks) {
    const r = await tg.sendMessage(c.token, c.chatId, screener.formatSetup(x));
    if (!r.ok) { delete scrSaved.state.sent[x.key]; delete scrSaved.state.last[x.ticker + '|' + x.side]; console.error('screener alert failed:', r.error); }
  }
  if (picks.length) screener.saveState(scrSaved);
}

// ---- Backtest (background job; one at a time) ----
const bt = { running: false, progress: '', error: null, result: null, params: null, finishedAt: null };
async function runBacktestJob(p) {
  Object.assign(bt, { running: true, progress: 'Starting…', error: null, result: null, params: p, finishedAt: null });
  try {
    const data = await loadSample({ days: p.days, maxEvents: p.maxEvents, maxMarkets: Math.max(1500, p.maxEvents * 8), cacheFile: path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'backtest_cache.json'),
      pauseMs: Number(process.env.BACKTEST_PAUSE_MS ?? 350), onProgress: t => { bt.progress = t; } });
    bt.progress = 'Replaying…';
    try { const { learned, ...c } = CFG; console.log('[backtest-debug] cfg', JSON.stringify({ ...c, learned: Boolean(learned) })); } catch {}
    const r = runBacktest(data.sample, { stake: p.stake, minEv: p.minEv, stepHours: 3, sellPct: p.sellPct });
    let learnCompare = null;
    if (p.learn) {
      bt.progress = 'Training and testing the learning model…';
      const c = compareLearned(data.sample, { stake: p.stake, minEv: p.minEv, stepHours: 3, sellPct: p.sellPct });
      if (c) { if (c.finalModel) { filters.saveModel(c.finalModel); filters.apply(filters.load()); } const { finalModel, ...rest } = c; learnCompare = { ...rest, modelSaved: Boolean(finalModel) }; }
      else learnCompare = { error: 'Not enough settled markets to train on. Try more days or a bigger sample.' };
    }
    bt.result = { ...r, learnCompare, sampleInfo: { events: data.events, markets: data.markets, withHistory: data.withHistory, days: p.days } };
  } catch (e) { bt.error = e.message; }
  bt.running = false; bt.progress = ''; bt.finishedAt = Date.now();
}

async function settleLiveOrders() {
  const l = live.load();
  if (!l.orders.some(live.isOpen)) return;
  const events = await live.settleLive(l, fetchMarket);
  live.save(l);
  const c = tgCreds();
  if (c) for (const e of events) await tg.sendMessage(c.token, c.chatId, e.text);
}


// ---- Cash out: sell an open real position back to the market (manual button or automatic target) ----
const quotes = new Map();     // ticker -> latest quote seen for a held market
const cashing = new Set();    // order ids with a sell in flight
async function cashOutOrder(id, { auto = false, why = 'target' } = {}) {
  let sellCount;
  if (cashing.has(id)) return { ok: false, error: 'A sell for this trade is already in progress' };
  cashing.add(id);
  try {
    const creds = vault.load(PASSCODE);
    if (!creds) return { ok: false, error: 'Connect your Kalshi key first' };
    const key = crypto.createPrivateKey(creds.pem);
    const l = live.load(), o = l.orders.find(x => x.id === id);
    if (!o || !live.isOpen(o)) return { ok: false, error: 'That trade is not open' };
    if (o.status === 'resting') return { ok: false, error: 'This order is still resting. Wait for it to fill or expire.' };
    if (!(o.fills > 0)) return { ok: false, error: 'This trade has no confirmed fill. Check it in Kalshi.' };
    if (o.cashOutState === 'unknown') return { ok: false, error: 'An earlier sell could not be confirmed. Check Kalshi before selling again.' };
    let q;
    try { q = await fetchQuote(o.ticker); } catch { return { ok: false, error: 'Could not get a fresh price. Nothing was sold.' }; }
    const v = live.cashOutValue(o, q);
    if (!v) return { ok: false, error: 'Nobody is bidding right now. Nothing was sold.' };
    if (auto && (why === 't1' || why === 't2')) { const act = live.targetAction(o, q, l.settings); if (!act || act.step !== why) return { ok: false, skipped: true }; sellCount = act.sell; }
    if (auto && why === 'target' && v.ret < l.settings.cashOutPct / 100) return { ok: false, skipped: true };
    if (auto && why === 'stop' && v.ret > -l.settings.stopLossPct / 100) return { ok: false, skipped: true };
    o.cashOutTryAt = Date.now(); live.save(l); // write-ahead, and the pause between automatic tries
    let json;
    try { json = await authedPost(creds.keyId, key, ORDER_PATH, live.cashOutBody(o, q, crypto.randomUUID(), sellCount)); }
    catch (e) {
      if (e.status >= 400 && e.status < 500) { o.cashOutError = e.message; live.save(l); return { ok: false, error: `Kalshi did not take the sell order (${e.message}). Nothing was sold.` }; }
      o.cashOutState = 'unknown'; live.save(l);
      return { ok: false, error: `Could not confirm the sell (${e.message || 'no response'}). Check Kalshi before trying again.` };
    }
    const r = live.applyCashOut(l, o, json, Date.now(), auto);
    if (why === 't1' && r.status === 'partial') o.t1Done = true; // first target is done; the rest waits for the final rule
    live.save(l);
    if (r.status === 'unfilled') return { ok: false, error: 'Not sold: no buyer at that price right now. Try again in a moment.' };
    const c = tgCreds();
    if (c) tg.sendMessage(c.token, c.chatId, `💰 ${auto ? (why === 'stop' ? 'Auto stop-loss' : why === 't1' ? 'Sell target 1 (75% of max)' : why === 't2' ? 'Sell target 2 (max)' : 'Auto cash-out') : 'Cashed out'}: ${o.label || o.ticker}\n${r.sold} contracts for $${r.proceeds.toFixed(2)} (${r.pnl >= 0 ? '+' : '−'}$${Math.abs(r.pnl).toFixed(2)})${r.status === 'partial' ? ' — only part sold, the rest is still open' : ''}`).catch(() => {});
    return { ok: true, ...r };
  } finally { cashing.delete(id); }
}

// Whole-account view: read the positions Kalshi holds and adopt any that KashPick did not place, so the same risk and exit rules cover them.
let acctAt = 0;
async function syncAccount(force = false) {
  const l0 = live.load();
  if ((!l0.settings.accountWide && !l0.orders.some(o => o.status === 'resting')) || (MOCK && !process.env.KALSHI_BASE)) return;
  if (!force && Date.now() - acctAt < 15000) return;
  const creds = vault.load(PASSCODE);
  if (!creds) return;
  acctAt = Date.now();
  try {
    const key = crypto.createPrivateKey(creds.pem);
    const j = await authedGet(creds.keyId, key, '/portfolio/positions?limit=200&settlement_status=unsettled&count_filter=position');
    const positions = live.parsePositions(j);
    live.setAccount(positions);
    const l1 = live.load();
    const need = positions.map(p => p.ticker).filter(t => !l1.orders.some(o => live.isOpen(o) && o.ticker === t));
    const info = {};
    if (need.length) for (const m of await fetchMarketsByTickers([...new Set(need)].slice(0, 100)).catch(() => [])) info[m.ticker] = { label: m.title ? `${m.title}${m.subtitle ? ' — ' + m.subtitle : ''}` : m.ticker, closeTs: m.closeTs };
    // reload right before writing, with nothing awaited in between, so an order placed meanwhile is never overwritten
    const l = live.load();
    const before = JSON.stringify(l.orders.filter(o => o.status === 'resting'));
    live.restingUpdate(l, positions); // read fills of resting orders first, so they are not mistaken for outside bets
    const r = live.adoptPositions(l, positions, info);
    if (r.added || r.closed || before !== JSON.stringify(l.orders.filter(o => o.status === 'resting'))) live.save(l);
  } catch (e) { console.error('account sync failed:', e.message); }
}

// Resting entry orders: when one reaches its expiry, cancel what is left at Kalshi, read the final fills and close it out.
async function restingWatch() {
  const l0 = live.load();
  if (!l0.orders.some(o => o.status === 'resting')) return;
  const creds = vault.load(PASSCODE);
  if (!creds) return;
  const due = live.restingUpdate(l0, live.accountPositions());
  if (!due.length) return;
  const key = crypto.createPrivateKey(creds.pem);
  for (const o of due) {
    if (!o.orderId) continue;
    try { await authedRequest('DELETE', creds.keyId, key, `${ORDER_PATH}/${encodeURIComponent(o.orderId)}`); }
    catch (e) { if (!(e.status === 404)) { console.error('cancel resting order failed:', e.message); return; } } // 404: already gone (filled or expired). Anything else: try again next round
  }
  await syncAccount(true);
  const l = live.load();
  live.restingUpdate(l, live.accountPositions(), Date.now(), { finalize: true });
  live.save(l);
  const c = tgCreds();
  if (c) for (const o of due) {
    const f = l.orders.find(x => x.id === o.id);
    if (f) tg.sendMessage(c.token, c.chatId, f.status === 'unfilled' ? `⏱️ Resting order expired with no fill: ${f.label || f.ticker}` : `✅ Resting order ${f.status === 'partial' ? 'partly filled' : 'filled'}: ${f.fills} of ${f.count} contracts · ${f.label || f.ticker}`).catch(() => {});
  }
}

let cashChecking = false;
async function cashOutWatch() {
  if (cashChecking || (MOCK && !process.env.KALSHI_BASE)) return;
  cashChecking = true;
  try {
    await syncAccount();
    await restingWatch().catch(e => console.error('resting watch failed:', e.message));
    const l = live.load();
    const open = l.orders.filter(o => live.isOpen(o) && o.fills > 0 && o.status !== 'resting');
    if (!open.length) return;
    const fresh = await fetchMarketsByTickers([...new Set(open.map(o => o.ticker))]);
    for (const f of fresh) quotes.set(f.ticker, { yesBid: f.yesBid, noBid: f.noBid, yesAsk: f.yesAsk, at: Date.now() });
    const tgt = l.settings.targetsOn, pct = tgt ? 0 : l.settings.cashOutPct, stop = l.settings.stopLossPct; // sell targets replace the single cash-out target
    if (!(pct > 0) && !(stop > 0) && !tgt) return;
    for (const o of open) {
      if (o.cashOutState === 'unknown' || Date.now() - (o.cashOutTryAt || 0) < 30000) continue;
      const v = live.cashOutValue(o, quotes.get(o.ticker));
      if (!v) continue;
      const act = tgt ? live.targetAction(o, quotes.get(o.ticker), l.settings) : null;
      if (act) await cashOutOrder(o.id, { auto: true, why: act.step });
      else if (pct > 0 && v.ret >= pct / 100) await cashOutOrder(o.id, { auto: true, why: 'target' });
      else if (stop > 0 && v.ret <= -stop / 100) await cashOutOrder(o.id, { auto: true, why: 'stop' });
    }
  } catch (e) { console.error('cash-out watch failed:', e.message); }
  finally { cashChecking = false; }
}

let universe = new Map(), scanning = false, checking = false;

function publish(res, now) {
  Object.assign(state, { scanned: res.scanned, eligible: res.eligible, rejected: res.rejected, pick: res.pick, top: res.top, error: null, lastCheckAt: now });
}

// Recent price history per market (about 13 hours), so the learned model can see momentum.
const priceHist = new Map();
function withMomentum(markets, now) {
  for (const m of markets) {
    const mid = (m.yesBid + m.yesAsk) / 2;
    let h = priceHist.get(m.ticker); if (!h) priceHist.set(m.ticker, h = []);
    if (!h.length || now - h[h.length - 1][0] >= 60000) h.push([now, mid]);
    while (h.length && now - h[0][0] > 13 * 3600e3) h.shift();
    const at = ms => { for (let i = h.length - 1; i >= 0; i--) if (h[i][0] <= now - ms) return h[i][1]; return null; };
    const p3 = at(3 * 3600e3), p12 = at(12 * 3600e3);
    m.mom3 = p3 == null ? 0 : mid - p3; m.mom12 = p12 == null ? 0 : mid - p12;
  }
  return markets;
}

async function scan() {
  if (scanning) return;
  scanning = true;
  try {
    const markets = await loadMarkets();
    universe = new Map(markets.map(m => [m.ticker, m]));
    const now = Date.now();
    publish(scoreMarkets(withMomentum(markets, now), now), now);
    state.lastScanAt = now;
    const ledger = paper.autoLog(state.pick);
    try { forward.record(state.pick); } catch (e) { console.error('forward log failed:', e.message); }
    await maybeAlert(state.pick);
    await autoEnter();
    await settleLiveOrders().catch(e => console.error('live settle failed:', e.message));
    if (!MOCK) { await paper.settleOpen(fetchMarket, ledger); await forward.settle(fetchMarket).catch(e => console.error('forward settle failed:', e.message)); }
  } catch (e) {
    state.error = e.message;
    console.error('scan failed:', e.message);
  }
  scanning = false;
}

// Every few seconds: refresh quotes for the markets in the current top picks' events (ladder neighbours included),
// re-score everything with those fresh prices, and alert/log if a better bet appeared. One small request, not a full sweep.
async function quickCheck() {
  if (scanning || checking || !universe.size || !state.top.length) return;
  checking = true;
  try {
    const events = new Set(state.top.flatMap(c => c.legs.map(l => universe.get(l.ticker)?.eventTicker)).filter(Boolean));
    const hot = [...universe.values()].filter(m => events.has(m.eventTicker)).slice(0, 100);
    const fresh = MOCK ? hot.map(m => ({ ...m })) : await fetchMarketsByTickers(hot.map(m => m.ticker));
    for (const f of fresh) {
      const old = universe.get(f.ticker);
      if (!old || !f.yesBid || !f.yesAsk) continue;
      universe.set(f.ticker, { ...old, yesBid: f.yesBid, yesAsk: f.yesAsk, noBid: f.noBid, noAsk: f.noAsk, vol24: f.vol24 || old.vol24, oi: f.oi || old.oi, status: f.status || old.status });
    }
    const now = Date.now();
    publish(scoreMarkets(withMomentum([...universe.values()], now), now), now);
    paper.autoLog(state.pick);
    try { forward.record(state.pick); } catch (e) { console.error('forward log failed:', e.message); }
    await maybeAlert(state.pick);
    await autoEnter();
  } catch (e) {
    console.error('quick check failed:', e.message); // keep the last good picks; the next check or sweep retries
  }
  checking = false;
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
    if (balCache && Date.now() - balCache.at < 60000) return send(res, 200, { ok: true, connected: true, keyHint: m.keyHint, ...balCache.b });
    try {
      const b = await getBalance(creds.keyId, crypto.createPrivateKey(creds.pem));
      balCache = { at: Date.now(), b };
      return send(res, 200, { ok: true, connected: true, keyHint: m.keyHint, ...b });
    } catch (e) {
      if (e.status === 429) {
        if (balCache) return send(res, 200, { ok: true, connected: true, keyHint: m.keyHint, ...balCache.b, note: 'Kalshi is busy; showing the last balance' });
        return send(res, 200, { ok: true, connected: true, keyHint: m.keyHint, error: 'Kalshi is rate limiting requests right now. Your key is saved and fine. Try again in a minute.' });
      }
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
      balCache = null;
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
      savedButUnreadable: !c && m.connected, enabled: a.settings.enabled, minEvPct: Math.round(a.settings.minEv * 1000) / 10, last: a.state.last || null, sentToday: a.state.day === new Date().toISOString().slice(0, 10) ? (a.state.n || 0) : 0 });
  }
  if (url.pathname === '/api/telegram/connect' && req.method === 'POST') {
    if (!authCheck(req, res, { required: true })) return;
    try {
      const b = JSON.parse(await readBody(req, 4096));
      const token = String(b.token || '').trim();
      let chatId = String(b.chatId || '').trim();
      if (!tg.validToken(token)) return send(res, 400, { ok: false, error: 'That does not look like a bot token (it looks like 123456789:ABC...)' });
      let discovered = false;
      if (!chatId) {
        const d = await tg.discoverChatId(token);
        if (!d.ok) return send(res, 400, { ok: false, error: d.error === 'none'
          ? 'No chat found yet. Open your bot in Telegram, press Start (or send it any message), then tap Connect again.'
          : `Telegram said: ${d.error}` });
        chatId = d.chatId; discovered = true;
      }
      if (!tg.validChat(chatId)) return send(res, 400, { ok: false, error: 'Chat ID should be a number like 123456789' });
      const t = await tg.sendMessage(token, chatId, '✅ KashPick is connected. You will get a message here when a good bet comes up.');
      if (!t.ok) return send(res, 400, { ok: false, error: `Telegram said: ${t.error}. Make sure you pressed Start on the bot first.` });
      vault.save(PASSCODE, { token, chatId }, 'telegram', chatId.slice(-4));
      tgCache = { token, chatId, source: 'saved' };
      return send(res, 200, { ok: true, configured: true, chatHint: chatId.slice(-4), discovered });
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
  if (url.pathname === '/api/backtest/status' && req.method === 'GET') {
    if (!authCheck(req, res, { required: true })) return;
    return send(res, 200, { ok: true, running: bt.running, progress: bt.progress, error: bt.error, result: bt.result, params: bt.params, finishedAt: bt.finishedAt });
  }
  if (url.pathname === '/api/backtest/run' && req.method === 'POST') {
    if (!authCheck(req, res, { required: true })) return;
    if (bt.running) return send(res, 409, { ok: false, error: 'A backtest is already running' });
    try {
      const b = JSON.parse(await readBody(req, 1024));
      const days = Number(b.days), stake = Number(b.stake), minEv = Number(b.minEvPct) / 100, maxEvents = Number(b.maxEvents), sellPct = Number(b.sellPct || 0);
      if (!(days >= 1 && days <= 180)) return send(res, 400, { ok: false, error: 'Days must be between 1 and 180' });
      if (!(stake >= 1 && stake <= 1000)) return send(res, 400, { ok: false, error: 'Stake must be between $1 and $1000' });
      if (!(minEv >= 0 && minEv <= 0.5)) return send(res, 400, { ok: false, error: 'Minimum net return must be between 0% and 50%' });
      if (!(maxEvents >= 5 && maxEvents <= 1500)) return send(res, 400, { ok: false, error: 'Sample size must be between 5 and 1500 events' });
      if (![0, 50, 75].includes(sellPct)) return send(res, 400, { ok: false, error: 'Sell target must be off, 50% or 75%' });
      runBacktestJob({ days, stake, minEv, maxEvents, sellPct, learn: b.learn === true });
      return send(res, 200, { ok: true });
    } catch { return send(res, 400, { ok: false, error: 'Bad request' }); }
  }
  if (url.pathname === '/api/screener' && req.method === 'GET') {
    if (!authCheck(req, res, { required: true })) return;
    runScreener();
    return send(res, 200, { ok: true, running: scr.running, at: scr.at, scanned: scr.scanned, failed: scr.failed, error: scr.error, rows: scr.rows.slice(0, 300),
      settings: scrSaved.settings, telegram: Boolean(tgCreds()), setups: screener.buildSetups(scr.rows).slice(0, 20) });
  }
  if (url.pathname === '/api/screener/settings' && req.method === 'POST') {
    if (!authCheck(req, res, { required: true })) return;
    try {
      const v = screener.validateSettings(JSON.parse(await readBody(req, 512)), scrSaved.settings);
      if (v.error) return send(res, 400, { ok: false, error: v.error });
      if (v.settings.alerts && !tgCreds()) return send(res, 400, { ok: false, error: 'Connect Telegram first (Connections page)' });
      scrSaved.settings = v.settings; screener.saveState(scrSaved);
      return send(res, 200, { ok: true, settings: v.settings });
    } catch { return send(res, 400, { ok: false, error: 'Bad request' }); }
  }
  if (url.pathname === '/api/forward' && req.method === 'GET') return send(res, 200, { ok: true, ...forward.stats() });
  if (url.pathname === '/api/filters' && req.method === 'GET') return send(res, 200, { ok: true, settings: filters.load(), defaults: filters.DEFAULTS });
  if (url.pathname === '/api/filters' && req.method === 'POST') {
    if (!authCheck(req, res, { required: true })) return;
    try {
      const b = JSON.parse(await readBody(req, 1024));
      const v = b.reset ? { settings: { ...filters.DEFAULTS } } : filters.validate(b, filters.load());
      if (v.error) return send(res, 400, { ok: false, error: v.error });
      if (v.settings.useLearned && !filters.loadModel()) return send(res, 400, { ok: false, error: 'Train the learning model first: run a backtest with Learning on' });
      filters.save(v.settings); filters.apply(v.settings);
      if (universe.size) { const now = Date.now(); publish(scoreMarkets(withMomentum([...universe.values()], now), now), now); } // show the new best bet right away
      return send(res, 200, { ok: true, settings: v.settings });
    } catch { return send(res, 400, { ok: false, error: 'Bad request' }); }
  }
  if (url.pathname === '/api/live/status' && req.method === 'GET') {
    if (!authCheck(req, res, { required: true })) return;
    const l = live.load();
    const { openTickers, ...risk } = live.riskStatus(l);
    const stats = live.realStats(l);
    for (const t of stats.trades) if (!t.settled) { const q = quotes.get(t.ticker), o = l.orders.find(x => x.id === t.id); const v = q && Date.now() - q.at < 120000 ? live.cashOutValue(o, q) : null; if (v) t.cashOut = { value: v.proceeds, ret: v.ret, pnl: v.pnl }; }
    return send(res, 200, { ok: true, stats, fit: liveFit(l, { ...risk, openTickers }, url.searchParams.get('key')), settings: l.settings, limits: live.LIMITS, pausedReason: l.pausedReason, risk, spentToday: risk.spentToday,
      orders: l.orders.slice(-10).reverse().map(o => ({ ts: o.ts, ticker: o.ticker, label: o.label || o.ticker, side: o.side, count: o.count, limitCents: o.limitCents, status: o.status, fills: o.fills ?? null, spend: o.spend, pnl: o.pnl ?? null, settled: Boolean(o.settled), error: o.error || null })) });
  }
  if (url.pathname === '/api/live/settings' && req.method === 'POST') {
    if (!authCheck(req, res, { required: true })) return;
    try {
      const b = JSON.parse(await readBody(req, 1024));
      const l = live.load();
      const v = live.validateSettings(b, l.settings);
      if (v.error) return send(res, 400, { ok: false, error: v.error });
      if (v.settings.enabled && !l.settings.enabled && !vault.meta().connected) return send(res, 400, { ok: false, error: 'Connect your Kalshi key first' });
      if (v.settings.enabled && !l.settings.enabled) { l.pausedReason = null; l.streakResetAt = Date.now(); }
      l.settings = v.settings; live.save(l);
      return send(res, 200, { ok: true, settings: l.settings, spentToday: live.spentToday(l) });
    } catch { return send(res, 400, { ok: false, error: 'Bad request' }); }
  }
  if (url.pathname === '/api/live/cashout' && req.method === 'POST') {
    if (!authCheck(req, res, { required: true })) return;
    try {
      const b = JSON.parse(await readBody(req, 1024));
      if (b.confirm !== true) return send(res, 400, { ok: false, error: 'Confirmation required' });
      const r = await cashOutOrder(String(b.id || ''), { auto: false });
      return send(res, r.ok ? 200 : 400, r);
    } catch { return send(res, 400, { ok: false, error: 'Bad request' }); }
  }
  if (url.pathname === '/api/live/order' && req.method === 'POST') {
    if (!authCheck(req, res, { required: true })) return;
    try {
      const b = JSON.parse(await readBody(req, 2048));
      if (b.confirm !== true) return send(res, 400, { ok: false, error: 'Confirmation required' });
      const cand = state.top.find(c => keyOf(c) === b.key);
      if (!cand) return send(res, 409, { ok: false, error: 'That pick just changed. Check the new one.' });
      const r = await placeRealOrder(cand, Number(b.amount));
      return send(res, r.code, r.body);
    } catch { return send(res, 400, { ok: false, error: 'Bad request' }); }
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
  if (url.pathname === '/api/state') return json(res, { ...state, mock: MOCK, kalshi: { enabled: Boolean(PASSCODE), ...vault.meta() }, passcodeRequired: Boolean(PASSCODE), live: { enabled: live.load().settings.enabled, autoTrade: Boolean(live.load().settings.autoTrade && live.load().settings.enabled) }, telegram: { configured: Boolean((process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) || vault.meta('telegram').connected) }, paper: paper.stats(), positions: paper.load().positions.slice(-25).reverse() });
  if (url.pathname === '/api/debug') return json(res, { ...debugSamples, scanInfo });
  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(fs.readFileSync(path.join(__dir, '..', 'public', 'index.html')));
  }
  res.writeHead(404); res.end('not found');
}).listen(PORT, () => console.log(`KashPick on :${PORT}${MOCK ? ' (mock data)' : ''}`));

scan();
setInterval(scan, SCAN_MS);
setInterval(quickCheck, CHECK_MS);
setInterval(cashOutWatch, CHECK_MS);
setInterval(() => screenerTick().catch(e => console.error('screener tick failed:', e.message)), 60000);
