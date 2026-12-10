// Real-order safeguards. Nothing here talks to Kalshi; it decides whether an order is allowed and what it looks like.
import fs from 'node:fs';
import path from 'node:path';
import { fee } from './scoring.js';

export const LIMITS = { perTradeHard: 100, dailyHard: 500, lossHard: 500, openHard: 1000, pctMin: 1, pctMax: 25, streakMax: 10, openBetsMax: 10, slip: 0.02, minCloseMin: 10 };
export const DEFAULTS = { enabled: false, perTrade: 5, daily: 20, maxDailyLoss: 10, maxOpen: 15, maxPctBalance: 10, streakLimit: 3, maxOpenBets: 10, cashOutPct: 0, autoTrade: false, autoAmount: 5, autoMinEvPct: 4, autoMinConf: 60, stopLossPct: 0, accountWide: true, entryMode: 'ioc', restMins: 15, targetsOn: false, targetFinal: 'sell' };
const FILE = () => path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'live.json');

export function load() {
  let j = {};
  try { j = JSON.parse(fs.readFileSync(FILE(), 'utf8')); } catch { /* first run */ }
  const settings = { ...DEFAULTS, ...(j.settings || {}) };
  // Server-side kill switch: with BETTING_OFF set, no new real bets can be placed by hand or automatically. Selling still works.
  if (/^(1|true|yes|on)$/i.test(process.env.BETTING_OFF || '')) { settings.enabled = false; settings.autoTrade = false; }
  return { settings, orders: j.orders || [], notified: j.notified || {}, pausedReason: j.pausedReason || null, streakResetAt: j.streakResetAt || 0 };
}
export function save(l) {
  fs.mkdirSync(path.dirname(FILE()), { recursive: true });
  fs.writeFileSync(FILE(), JSON.stringify({ settings: l.settings, orders: l.orders, notified: l.notified, pausedReason: l.pausedReason, streakResetAt: l.streakResetAt }), { mode: 0o600 });
}

export const etDay = ts => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(ts));

// What counts against today's cap: what was actually spent, or the full amount if we cannot tell.
export const spentToday = (l, now = Date.now()) =>
  l.orders.filter(o => !o.adopted && etDay(o.ts) === etDay(now)).reduce((s, o) => s + (o.spend ?? 0), 0);

const FIELDS = [
  // key, min, max, label, integer
  ['perTrade', 1, LIMITS.perTradeHard, 'Per-order limit', false, '$'],
  ['daily', 1, LIMITS.dailyHard, 'Daily limit', false, '$'],
  ['maxDailyLoss', 1, LIMITS.lossHard, 'Daily loss limit', false, '$'],
  ['maxOpen', 1, LIMITS.openHard, 'Open exposure limit', false, '$'],
  ['maxPctBalance', LIMITS.pctMin, LIMITS.pctMax, 'Balance percentage', false, '%'],
  ['streakLimit', 1, LIMITS.streakMax, 'Losing streak limit', true, ''],
  ['maxOpenBets', 1, LIMITS.openBetsMax, 'Open bets limit', true, ''],
];

