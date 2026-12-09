// Best-bet filters: what counts as a bet worth showing. Saved on the server and applied to the shared scoring CFG,
// so the live best bet, the runner-ups, auto-trading and the backtester all use the same rules.
import fs from 'node:fs';
import path from 'node:path';
import { CFG } from './scoring.js';

const FILE = () => path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'filters.json');

export const DEFAULTS = { useLearned: false, minEvPct: 2, minProbPct: 0, minWinPct: 0, minConfPct: 0, minPriceC: 3, maxPriceC: 97, maxHours: 48, maxSpreadC: 6, minVolume: 100, allowPairs: true };

// key, min, max, label
const FIELDS = [
  ['minEvPct', 0, 50, 'Minimum expected profit'],
  ['minProbPct', 0, 95, 'Minimum chance to win'],
  ['minWinPct', 0, 500, 'Minimum profit if it wins'],
  ['minConfPct', 0, 100, 'Minimum confidence'],
  ['minPriceC', 1, 50, 'Lowest price'],
  ['maxPriceC', 50, 99, 'Highest price'],
  ['maxHours', 1, 48, 'Time until it closes'],
  ['maxSpreadC', 1, 20, 'Widest bid/ask gap'],
  ['minVolume', 0, 100000, 'Minimum 24h trading'],
];

export function validate(inp, cur = DEFAULTS) {
  const out = { ...DEFAULTS, ...cur };
  for (const [k, min, max, label] of FIELDS) {
    if (inp[k] === undefined) continue;
    const v = Number(inp[k]);
    if (!Number.isFinite(v) || v < min || v > max) return { error: `${label} must be between ${min} and ${max}` };
    out[k] = v;
  }
  if (typeof inp.allowPairs === 'boolean') out.allowPairs = inp.allowPairs;
  if (typeof inp.useLearned === 'boolean') out.useLearned = inp.useLearned;
  if (out.minPriceC >= out.maxPriceC) return { error: 'Lowest price must be below the highest price' };
  return { settings: out };
}

export function apply(f, cfg = CFG) {
  Object.assign(cfg, {
    minEv: f.minEvPct / 100, minProb: f.minProbPct / 100, minWinPct: f.minWinPct / 100, minConf: f.minConfPct / 100, minAsk: f.minPriceC / 100, maxAsk: f.maxPriceC / 100,
    learned: f.useLearned ? loadModel() : null, maxCloseHours: f.maxHours, maxSpread: f.maxSpreadC / 100, minVolume24: f.minVolume, allowPairs: f.allowPairs,
  });
}

export function load() {
  try { return validate(JSON.parse(fs.readFileSync(FILE(), 'utf8')), DEFAULTS).settings || { ...DEFAULTS }; } catch { return { ...DEFAULTS }; }
}
export function save(f) { fs.mkdirSync(path.dirname(FILE()), { recursive: true }); fs.writeFileSync(FILE(), JSON.stringify(f, null, 2)); }

const MODEL = () => path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'model.json');
export function loadModel() { try { const m = JSON.parse(fs.readFileSync(MODEL(), 'utf8')); return Array.isArray(m.w) && m.w.length === 9 ? m : null; } catch { return null; } }
export function saveModel(m) { fs.mkdirSync(path.dirname(MODEL()), { recursive: true }); fs.writeFileSync(MODEL(), JSON.stringify(m)); }
