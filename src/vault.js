// Encrypted-at-rest storage for the Kalshi key. AES-256-GCM, key derived from the app passcode (scrypt).
// The private key is never returned to the browser and never logged.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const dir = () => process.env.DATA_DIR || path.join(process.cwd(), 'data');
const file = (name = 'kalshi') => path.join(dir(), `${name}.enc`);
const derive = (passcode, salt) => crypto.scryptSync(passcode, salt, 32);

export function meta(name = 'kalshi') {
  try { const j = JSON.parse(fs.readFileSync(file(name), 'utf8')); return { connected: true, keyHint: j.hint }; }
  catch { return { connected: false, keyHint: null }; }
}

export function save(passcode, data, name = 'kalshi', hint = data.keyId ? data.keyId.slice(-4) : '') {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', derive(passcode, salt), iv);
  const enc = Buffer.concat([c.update(JSON.stringify(data), 'utf8'), c.final()]);
  fs.mkdirSync(dir(), { recursive: true });
  fs.writeFileSync(file(name), JSON.stringify({
    v: 1, hint, salt: salt.toString('base64'), iv: iv.toString('base64'),
    tag: c.getAuthTag().toString('base64'), data: enc.toString('base64'),
  }), { mode: 0o600 });
}

// Returns the saved object, or null if nothing is stored or the passcode no longer matches.
export function load(passcode, name = 'kalshi') {
  try {
    const j = JSON.parse(fs.readFileSync(file(name), 'utf8'));
    const d = crypto.createDecipheriv('aes-256-gcm', derive(passcode, Buffer.from(j.salt, 'base64')), Buffer.from(j.iv, 'base64'));
    d.setAuthTag(Buffer.from(j.tag, 'base64'));
    return JSON.parse(Buffer.concat([d.update(Buffer.from(j.data, 'base64')), d.final()]).toString('utf8'));
  } catch { return null; }
}

export function remove(name = 'kalshi') { try { fs.unlinkSync(file(name)); } catch { /* already gone */ } }