export function validateSettings(inp, cur) {
  const out = { ...cur };
  if (typeof inp.enabled === 'boolean') out.enabled = inp.enabled;
  for (const [k, min, max, label, integer, unit] of FIELDS) {
    if (inp[k] === undefined) continue;
    const v = Number(inp[k]);
    if (!Number.isFinite(v) || v < min || v > max || (integer && !Number.isInteger(v))) {
      return { error: unit === '$' ? `${label} must be between $${min} and $${max}` : unit === '%' ? `${label} must be between ${min}% and ${max}%` : `${label} must be a whole number from ${min} to ${max}` };
    }
    out[k] = Math.round(v * 100) / 100;
  }
  if (inp.cashOutPct !== undefined) {
    const v = Number(inp.cashOutPct);
    if (!(v === 0 || (Number.isFinite(v) && v >= 5 && v <= 500))) return { error: 'Cash out target must be Off, or between 5% and 500%' };
    out.cashOutPct = v;
  }
  if (typeof inp.autoTrade === 'boolean') out.autoTrade = inp.autoTrade;
  if (typeof inp.accountWide === 'boolean') out.accountWide = inp.accountWide;
  if (inp.entryMode !== undefined) { if (!['ioc', 'resting'].includes(inp.entryMode)) return { error: 'Entry type must be instant or resting' }; out.entryMode = inp.entryMode; }
  if (inp.restMins !== undefined) { const v = Number(inp.restMins); if (!Number.isInteger(v) || v < 2 || v > 60) return { error: 'Resting time must be a whole number from 2 to 60 minutes' }; out.restMins = v; }
  if (typeof inp.targetsOn === 'boolean') out.targetsOn = inp.targetsOn;
  if (inp.targetFinal !== undefined) { if (!['sell', 'hold'].includes(inp.targetFinal)) return { error: 'After the first sale, choose sell the rest or hold' }; out.targetFinal = inp.targetFinal; }
  if (inp.stopLossPct !== undefined) {
    const v = Number(inp.stopLossPct);
    if (!(v === 0 || (Number.isFinite(v) && v >= 10 && v <= 90))) return { error: 'Stop-loss must be Off, or between 10% and 90%' };
    out.stopLossPct = v;
  }
  for (const [k, min, max, label] of [['autoAmount', 1, LIMITS.perTradeHard, 'Auto-trade amount'], ['autoMinEvPct', 1, 50, 'Auto-trade minimum return'], ['autoMinConf', 30, 100, 'Auto-trade minimum confidence']]) {
    if (inp[k] === undefined) continue;
    const v = Number(inp[k]);
    if (!Number.isFinite(v) || v < min || v > max) return { error: `${label} must be between ${min}${k === 'autoAmount' ? '' : '%'} and ${max}${k === 'autoAmount' ? '' : '%'}`.replace(/^(Auto-trade amount must be between )(\d+) and (\d+)/, '$1$$$2 and $$$3') };
    out[k] = Math.round(v * 100) / 100;
  }
  if (out.autoAmount > out.perTrade && !out.autoTrade) out.autoAmount = out.perTrade;
  if (out.autoAmount > out.perTrade) return { error: 'Auto-trade amount cannot be higher than the per-order limit' };
  if (out.perTrade > out.daily) return { error: 'Per-order limit cannot be higher than the daily limit' };
  if (out.perTrade > out.maxOpen) return { error: 'Open exposure limit cannot be lower than the per-order limit' };
  return { settings: out };
}

// ---- risk state, derived from the order log ----
export const isOpen = o => !o.settled && ['filled', 'partial', 'submitted', 'unknown', 'resting'].includes(o.status);

// ---- whole-account view: bets held on Kalshi that were not placed through KashPick ----
let account = { at: 0, positions: [] };
export function setAccount(positions, at = Date.now()) { account = { at, positions }; }
const SNAPSHOT_MAX_AGE = 120000;
export const accountFresh = (now = Date.now()) => now - account.at < SNAPSHOT_MAX_AGE;
const heldBy = o => (Number.isFinite(o.fills) && o.fills > 0 ? o.fills : o.count || 0);

// Positions on the account beyond what the app's own open orders explain. Empty when the setting is off or the snapshot is stale.
export function externalPositions(l, now = Date.now()) {
  if (!l.settings.accountWide || !accountFresh(now)) return [];
  const tracked = new Map();
  for (const o of l.orders.filter(isOpen)) tracked.set(o.ticker + '|' + o.side, (tracked.get(o.ticker + '|' + o.side) || 0) + heldBy(o));
  const out = [];
  for (const p of account.positions) {
    const extra = p.contracts - (tracked.get(p.ticker + '|' + p.side) || 0);
    if (!(extra >= 0.01) || !(p.contracts > 0)) continue;
    out.push({ ticker: p.ticker, side: p.side, contracts: Math.round(extra * 100) / 100, exposure: Math.round(p.exposure * (extra / p.contracts) * 100) / 100 });
  }
  return out;
}

