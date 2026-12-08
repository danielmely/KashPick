// Real-order safeguards. Nothing here talks to Kalshi; it decides whether an order is allowed and what it looks like.
import fs from 'node:fs';
import path from 'node:path';
import { fee } from './scoring.js';

export const LIMITS = { perTradeHard: 100, dailyHard: 500, slip: 0.02, minCloseMin: 10 };
export const DEFAULTS = { enabled: false, perTrade: 5, daily: 20 };
const FILE = () => path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'live.json');

export function load() {
  let j = {};
  try { j = JSON.parse(fs.readFileSync(FILE(), 'utf8')); } catch { /* first run */ }
  return { settings: { ...DEFAULTS, ...(j.settings || {}) }, orders: j.orders || [] };
}
export function save(l) {
  fs.mkdirSync(path.dirname(FILE()), { recursive: true });
  fs.writeFileSync(FILE(), JSON.stringify(l), { mode: 0o600 });
}

const etDay = ts => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(ts));

// What counts against today's cap: what was actually spent, or the full amount if we cannot tell.
export const spentToday = (l, now = Date.now()) =>
  l.orders.filter(o => etDay(o.ts) === etDay(now)).reduce((s, o) => s + (o.spend ?? 0), 0);

export function validateSettings(inp, cur) {
  const out = { ...cur };
  if (typeof inp.enabled === 'boolean') out.enabled = inp.enabled;
  for (const [k, hard, label] of [['perTrade', LIMITS.perTradeHard, 'Per-trade limit'], ['daily', LIMITS.dailyHard, 'Daily limit']]) {
    if (inp[k] === undefined) continue;
    const v = Number(inp[k]);
    if (!Number.isFinite(v) || v < 1 || v > hard) return { error: `${label} must be between $1 and $${hard}` };
    out[k] = Math.round(v * 100) / 100;
  }
  if (out.perTrade > out.daily) return { error: 'Per-trade limit cannot be higher than the daily limit' };
  return { settings: out };
}

// Decide whether to place this order, using a FRESH quote and balance. Returns { ok, error } or { ok, order }.
export function planOrder({ pick, amount, quote, settings, spent, balance, now = Date.now() }) {
  if (!settings.enabled) return { ok: false, error: 'Real orders are switched off' };
  if (!pick || pick.type !== 'single' || pick.legs.length !== 1) return { ok: false, error: 'Only single bets can be placed for real. Two-leg locks stay paper-only.' };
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

  const limitCents = Math.ceil(askNow * 100 - 1e-9);
  const limit = limitCents / 100;
  const per = limit + fee(limit);
  if (pick.estProb - per <= 0) return { ok: false, error: 'The edge is gone at the current price' };

  const count = Math.floor(amount / per);
  if (count < 1) return { ok: false, error: `Need at least $${per.toFixed(2)} for one contract` };
  const notional = Math.round(count * per * 100) / 100;

  if (spent + notional > settings.daily + 1e-9) {
    return { ok: false, error: `Daily limit: $${spent.toFixed(2)} of $${settings.daily.toFixed(2)} already used today` };
  }
  if (balance !== undefined && notional > balance + 1e-9) return { ok: false, error: `Not enough Kalshi balance ($${balance.toFixed(2)})` };

  return { ok: true, order: { ticker: leg.ticker, side: leg.side, count, limitCents, notional } };
}

// Request body for POST /portfolio/orders. Immediate-or-cancel so nothing is left resting after we stop watching.
export function orderBody(o, clientOrderId) {
  return {
    ticker: o.ticker, side: o.side, action: 'buy', count: o.count, type: 'limit',
    [o.side === 'yes' ? 'yes_price' : 'no_price']: o.limitCents,
    time_in_force: 'immediate_or_cancel', client_order_id: clientOrderId,
  };
}

// Turn Kalshi's response into what we record. Spend is cents -> dollars when fills are reported.
export function summarizeResponse(json, o) {
  const ord = json?.order || {};
  const filled = Number(ord.fill_count);
  if (!Number.isFinite(filled)) return { status: 'submitted', fills: null, spend: o.notional, orderId: ord.order_id || null };
  const cents = Number(ord.taker_fill_cost ?? 0) + Number(ord.maker_fill_cost ?? 0) + Number(ord.taker_fees ?? 0) + Number(ord.maker_fees ?? 0);
  return { status: filled === 0 ? 'unfilled' : filled < o.count ? 'partial' : 'filled', fills: filled, spend: Math.round(cents) / 100, orderId: ord.order_id || null };
}
