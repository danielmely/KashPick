// Forward test: every new best bet the scanner shows is logged at the price it showed, with a flat stake,
// then settled when the market resolves. No money moves. This is the honest record of how the picks do.
import fs from 'node:fs';
import path from 'node:path';

const DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const FILE = path.join(DIR, 'forward.json');
export const STAKE = 10;
const MAX_ENTRIES = 5000, VOID_AFTER_MS = 30 * 86400e3, ENOUGH = 30;

export function load(file = FILE) {
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(j.entries) ? j : { entries: [] }; }
  catch { return { entries: [] }; }
}
function save(l, file = FILE) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(l)); }

const keyOf = legs => legs.map(l => `${l.ticker}:${l.side}`).sort().join('|');
export const groupOf = pick => pick.type === 'pair' ? ((pick.signals || []).includes('set-lock') ? 'set' : 'lock') : (pick.signals || []).includes('ladder') ? 'ladder' : 'calibration';

export function record(pick, now = Date.now(), { file = FILE, stake = STAKE } = {}) {
  if (!pick || !pick.legs?.length) return null;
  const l = load(file), key = keyOf(pick.legs);
  if (l.entries.some(e => e.key === key)) return null; // each distinct bet is logged once
  const per = pick.legs.reduce((a, g) => a + g.price + g.fee, 0), n = Math.floor(stake / per);
  if (n < 1) return null;
  const e = {
    id: `${now}-${key}`.slice(0, 120), key, ts: now, type: pick.type, group: groupOf(pick),
    label: pick.legs.map(g => `${g.side.toUpperCase()} ${g.subtitle || g.title || g.ticker}`).join(' + '),
    legs: pick.legs.map(g => ({ ticker: g.ticker, side: g.side, price: g.price, fee: g.fee })),
    per, n, cost: n * per, ev: pick.ev, estProb: pick.type === 'pair' ? 1 : pick.estProb, confidence: pick.confidence,
    closeTs: pick.closeTs, status: 'open', pnl: 0,
  };
  l.entries.push(e);
  if (l.entries.length > MAX_ENTRIES) l.entries.splice(0, l.entries.length - MAX_ENTRIES);
  save(l, file);
  return e;
}

export async function settle(fetchMarket, now = Date.now(), { file = FILE } = {}) {
  const l = load(file);
  let changed = false;
  for (const e of l.entries) {
    if (e.status !== 'open' || !e.closeTs || now < e.closeTs) continue;
    if (now - e.closeTs > VOID_AFTER_MS) { e.status = 'void'; changed = true; continue; }
    const results = [];
    for (const g of e.legs) {
      try { const m = await fetchMarket(g.ticker); results.push(['settled', 'finalized'].includes(m.status) && ['yes', 'no'].includes(m.result) ? m.result : null); }
      catch { results.push(null); }
    }
    if (results.some(r => r === null)) continue;
    const wonLegs = e.legs.filter((g, i) => results[i] === g.side).length;
    e.pnl = e.n * wonLegs - e.cost;
    e.status = e.pnl > 0 ? 'won' : 'lost';
    e.settledAt = now; changed = true;
  }
  if (changed) save(l, file);
  return l;
}

const sum = (a, f) => a.reduce((s, x) => s + f(x), 0);
function agg(rows) {
  const done = rows.filter(e => e.status === 'won' || e.status === 'lost');
  const staked = sum(done, e => e.cost), pnl = sum(done, e => e.pnl), wins = done.filter(e => e.status === 'won').length;
  const singles = done.filter(e => e.type !== 'pair');
  return {
    settled: done.length, open: rows.filter(e => e.status === 'open').length, wins,
    winRate: done.length ? wins / done.length : null,
    expectedWinRate: singles.length ? sum(singles, e => e.estProb) / singles.length : null, // what the bot thought, for comparison
    pnl: Math.round(pnl * 100) / 100, staked: Math.round(staked * 100) / 100, roi: staked ? pnl / staked : null,
  };
}

export function stats(l = load()) {
  const rows = l.entries;
  const bucket = e => e.ev >= 0.05 ? '5%+' : e.ev >= 0.03 ? '3-5%' : '2-3%';
  const by = f => { const o = {}; for (const e of rows) (o[f(e)] ||= []).push(e); return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, agg(v)])); };
  const all = agg(rows);
  return { ...all, logged: rows.length, enough: all.settled >= ENOUGH, needed: ENOUGH, byGroup: by(e => e.group), byEdge: by(bucket),
    recent: rows.slice(-12).reverse().map(({ ts, label, group, status, pnl, ev, per }) => ({ ts, label, group, status, pnl, ev, per })) };
}