// Parse GET /portfolio/positions (YES positive, NO negative; dollar strings).
export function parsePositions(json) {
  return (json?.market_positions || []).map(p => {
    const n = Number(p.position_fp ?? p.position);
    return { ticker: p.ticker, side: n < 0 ? 'no' : 'yes', contracts: Math.abs(n), exposure: Number(p.market_exposure_dollars ?? Number(p.market_exposure) / 100) };
  }).filter(p => p.ticker && Number.isFinite(p.contracts) && p.contracts > 0 && Number.isFinite(p.exposure));
}

// Bring bets that were placed outside KashPick under the same rules. Each becomes a ledger order flagged `adopted`
// (not counted as today's spending), so exposure, open-bet count, cash-out, stop-loss and settlement all treat it like any other.
// Also closes adopted orders whose position has disappeared (sold or settled on Kalshi's side).
export function adoptPositions(l, positions, info = {}, now = Date.now()) {
  if (!l.settings.accountWide) return { added: 0, closed: 0 };
  let added = 0, closed = 0;
  const held = new Map(positions.map(p => [p.ticker + '|' + p.side, p]));
  for (const o of l.orders.filter(x => isOpen(x) && x.adopted)) {
    if (!held.has(o.ticker + '|' + o.side)) { Object.assign(o, { settled: true, settledAt: now, result: 'closed', pnl: null }); closed++; }
  }
  const tracked = new Map();
  for (const o of l.orders.filter(isOpen)) tracked.set(o.ticker + '|' + o.side, (tracked.get(o.ticker + '|' + o.side) || 0) + heldBy(o));
  for (const p of positions) {
    const extra = Math.floor((p.contracts - (tracked.get(p.ticker + '|' + p.side) || 0)) * 100) / 100;
    if (!(extra >= 1) || !(p.contracts > 0)) continue;
    const spend = Math.round(p.exposure * (extra / p.contracts) * 100) / 100;
    const m = info[p.ticker] || {};
    l.orders.push({ id: `acct-${p.ticker}-${p.side}-${now}`, ts: now, ticker: p.ticker, side: p.side, count: extra, fills: extra, spend, limitCents: Math.round(spend / extra * 100),
      status: 'filled', adopted: true, label: m.label || p.ticker, closeTs: m.closeTs || null, settled: false });
    added++;
  }
  return { added, closed };
}

export function riskStatus(l, now = Date.now()) {
  const today = etDay(now);
  const realized = l.orders.filter(o => o.settled && o.pnl != null && etDay(o.settledAt) === today).reduce((t, o) => t + o.pnl, 0);
  const open = l.orders.filter(isOpen);
  const settled = l.orders.filter(o => o.settled && o.pnl != null && o.settledAt > (l.streakResetAt || 0)).sort((a, b) => b.settledAt - a.settledAt);
  let streak = 0;
  for (const o of settled) { if (o.pnl < 0) streak++; else break; }
  const r = {
    spentToday: spentToday(l, now),
    openExposure: Math.round(open.reduce((t, o) => t + (o.spend || 0), 0) * 100) / 100,
    openTickers: new Set(open.map(o => o.ticker)),
    openCount: new Set(open.map(o => o.ticker)).size,
    realizedToday: Math.round(realized * 100) / 100,
    dailyLoss: Math.max(0, -Math.round(realized * 100) / 100),
    streak,
  };
  const ext = externalPositions(l, now);
  r.externalCount = ext.length;
  for (const e of ext) { r.openExposure = Math.round((r.openExposure + e.exposure) * 100) / 100; if (!r.openTickers.has(e.ticker)) r.openCount++; r.openTickers.add(e.ticker); }
  r.blocked = r.dailyLoss >= l.settings.maxDailyLoss ? `Daily loss limit reached (lost $${r.dailyLoss.toFixed(2)} today). Orders resume tomorrow.`
    : streak >= l.settings.streakLimit ? `Paused after ${streak} losses in a row. Turn real orders back on to continue.` : null;
  return r;
}

