// Kalshi authenticated requests: RSA-PSS/SHA-256 (RSA keys) or Ed25519 signatures over
// timestamp + METHOD + path (full path from root, no query string).
import crypto from 'node:crypto';

export const AUTH_BASE = process.env.KALSHI_AUTH_BASE || 'https://external-api.kalshi.com/trade-api/v2';

// Accepts PEM pasted in any common shape: multi-line, single-line, literal "\n" escapes,
// PKCS#1 ("RSA PRIVATE KEY") or PKCS#8 ("PRIVATE KEY").
export function parsePrivateKey(text) {
  const raw = String(text || '').trim().replace(/\\n/g, '\n');
  const m = /-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/.exec(raw);
  if (!m || !/PRIVATE KEY/.test(m[1])) throw new Error('That does not look like a PEM private key');
  const body = m[2].replace(/\s+/g, '');
  if (!body) throw new Error('The private key is empty');
  const pem = `-----BEGIN ${m[1]}-----\n${body.match(/.{1,64}/g).join('\n')}\n-----END ${m[1]}-----\n`;
  try { return crypto.createPrivateKey(pem); }
  catch { throw new Error('That private key could not be read'); }
}

export function signRequest(key, timestamp, method, path) {
  const msg = Buffer.from(`${timestamp}${method}${path.split('?')[0]}`);
  if (key.asymmetricKeyType === 'ed25519') return crypto.sign(null, msg, key).toString('base64');
  return crypto.sign('sha256', msg, {
    key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
  }).toString('base64');
}

export async function authedGet(keyId, key, path, { base = AUTH_BASE, fetchImpl = fetch } = {}) {
  const url = new URL(base + path);
  const timestamp = String(Date.now());
  const res = await fetchImpl(url, {
    headers: {
      accept: 'application/json',
      'KALSHI-ACCESS-KEY': keyId,
      'KALSHI-ACCESS-TIMESTAMP': timestamp,
      'KALSHI-ACCESS-SIGNATURE': signRequest(key, timestamp, 'GET', url.pathname),
    },
  });
  if (!res.ok) {
    let code = '';
    try { const j = await res.json(); code = j?.error?.code || j?.code || j?.message || ''; } catch { /* no body */ }
    throw new Error(`HTTP ${res.status}${code ? ` (${String(code).slice(0, 80)})` : ''}`);
  }
  return res.json();
}

export async function getBalance(keyId, key, opts) {
  const j = await authedGet(keyId, key, '/portfolio/balance', opts);
  return { balance: Number(j.balance) / 100, portfolioValue: Number(j.portfolio_value ?? 0) / 100 };
}
