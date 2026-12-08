// Paper-trading ledger (JSON file). No real money, no orders.
import fs from 'node:fs';
import path from 'node:path';

const DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const FILE = path.join(DIR, 'paper.json');
export const START_BANKROLL = Number(process.env.PAPER_BANKROLL || 1000);
const MIN_GAP_MS = 30 * 60 * 1000;
const MAX_OPEN = 10;

export function load() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); }
  catch { return { bankroll: START_BANKROLL, positions: [], lastLogAt: 0 }; }
}
function save(l) {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(l, null, 2));
}

export function cash(l) {
  const realized = l.positions.filter(p => p.status !== 'open').reduce((s, p) => s + p.pnl, 0);
  const openCost = l.positions.filter(p => p.status === 'open').reduce((s, p) => s + p.cost, 0);
  return l.bankroll + realized - openCost;
}

export function autoLog(pick, now = Date.now(), ledger = load()) {
  if (!pick) return ledger;
  const open = ledger.positions.filter(p => p.status === 'open');
  if (open.length >= MAX_OPEN) return ledger;
  if (now - ledger.lastLogAt < MIN_GAP_MS) return ledger;
  if (pick.legs.some(g => open.some(p => p.ticker === g.ticker))) return ledger;

  const perContract = pick.legs.reduce((s, g) => s + g.price + g.fee, 0);
  const stake = Math.max(0, cash(ledger)) * pick.stakeFrac;
  const contracts = Math.floor(stake / perContract);
  if (contracts < 1) return ledger;

  openPositions(ledger, pick, contracts, now, false);
  ledger.lastLogAt = now;
  save(ledger);
  return ledger;
}

function openPositions(ledger, pick, contracts, now, manual) {
  const group = `${now}`;
  for (const g of pick.legs) {
    ledger.positions.push({
      id: `${group}-${g.ticker}-${g.side}`, group, type: pick.type, ticker: g.ticker,
      label: `${g.title} — ${g.subtitle}`, side: g.side, entry: g.price, fee: g.fee,
      contracts, cost: contracts * (g.price + g.fee), openedAt: now, closeTs: pick.closeTs,
      signals: pick.signals, estProb: pick.estProb, status: 'open', pnl: 0, manual,
    });
  }
}

// Manual "Take Trade" with a user-chosen dollar amount (still paper money).
export function takeTrade(pick, amount, now = Date.now(), ledger = load()) {
  if (!pick) return { ok: false, error: 'No pick to take' };
  if (!Number.isFinite(amount) || amount < 1) return { ok: false, error: 'Enter at least $1' };
  if (amount > cash(ledger) + 1e-9) return { ok: false, error: `Only $${cash(ledger).toFixed(2)} paper cash available` };
  const open = ledger.positions.filter(p => p.status === 'open');
  if (pick.legs.some(g => open.some(p => p.ticker === g.ticker && p.side === g.side))) {
    return { ok: false, error: 'You already hold this trade' };
  }
  const perContract = pick.legs.reduce((s, g) => s + g.price + g.fee, 0);
  const contracts = Math.floor(amount / perContract);
  if (contracts < 1) return { ok: false, error: `Need at least $${perContract.toFixed(2)} for one contract` };
  openPositions(ledger, pick, contracts, now, true);
  save(ledger);
  return { ok: true, contracts, cost: contracts * perContract };
}

export async function settleOpen(fetchMarket, ledger = load(), now = Date.now()) {
  let changed = false;
  for (const p of ledger.positions) {
    if (p.status !== 'open' || !p.closeTs || now < p.closeTs) continue;
    let m;
    try { m = await fetchMarket(p.ticker); } catch { continue; }
    if (!['settled', 'finalized'].includes(m.status) || !['yes', 'no'].includes(m.result)) continue;
    const won = m.result === p.side;
    p.status = won ? 'won' : 'lost';
    p.pnl = (won ? p.contracts : 0) - p.cost;
    p.settledAt = now;
    changed = true;
  }
  if (changed) save(ledger);
  return ledger;
}

export function stats(ledger = load()) {
  const done = ledger.positions.filter(p => p.status !== 'open');
  const won = done.filter(p => p.status === 'won').length;
  const pnl = done.reduce((s, p) => s + p.pnl, 0);
  const risked = done.reduce((s, p) => s + p.cost, 0);
  return {
    bankroll: Number((ledger.bankroll + pnl).toFixed(2)),
    cash: Number(cash(ledger).toFixed(2)),
    trades: done.length,
    open: ledger.positions.filter(p => p.status === 'open').length,
    winRate: done.length ? won / done.length : null,
    pnl: Number(pnl.toFixed(2)),
    roi: risked ? pnl / risked : null,
  };
}