// Settle open real orders whose markets have resolved; returns events to notify about.
export async function settleLive(l, fetchMarket, now = Date.now()) {
  for (const o of l.orders.filter(isOpen)) {
    if (!o.closeTs || now < o.closeTs) continue;
    let m;
    try { m = await fetchMarket(o.ticker); } catch { continue; }
    if (!['settled', 'finalized'].includes(m.status) || !['yes', 'no'].includes(m.result)) continue;
    o.settled = true; o.settledAt = now; o.result = m.result;
    o.pnl = Number.isFinite(o.fills) && o.fills > 0 ? Math.round(((m.result === o.side ? o.fills : 0) - o.spend) * 100) / 100 : null;
  }
  const events = [];
  const r = riskStatus(l, now);
  if (l.settings.enabled && r.streak >= l.settings.streakLimit) {
    l.settings.enabled = false; l.pausedReason = 'streak';
    events.push({ kind: 'streak', text: `🛑 KashPick switched real orders off after ${r.streak} losses in a row. Turn them back on under Connections when you are ready.` });
  }
  if (r.dailyLoss >= l.settings.maxDailyLoss && l.notified.dailyLoss !== etDay(now)) {
    l.notified.dailyLoss = etDay(now);
    events.push({ kind: 'dailyLoss', text: `🛑 KashPick daily loss limit reached (−$${r.dailyLoss.toFixed(2)}). No more real orders today.` });
  }
  return events;
}

