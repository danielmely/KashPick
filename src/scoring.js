import { predict as predictLearned } from './learn.js';
// Scoring engine: finds the single best bet across all open markets.
//
// Signals (each is an *estimate*, not a guarantee):
//   1. ladder-arb  : two strikes of the same ladder priced inconsistently -> locked-in profit (confidence 1.0)
//   2. ladder      : a strike priced off the curve its neighbours imply (confidence +0.2)
//   3. calibration : favorite-longshot prior (longshots overpriced, favorites underpriced) (base confidence 0.4)
// Everything is net of Kalshi's taker fee: 0.07 * P * (1 - P) per contract.

export const CFG = {
  feeRate: 0.07,
  maxSpread: 0.06,
  minAsk: 0.03,
  maxAsk: 0.97,
  minEv: 0.02,          // minimum net return on cost to call it a bet
  minVolume24: 100,
  minOpenInterest: 500,
  minCloseMin: 10,
  maxCloseHours: 48,
  kellyFraction: 0.25,
  maxStakeFrac: 0.05,
  minProb: 0,           // minimum estimated chance the bet wins (0-1)
  minWinPct: 0,         // minimum profit if the bet wins, as a fraction of cost (0 = no limit)
  minConf: 0,           // minimum confidence (0-1)
  allowPairs: true,
  learned: null,        // a trained model from learn.js, or null for the built-in calibration     // allow two-leg locks as the best bet
};

export const fee = (p, rate = CFG.feeRate) => rate * p * (1 - p);
export const calAdj = p => 0.06 * (p - 0.5) * Math.abs(2 * p - 1);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const valid = x => typeof x === 'number' && Number.isFinite(x) && x > 0 && x < 1;

export function rejectReason(m, now) {
  if (!valid(m.yesBid) || !valid(m.yesAsk) || !valid(m.noAsk)) return 'noQuote';
  if (m.yesAsk - m.yesBid > CFG.maxSpread) return 'wideSpread';
  if (!m.closeTs) return 'noCloseTime';
  const mins = (m.closeTs - now) / 60000;
  if (mins < CFG.minCloseMin) return 'closingSoon';
  if (mins > CFG.maxCloseHours * 60) return 'closesTooFar';
  if (m.vol24 < CFG.minVolume24 && m.oi < CFG.minOpenInterest) return 'illiquid';
  return null;
}
const eligible = (m, now) => rejectReason(m, now) === null;

const mid = m => (m.yesBid + m.yesAsk) / 2;

// Group threshold-ladder markets ("$46,800 or above") by event.
function buildLadders(markets) {
  const byEvent = new Map();
  for (const m of markets) {
    const t = /-T(-?\d+(?:\.\d+)?)$/.exec(m.ticker);
    if (!t) continue;
    const dir = /\b(above|at least|more than|over)\b/i.test(m.subtitle) ? 'down'
      : /\b(below|under|less than)\b/i.test(m.subtitle) ? 'up' : null;
    if (!dir) continue;
    const key = `${m.eventTicker}|${dir}`;
    if (!byEvent.has(key)) byEvent.set(key, { dir, rungs: [] });
    byEvent.get(key).rungs.push({ strike: Number(t[1]), m });
  }
  const ladders = [];
  for (const l of byEvent.values()) {
    if (l.rungs.length < 3) continue;
    l.rungs.sort((a, b) => a.strike - b.strike);
    ladders.push(l);
  }
  return ladders;
}

function ladderShifts(ladders, now) {
  const shifts = new Map();
  for (const { rungs } of ladders) {
    for (let i = 1; i < rungs.length - 1; i++) {
      const [a, b, c] = [rungs[i - 1], rungs[i], rungs[i + 1]];
      if (![a, b, c].every(r => eligible(r.m, now))) continue;
      const [ma, mb, mc] = [mid(a.m), mid(b.m), mid(c.m)];
      if (![ma, mb, mc].every(x => x >= 0.08 && x <= 0.92)) continue;
      const t = (b.strike - a.strike) / (c.strike - a.strike);
      const interp = ma + t * (mc - ma);
      const gap = interp - mb;
      if (Math.abs(gap) < 0.02) continue;
      shifts.set(b.m.ticker, clamp(0.5 * gap, -0.05, 0.05));
    }
  }
  return shifts;
}

function legOf(m, side) {
  const price = side === 'yes' ? m.yesAsk : m.noAsk;
  return { ticker: m.ticker, title: m.title, subtitle: m.subtitle, side, price, fee: fee(price) };
}

function fmtClose(closeTs, now) {
  const mins = Math.round((closeTs - now) / 60000);
  return mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
}

