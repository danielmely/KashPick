// Telegram alerts (send-only, so it can share a bot token with another app that long-polls it).
import fs from 'node:fs';
import path from 'node:path';

const BASE = () => process.env.TELEGRAM_API_BASE || 'https://api.telegram.org';
const FILE = () => path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'alerts.json');

export const validToken = t => /^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(String(t || '').trim());
export const validChat = c => /^(-?\d{5,}|@[A-Za-z0-9_]{4,})$/.test(String(c || '').trim());

export async function sendMessage(token, chatId, text, { fetchImpl = fetch } = {}) {
  try {
    const r = await fetchImpl(`${BASE()}/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: String(text).slice(0, 3500), disable_web_page_preview: true }),
      signal: AbortSignal.timeout(15000),
    });
    const j = await r.json().catch(() => ({}));
    if (j.ok) return { ok: true };
    return { ok: false, error: j.description ? String(j.description).slice(0, 120) : `HTTP ${r.status}` };
  } catch { return { ok: false, error: 'Could not reach Telegram' }; } // never echo the token
}

// Find the private chat that last messaged the bot (so the user only has to press Start and paste the token).
export async function discoverChatId(token, { fetchImpl = fetch } = {}) {
  try {
    const r = await fetchImpl(`${BASE()}/bot${token}/getUpdates?limit=50&allowed_updates=%5B%22message%22%5D`, { signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) return { ok: false, error: j.description ? String(j.description).slice(0, 120) : `HTTP ${r.status}` };
    const chats = (j.result || []).map(u => u.message?.chat).filter(c => c && c.type === 'private');
    const last = chats[chats.length - 1];
    if (!last) return { ok: false, error: 'none' };
    return { ok: true, chatId: String(last.id), name: last.first_name || last.username || '' };
  } catch { return { ok: false, error: 'Could not reach Telegram' }; }
}

export const keyOf = pick => pick.legs.map(l => `${l.ticker}:${l.side}`).join('|');

export function formatAlert(pick, { appUrl = '' } = {}) {
  const legs = pick.legs.map(l => `${l.side.toUpperCase()} @ ${(l.price * 100).toFixed(0)}c — ${l.title} — ${l.subtitle}`).join('\n');
  return [
    `🎯 KashPick: ${pick.type === 'pair' ? 'two-leg lock' : 'good bet'} (+${(pick.ev * 100).toFixed(1)}% net after fees)`,
    legs,
    pick.reason,
    appUrl ? `Open: ${appUrl}` : '',
  ].filter(Boolean).join('\n');
}

export const DEFAULTS = { enabled: true, minEv: 0.04 };
const HOUR = 3600e3;
const COOLDOWN = 15 * 60e3, SAME_PICK = 6 * HOUR, DAILY_CAP = 12;

export function shouldAlert(pick, now, st, cfg = DEFAULTS) {
  if (!cfg.enabled || !pick) return false;
  if (!(pick.type === 'pair' || pick.ev >= cfg.minEv)) return false;
  const k = keyOf(pick);
  if (st.sent?.[k] && now - st.sent[k] < SAME_PICK) return false;
  if (now - (st.lastAt || 0) < COOLDOWN) return false;
  const day = new Date(now).toISOString().slice(0, 10);
  if (st.day === day && (st.n || 0) >= DAILY_CAP) return false;
  return true;
}

export function markSent(st, key, now) {
  const day = new Date(now).toISOString().slice(0, 10);
  st.sent = Object.fromEntries(Object.entries(st.sent || {}).filter(([, t]) => now - t < 24 * HOUR));
  st.sent[key] = now;
  st.lastAt = now;
  st.n = st.day === day ? (st.n || 0) + 1 : 1;
  st.day = day;
}

export function loadAlerts() {
  let j = {};
  try { j = JSON.parse(fs.readFileSync(FILE(), 'utf8')); } catch { /* first run */ }
  return { settings: { ...DEFAULTS, ...(j.settings || {}) }, state: j.state || {} };
}
export function saveAlerts(a) {
  fs.mkdirSync(path.dirname(FILE()), { recursive: true });
  fs.writeFileSync(FILE(), JSON.stringify(a));
}