// Decide whether to place this order, using a FRESH quote and balance. Returns { ok, error } or { ok, order }.
export function planOrder({ pick, amount, quote, settings, spent, balance, risk = { dailyLoss: 0, streak: 0, openExposure: 0, openTickers: new Set() }, now = Date.now() }) {
  if (!settings.enabled) return { ok: false, error: 'Real orders are switched off' };
  if (!pick || pick.type !== 'single' || pick.legs.length !== 1) return { ok: false, error: 'Only single bets can be placed for real. Two-leg locks stay paper-only.' };
  if (risk.dailyLoss >= settings.maxDailyLoss) return { ok: false, error: `Daily loss limit reached (lost $${risk.dailyLoss.toFixed(2)} today, limit $${settings.maxDailyLoss.toFixed(2)}). Orders resume tomorrow.` };
  if (risk.streak >= settings.streakLimit) return { ok: false, error: `Paused after ${risk.streak} losses in a row. Turn real orders back on to continue.` };
  if (!Number.isFinite(amount) || amount < 1) return { ok: false, error: 'Enter at least $1' };
  if (amount > settings.perTrade + 1e-9) return { ok: false, error: `Over your per-trade limit of $${settings.perTrade.toFixed(2)}` };

  const leg = pick.legs[0];
  if (quote.ticker !== leg.ticker) return { ok: false, error: 'Quote did not match the market' };
  if (quote.status && !['active', 'open'].includes(quote.status)) return { ok: false, error: 'That market is not open for trading' };
  if (!quote.closeTs || (quote.closeTs - now) / 60000 < LIMITS.minCloseMin) return { ok: false, error: 'That market closes too soon' };

  const askNow = leg.side === 'yes' ? quote.yesAsk : quote.noAsk;
  if (!(askNow > 0 && askNow < 1)) return { ok: false, error: 'No price available right now' };
  if (askNow > leg.price + LIMITS.slip + 1e-9) {
    return { ok: false, error: `Price moved from ${Math.round(leg.price * 100)}c to ${Math.round(askNow * 100)}c. Check the new pick.` };
  }

  let limitCents = Math.ceil(askNow * 100 - 1e-9);
  const resting = settings.entryMode === 'resting';
  if (resting) { // rest one cent above the best bid (never at or through the ask), so the order waits instead of paying the spread
    const bid = leg.side === 'yes' ? quote.yesBid : quote.noBid;
    if (!(bid > 0 && bid < 1)) return { ok: false, error: 'No bid to rest next to right now' };
    limitCents = Math.min(limitCents - 1, Math.round(bid * 100) + 1);
    if (limitCents < 1) return { ok: false, error: 'No room to rest an order at that price' };
  }
  const limit = limitCents / 100;
  const per = limit + fee(limit);
  if (pick.estProb - per <= 0) return { ok: false, error: 'The edge is gone at the current price' };

  const count = Math.floor(amount / per);
  if (count < 1) return { ok: false, error: `Need at least $${per.toFixed(2)} for one contract` };
  const notional = Math.round(count * per * 100) / 100;

  if (spent + notional > settings.daily + 1e-9) {
    return { ok: false, error: `Daily limit: $${spent.toFixed(2)} of $${settings.daily.toFixed(2)} already used today` };
  }
  const maxBets = settings.maxOpenBets ?? DEFAULTS.maxOpenBets;
  if ((risk.openCount ?? risk.openTickers.size) >= maxBets) return { ok: false, error: `Open bets limit: you already have ${risk.openCount ?? risk.openTickers.size} of ${maxBets} real bets open` };
  if (risk.openTickers.has(leg.ticker)) return { ok: false, error: 'You already have an open real order on this market' };
  if (risk.openExposure + notional > settings.maxOpen + 1e-9) {
    return { ok: false, error: `Open exposure limit: $${risk.openExposure.toFixed(2)} of $${settings.maxOpen.toFixed(2)} is already at risk` };
  }
  if (balance !== undefined) {
    if (notional > balance + 1e-9) return { ok: false, error: `Not enough Kalshi balance ($${balance.toFixed(2)})` };
    const cap = Math.round(balance * settings.maxPctBalance) / 100;
    if (notional > cap + 1e-9) return { ok: false, error: `Over your ${settings.maxPctBalance}% of balance limit ($${cap.toFixed(2)} on a $${balance.toFixed(2)} balance)` };
  }

  const order = { ticker: leg.ticker, side: leg.side, count, limitCents, notional, estProb: pick.estProb };
  if (resting) {
    const mins = Math.min(settings.restMins ?? 15, Math.floor((quote.closeTs - now) / 60000) - 5);
    if (mins < 2) return { ok: false, error: 'That market closes too soon to rest an order' };
    Object.assign(order, { resting: true, expiresAt: now + mins * 60000, expiresAtSec: Math.floor((now + mins * 60000) / 1000) });
  }
  return { ok: true, order };
}

// Request body for POST /portfolio/events/orders (V2). Immediate-or-cancel so nothing is left resting after we stop watching.
export function orderBody(o, clientOrderId) {
  // Kalshi's V2 order API quotes the YES leg only: "bid" buys YES, "ask" sells YES.
  // Buying NO at n cents is the same trade as selling YES at (100 - n) cents.
  const yesCents = o.side === 'yes' ? o.limitCents : 100 - o.limitCents;
  return {
    ticker: o.ticker, side: o.side === 'yes' ? 'bid' : 'ask',
    count: Number(o.count).toFixed(2), price: (yesCents / 100).toFixed(2),
    ...(o.resting ? { time_in_force: 'good_till_canceled', expiration_time: o.expiresAtSec, post_only: true } : { time_in_force: 'immediate_or_cancel' }),
    self_trade_prevention_type: 'taker_at_cross', client_order_id: clientOrderId,
  };
}