function arbCandidates(ladders, now) {
  const out = [];
  for (const { dir, rungs } of ladders) {
    for (let i = 0; i < rungs.length - 1; i++) {
      const lo = rungs[i].m, hi = rungs[i + 1].m;
      if (!eligible(lo, now) || !eligible(hi, now)) continue;
      // The market that must be at least as likely as the other:
      const big = dir === 'down' ? lo : hi;
      const small = dir === 'down' ? hi : lo;
      const legs = [legOf(big, 'yes'), legOf(small, 'no')];
      const cost = legs[0].price + legs[1].price + legs[0].fee + legs[1].fee;
      const ev = (1 - cost) / cost; // payout is at least $1 whichever way it settles
      if (ev < CFG.minEv) continue;
      out.push({
        type: 'pair', legs, estProb: 1, mid: null, ev, confidence: 1, score: ev,
        stakeFrac: CFG.maxStakeFrac, closeTs: Math.min(lo.closeTs, hi.closeTs),
        signals: ['ladder-arb'],
        reason: `Two-leg lock: buy YES "${big.subtitle}" @ ${(legs[0].price * 100).toFixed(0)}c and NO "${small.subtitle}" @ ${(legs[1].price * 100).toFixed(0)}c. ` +
          `Pays at least $1 either way for ${(cost * 100).toFixed(1)}c all-in (fees included).`,
      });
    }
  }
  return out;
}

// At most one market of a mutually exclusive event can resolve YES, so buying NO on all of them pays at least N-1 dollars.
// Any subset still works (a missing market can only be the one YES, which the subset then misses).
function setCandidates(markets, now) {
  const byEvent = new Map();
  for (const m of markets) if (m.mutuallyExclusive && m.eventTicker && eligible(m, now)) { if (!byEvent.has(m.eventTicker)) byEvent.set(m.eventTicker, []); byEvent.get(m.eventTicker).push(m); }
  const out = [];
  for (const group of byEvent.values()) {
    const legs = group.map(m => legOf(m, 'no')).filter(l => l.price >= 0.01 && l.price <= 0.99 && 1 - l.price - l.fee > 0); // each leg must add more payout ($1) than it costs
    if (legs.length < 3) continue; // two-market events are covered by the ladder pairs
    const cost = legs.reduce((a, l) => a + l.price + l.fee, 0), payout = legs.length - 1;
    const ev = (payout - cost) / cost;
    if (ev < CFG.minEv) continue;
    out.push({
      type: 'pair', payout, legs, estProb: 1, mid: null, ev, confidence: 1, score: ev, stakeFrac: CFG.maxStakeFrac,
      closeTs: Math.min(...group.map(m => m.closeTs)), signals: ['set-lock'],
      reason: `${legs.length}-leg lock: only one of these can win, so buying NO on all ${legs.length} pays at least $${payout} for $${cost.toFixed(2)} all-in (fees included).`,
    });
  }
  return out;
}

export function scoreMarkets(markets, now = Date.now()) {
  const rejected = {};
  const ok = markets.filter(m => {
    const r = rejectReason(m, now);
    if (r) rejected[r] = (rejected[r] || 0) + 1;
    return !r;
  });
  const ladders = buildLadders(markets);
  const shifts = ladderShifts(ladders, now);
  const cands = CFG.allowPairs ? [...arbCandidates(ladders, now), ...setCandidates(markets, now)] : [];

  for (const m of ok) {
    const md = mid(m);
    const cal = CFG.learned ? clamp(predictLearned(CFG.learned, m, now) - md, -0.1, 0.1) : calAdj(md); // learned model: price-level/time/volume/momentum effects, capped at 10 points
    const lad = shifts.get(m.ticker) || 0;
    const fairYes = clamp(md + cal + lad, 0.01, 0.99);
    const confidence = (CFG.learned ? 0.5 : 0.4) + (lad ? 0.2 : 0);
    if (confidence < CFG.minConf) continue;
    for (const side of ['yes', 'no']) {
      const leg = legOf(m, side);
      if (leg.price < CFG.minAsk || leg.price > CFG.maxAsk) continue;
      const q = side === 'yes' ? fairYes : 1 - fairYes;
      const cost = leg.price + leg.fee;
      const edge = q - cost;
      const ev = edge / cost;
      if (ev < CFG.minEv) continue;
      if (q < CFG.minProb) continue;
      if (CFG.minWinPct && (1 - cost) / cost < CFG.minWinPct) continue;
      const kelly = edge / (1 - cost);
      const signals = [CFG.learned ? 'learned' : 'calibration'].concat(lad ? ['ladder'] : []);
      const mSide = side === 'yes' ? md : 1 - md;
      const parts = [`${CFG.learned ? 'learned' : 'calibration'} ${((side === 'yes' ? cal : -cal) * 100).toFixed(1)}pt`];
      if (lad) parts.push(`ladder ${((side === 'yes' ? lad : -lad) * 100).toFixed(1)}pt`);
      cands.push({
        type: 'single', legs: [leg], estProb: q, mid: mSide, ev, confidence,
        score: confidence * ev,
        stakeFrac: clamp(CFG.kellyFraction * kelly * confidence, 0, CFG.maxStakeFrac),
        closeTs: m.closeTs, signals,
        reason: `Buy ${side.toUpperCase()} @ ${(leg.price * 100).toFixed(0)}c. Est. ${(q * 100).toFixed(1)}% vs market ${(mSide * 100).toFixed(1)}% ` +
          `(${parts.join(', ')}). Fee ${(leg.fee * 100).toFixed(1)}c. Closes in ${fmtClose(m.closeTs, now)}.`,
        liquidity: m.vol24,
      });
    }
  }

  cands.sort((a, b) => b.score - a.score || (b.liquidity || 0) - (a.liquidity || 0));
  return {
    scanned: markets.length,
    eligible: ok.length,
    rejected,
    pick: cands[0] || null, // null means: no bet clears the bar right now
    top: cands.slice(0, 6),
  };
}
