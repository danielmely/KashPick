import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchOpenMarkets, fetchMarket, debugSamples, scanInfo } from './kalshi.js';
import { scoreMarkets } from './scoring.js';
import * as paper from './paper.js';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const SCAN_MS = Number(process.env.SCAN_SECONDS || 120) * 1000;
const MOCK = process.env.MOCK === '1';

const state = { lastScanAt: null, scanned: 0, eligible: 0, rejected: {}, pick: null, top: [], error: null };

async function loadMarkets() {
  if (!MOCK) return fetchOpenMarkets();
  const fx = JSON.parse(fs.readFileSync(path.join(__dir, '..', 'test', 'fixtures.json'), 'utf8'));
  const base = Date.now();
  return fx.markets.map(m => ({ ...m, closeTs: base + m.closeInMin * 60000 }));
}

async function scan() {
  try {
    const markets = await loadMarkets();
    const res = scoreMarkets(markets, Date.now());
    Object.assign(state, { lastScanAt: Date.now(), scanned: res.scanned, eligible: res.eligible, rejected: res.rejected, pick: res.pick, top: res.top, error: null });
    let ledger = paper.autoLog(res.pick);
    if (!MOCK) await paper.settleOpen(fetchMarket, ledger);
  } catch (e) {
    state.error = e.message;
    console.error('scan failed:', e.message);
  }
}

const json = (res, obj) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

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
  if (url.pathname === '/api/take' && req.method === 'POST') {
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
  if (url.pathname === '/api/state') return json(res, { ...state, mock: MOCK, paper: paper.stats(), positions: paper.load().positions.slice(-25).reverse() });
  if (url.pathname === '/api/debug') return json(res, { ...debugSamples, scanInfo });
  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(fs.readFileSync(path.join(__dir, '..', 'public', 'index.html')));
  }
  res.writeHead(404); res.end('not found');
}).listen(PORT, () => console.log(`KashPick on :${PORT}${MOCK ? ' (mock data)' : ''}`));

scan();
setInterval(scan, SCAN_MS);