// Turn Kalshi's response into what we record. Spend is cents -> dollars when fills are reported.
export function summarizeResponse(json, o) {
  const orderId = json?.order_id || json?.order?.order_id || null;
  if (json && json.fill_count !== undefined) { // V2 response (top level)
    const filled = Number(json.fill_count);
    if (!Number.isFinite(filled)) return { status: 'submitted', fills: null, spend: o.notional, orderId };
    if (o.resting && filled <= 0 && Number(json.remaining_count) > 0) return { status: 'resting', fills: 0, spend: o.notional, orderId }; // waiting in the book; the notional stays reserved
    if (filled <= 0) return { status: 'unfilled', fills: 0, spend: 0, orderId };
    const avg = Number(json.average_fill_price), fee = Number(json.average_fee_paid ?? 0);
    if (!Number.isFinite(avg)) return { status: filled < o.count ? 'partial' : 'filled', fills: filled, spend: o.notional, orderId };
    const per = (o.side === 'yes' ? avg : 1 - avg) + (Number.isFinite(fee) ? fee : 0);
    return { status: filled < o.count ? 'partial' : 'filled', fills: filled, spend: Math.round(filled * per * 100) / 100, orderId };
  }
  const ord = json?.order || {}; // legacy shape
  const filled = Number(ord.fill_count);
  if (!Number.isFinite(filled)) return { status: 'submitted', fills: null, spend: o.notional, orderId };
  const cents = Number(ord.taker_fill_cost ?? 0) + Number(ord.maker_fill_cost ?? 0) + Number(ord.taker_fees ?? 0) + Number(ord.maker_fees ?? 0);
  return { status: filled === 0 ? 'unfilled' : filled < o.count ? 'partial' : 'filled', fills: filled, spend: Math.round(cents) / 100, orderId };
}

// Running tally of real trades for the calculator page: entered (open) and completed (settled).
const r2 = x => Math.round(x * 100) / 100;
export function realStats(l, now = Date.now()) {
  const filled = l.orders.filter(o => ['filled', 'partial', 'unknown', 'submitted', 'resting'].includes(o.status) && (o.spend || 0) > 0);
  const done = filled.filter(o => o.settled && o.pnl != null);
  const open = filled.filter(isOpen);
  const contracts = o => (Number.isFinite(o.fills) && o.fills > 0 ? o.fills : o.count || 0);
  const day = etDay(now);
  const ext = externalPositions(l, now);
  const extView = ext.map(e => ({ id: `ext:${e.ticker}:${e.side}`, external: true, cashed: false, ts: now, ticker: e.ticker, label: e.ticker, side: e.side, contracts: e.contracts, entry: e.contracts ? r2(e.exposure / e.contracts * 100) / 100 : null, spend: e.exposure, settled: false, pnl: null, ifWin: r2(e.contracts - e.exposure), ifLose: r2(-e.exposure), status: 'filled' }));
  const sum = (a, f) => r2(a.reduce((t, o) => t + f(o), 0));
  const view = o => ({ id: o.id, cashed: o.result === 'cashed', ts: o.ts, ticker: o.ticker, label: o.label || o.ticker, side: o.side, contracts: contracts(o), entry: contracts(o) ? r2(o.spend / contracts(o) * 100) / 100 : null,
    spend: o.spend, settled: Boolean(o.settled), pnl: o.pnl ?? null, ifWin: r2(contracts(o) - o.spend), ifLose: r2(-o.spend), status: o.status });
  return {
    entered: filled.length,
    completed: { n: done.length, wins: done.filter(o => o.pnl > 0).length, losses: done.filter(o => o.pnl <= 0).length, staked: sum(done, o => o.spend), pnl: sum(done, o => o.pnl) },
    today: { pnl: sum(done.filter(o => etDay(o.settledAt) === day), o => o.pnl), entered: filled.filter(o => etDay(o.ts) === day).length },
    open: { n: open.length + ext.length, external: ext.length, atRisk: r2(sum(open, o => o.spend) + sum(ext, e => e.exposure)), ifAllWin: r2(sum(open, o => contracts(o) - o.spend) + sum(ext, e => e.contracts - e.exposure)), ifAllLose: r2(sum(open, o => -o.spend) - sum(ext, e => e.exposure)),
      expected: !ext.length && open.every(o => Number.isFinite(o.estProb)) ? sum(open, o => o.estProb * contracts(o) - o.spend) : null },
    trades: [...extView.map(x => x), ...open.map(view), ...done.slice().sort((a, b) => b.settledAt - a.settledAt).slice(0, 20).map(view)],
  };
}

