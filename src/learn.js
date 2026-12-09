// A learned fair-probability model. It starts out equal to the market price and learns, from settled markets, where prices are
// systematically off (by price level, time to close, spread, trading volume, open interest and recent momentum).
// Plain logistic regression, trained by gradient descent and pulled toward "price = probability" so it only moves when the data says so.
const H = 3600e3;
export const FEATURES = ['bias', 'logit(mid)', 'spread', 'ln(hours left)', 'ln(volume)', 'ln(open interest)', 'momentum 3h', 'momentum 12h', 'logit x hours'];
const PRIOR = [0, 1, 0, 0, 0, 0, 0, 0, 0];

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const logit = p => { p = clamp(p, 0.01, 0.99); return Math.log(p / (1 - p)); };
const sigmoid = z => 1 / (1 + Math.exp(-z));

export function features(m, now) {
  const mid = (m.yesBid + m.yesAsk) / 2, hrs = Math.max(0.1, (m.closeTs - now) / H), lg = logit(mid), lh = Math.log1p(hrs);
  return [1, lg, (m.yesAsk - m.yesBid) * 10, lh, Math.log1p(m.vol24 || 0) / 5, Math.log1p(m.oi || 0) / 5, (m.mom3 || 0) * 5, (m.mom12 || 0) * 5, lg * lh / 4];
}

export const predict = (model, m, now) => sigmoid(features(m, now).reduce((a, x, i) => a + x * model.w[i], 0));

// rows: [{x, y}]. l2 pulls the weights toward PRIOR; more data overrides it.
export function train(rows, { epochs = 400, lr = 0.05, l2 = 2 } = {}) {
  const d = PRIOR.length, w = PRIOR.slice(), m1 = new Array(d).fill(0), m2 = new Array(d).fill(0), n = rows.length || 1;
  for (let e = 1; e <= epochs; e++) {
    const g = new Array(d).fill(0);
    for (const r of rows) { let z = 0; for (let i = 0; i < d; i++) z += r.x[i] * w[i]; const err = sigmoid(z) - r.y; for (let i = 0; i < d; i++) g[i] += err * r.x[i]; }
    for (let i = 0; i < d; i++) {
      const gi = g[i] / n + (l2 / n) * (w[i] - PRIOR[i]);
      m1[i] = 0.9 * m1[i] + 0.1 * gi; m2[i] = 0.999 * m2[i] + 0.001 * gi * gi;
      w[i] -= lr * (m1[i] / (1 - 0.9 ** e)) / (Math.sqrt(m2[i] / (1 - 0.999 ** e)) + 1e-8);
    }
  }
  return { w, trainedOn: rows.length, at: Date.now() };
}

export function logLoss(ps, ys) {
  let s = 0; for (let i = 0; i < ps.length; i++) { const p = clamp(ps[i], 0.001, 0.999); s -= ys[i] ? Math.log(p) : Math.log(1 - p); }
  return s / (ps.length || 1);
}

// State of one market as it looked at time t, from its hourly candles (or null when there is no fresh, sane quote).
export function marketAt(entry, t, staleMs = 2 * H) {
  const { meta, candles } = entry;
  if (!meta.closeTs || meta.closeTs <= t) return null;
  let last = null, vol24 = 0, p3 = null, p12 = null;
  for (const c of candles) {
    if (c.ts > t) break;
    last = c; if (c.ts > t - 24 * H) vol24 += c.vol || 0;
    if (c.ts <= t - 3 * H) p3 = (c.yesBid + c.yesAsk) / 2;
    if (c.ts <= t - 12 * H) p12 = (c.yesBid + c.yesAsk) / 2;
  }
  if (!last || t - last.ts > staleMs || !(last.yesBid > 0) || !(last.yesAsk < 1) || last.yesAsk < last.yesBid || last.yesAsk - last.yesBid > 0.1) return null;
  const mid = (last.yesBid + last.yesAsk) / 2;
  return { ticker: meta.ticker, yesBid: last.yesBid, yesAsk: last.yesAsk, closeTs: meta.closeTs, vol24, oi: last.oi || 0, mom3: p3 == null ? 0 : mid - p3, mom12: p12 == null ? 0 : mid - p12 };
}

const SNAP_HOURS = [2, 6, 12, 18, 24, 30, 36, 42, 48];
export function buildRows(entries) {
  const rows = [];
  for (const e of entries) {
    if (e.meta.result !== 'yes' && e.meta.result !== 'no') continue;
    for (const h of SNAP_HOURS) { const m = marketAt(e, e.meta.closeTs - h * H); if (m) rows.push({ x: features(m, m.closeTs - h * H), y: e.meta.result === 'yes' ? 1 : 0, mid: (m.yesBid + m.yesAsk) / 2 }); }
  }
  return rows;
}

// Honest test: markets are ordered by close time; each period is predicted by a model trained only on earlier periods.
export function walkForward(sample, { folds = 5, maxRows = 60000 } = {}) {
  const ms = sample.filter(e => e.meta.closeTs && (e.meta.result === 'yes' || e.meta.result === 'no')).sort((a, b) => a.meta.closeTs - b.meta.closeTs);
  const per = Math.floor(ms.length / (folds + 1));
  if (per < 20) return null;
  const out = [];
  for (let f = 1; f <= folds; f++) {
    const trainSet = ms.slice(0, f * per), test = ms.slice(f * per, f === folds ? ms.length : (f + 1) * per);
    let rows = buildRows(trainSet); if (rows.length > maxRows) rows = rows.filter((_, i) => i % Math.ceil(rows.length / maxRows) === 0);
    const model = train(rows), tr = buildRows(test);
    if (!tr.length) continue;
    const ys = tr.map(r => r.y);
    out.push({ fold: f, trainEndTs: trainSet[trainSet.length - 1].meta.closeTs, testStartTs: test[0].meta.closeTs, startTs: test[0].meta.closeTs - 48 * H, endTs: test[test.length - 1].meta.closeTs, model, test: tr.length, llMarket: logLoss(tr.map(r => r.mid), ys), llModel: logLoss(tr.map(r => sigmoid(r.x.reduce((a, v, i) => a + v * model.w[i], 0))), ys) });
  }
  return out;
}