// ---- cash out: sell an open position back to the market ----
const validPx = x => typeof x === 'number' && Number.isFinite(x) && x > 0 && x < 1;
const contractsOf = o => (Number.isFinite(o.fills) && o.fills > 0 ? o.fills : 0);

// What the position would return if sold right now at the best bid, after the exit fee. Null when there is no usable bid.
export function cashOutValue(o, q) {
  const n = contractsOf(o);
  if (!n || !(o.spend > 0) || !q) return null;
  const bid = o.side === 'yes' ? q.yesBid : q.noBid;
  if (!validPx(bid)) return null;
  const proceeds = n * (bid - fee(bid));
  return { bid, proceeds: Math.round(proceeds * 100) / 100, ret: (proceeds - o.spend) / o.spend, pnl: Math.round((proceeds - o.spend) * 100) / 100 };
}

// V2 orders are YES-leg only: selling YES is "ask"; closing a NO holding means buying YES ("bid"). reduce_only means it can never open a new position.
// The limit sits 1c through the bid so a fill-or-cancel order still fills if the price ticks a little.
export function cashOutBody(o, q, clientOrderId, count) {
  const n = count > 0 ? Math.min(count, contractsOf(o)) : contractsOf(o);
  const yes = o.side === 'yes';
  const px = yes ? Math.max(0.01, Math.round((q.yesBid - 0.01) * 100) / 100) : Math.min(0.99, Math.round(((1 - q.noBid) + 0.01) * 100) / 100);
  return { ticker: o.ticker, side: yes ? 'ask' : 'bid', count: n.toFixed(2), price: px.toFixed(2), time_in_force: 'immediate_or_cancel',
    self_trade_prevention_type: 'taker_at_cross', reduce_only: true, client_order_id: clientOrderId };
}

// Book the result of a cash-out response onto the ledger. A partial fill splits the order: the sold part is settled, the rest stays open.
export function applyCashOut(l, o, json, now = Date.now(), auto = false) {
  const sold = Number(json?.fill_count);
  if (!Number.isFinite(sold) || sold <= 0) return { status: 'unfilled', sold: 0 };
  const n = contractsOf(o), part = Math.min(sold, n);
  const avg = Number(json.average_fill_price), feePer = Number(json.average_fee_paid ?? 0);
  const price = o.side === 'yes' ? avg : 1 - avg;
  const proceeds = Math.round(part * ((Number.isFinite(price) ? price : 0) - (Number.isFinite(feePer) ? feePer : 0)) * 100) / 100;
  const spendPart = Math.round(o.spend * (part / n) * 100) / 100;
  const pnl = Math.round((proceeds - spendPart) * 100) / 100;
  if (part >= n - 1e-6) {
    Object.assign(o, { settled: true, settledAt: now, result: 'cashed', pnl, cashOut: { ts: now, auto, proceeds, fills: part } });
    return { status: 'closed', sold: part, proceeds, pnl };
  }
  l.orders.push({ ...o, id: (o.id || 'x') + '-cash', fills: part, spend: spendPart, settled: true, settledAt: now, result: 'cashed', pnl, cashOut: { ts: now, auto, proceeds, fills: part } });
  o.fills = Math.round((n - part) * 100) / 100; o.spend = Math.round((o.spend - spendPart) * 100) / 100;
  return { status: 'partial', sold: part, proceeds, pnl };
}

// ---- automatic entry ----
// The largest order the limits allow right now, and which limit is the tightest.
export function capsFor(settings, risk, balance) {
  const caps = [['per-order limit', settings.perTrade], ['daily limit left', settings.daily - risk.spentToday], ['open exposure left', settings.maxOpen - risk.openExposure]];
  if (Number.isFinite(balance)) caps.push(['% of balance limit', balance * settings.maxPctBalance / 100]);
  caps.sort((a, b) => a[1] - b[1]);
  return { maxAmount: Math.max(0, Math.floor(caps[0][1] * 100) / 100), limitedBy: caps[0][0] };
}

// First pick the bot is willing to buy on its own: a single bet that clears the auto thresholds, on a market it has not touched in 24h.
export function autoCandidate(top, l, risk, now = Date.now()) {
  const s = l.settings;
  if (!s.enabled || !s.autoTrade || risk.blocked) return null;
  if ((risk.openCount ?? 0) >= (s.maxOpenBets ?? 10)) return null;
  const recent = new Set(l.orders.filter(o => now - o.ts < 24 * 3600e3 && o.status !== 'rejected').map(o => o.ticker));
  for (const c of top) {
    if (c.type !== 'single') continue;
    const t = c.legs[0].ticker;
    if (c.ev < s.autoMinEvPct / 100 || c.confidence < s.autoMinConf / 100) continue;
    if (risk.openTickers.has(t) || recent.has(t)) continue;
    return c;
  }
  return null;
}

// ---- resting entry orders: fills are read from the account's positions ----
export const heldOf = (positions, ticker, side) => positions.find(p => p.ticker === ticker && p.side === side) || { contracts: 0, exposure: 0 };
export const accountPositions = () => account.positions;

// Update resting orders from a positions snapshot. With finalize, orders past their expiry (or all of them) are closed out:
// filled contracts stay as an open bet, an order with no fills becomes 'unfilled'. Returns the orders that need cancelling at Kalshi.
export function restingUpdate(l, positions, now = Date.now(), { finalize = false } = {}) {
  const due = [];
  for (const o of l.orders.filter(x => x.status === 'resting')) {
    const h = heldOf(positions, o.ticker, o.side);
    const fills = Math.max(0, Math.round((h.contracts - (o.baseHeld || 0)) * 100) / 100);
    if (fills > (o.fills || 0)) {
      o.fills = Math.min(fills, o.count);
      const exposure = Math.max(0, h.exposure - (o.baseExposure || 0));
      o.spend = Math.round((exposure + o.fills * fee(o.limitCents / 100)) * 100) / 100; // exposure excludes fees: add the taker fee as a safe upper bound
    }
    const expired = now >= (o.expiresAt || 0);
    if (o.fills >= o.count - 0.001) { o.status = 'filled'; o.spend = o.spend || o.notional; continue; }
    if (expired && !finalize) due.push(o);
    if (expired && finalize) {
      if (o.fills > 0) o.status = 'partial';
      else { o.status = 'unfilled'; o.spend = 0; }
    }
  }
  return due;
}

// ---- sell targets: sell half near the top of the possible gain, then the rest at the best price or hold ----
// Progress runs from 0 (bought at cost) to 1 (bid at 99c, the most a position can be sold for).
export const TARGET_TOP = 0.99;
export function targetProgress(o, q) {
  const n = contractsOf(o);
  if (!n || !(o.spend > 0) || !q) return null;
  const bid = o.side === 'yes' ? q.yesBid : q.noBid;
  if (!validPx(bid)) return null;
  const cost = o.spend / n;
  if (cost >= TARGET_TOP) return null;
  return { bid, progress: (bid - cost) / (TARGET_TOP - cost) };
}
// What the sell-target rule wants done for one open position right now: { sell: contracts, step: 't1'|'t2' } or null.
export function targetAction(o, q, settings) {
  if (!settings.targetsOn || o.status === 'resting') return null;
  const t = targetProgress(o, q), n = contractsOf(o);
  if (!t || !n) return null;
  if (!o.t1Done) {
    if (t.progress >= 0.75) return { step: 't1', sell: n >= 2 ? Math.floor(n / 2) : n }; // a single contract cannot be split: sell it all
    return null;
  }
  if (settings.targetFinal === 'sell' && t.progress >= 1) return { step: 't2', sell: n };
  return null;
}
