import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { parsePrivateKey, signRequest } from '../src/kalshiAuth.js';
import * as vault from '../src/vault.js';

const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const ed = crypto.generateKeyPairSync('ed25519');
const pkcs8 = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' });
const pkcs1 = rsa.privateKey.export({ type: 'pkcs1', format: 'pem' });

test('parsePrivateKey accepts PKCS8, PKCS1, single-line and escaped-newline pastes', () => {
  for (const pem of [
    pkcs8, pkcs1,
    pkcs8.replace(/\n/g, ' '),                 // everything on one line
    pkcs1.trim().replace(/\n/g, '\\n'),        // literal \n escapes
    '  \n' + pkcs8 + '\n  ',                   // stray whitespace
  ]) assert.equal(parsePrivateKey(pem).asymmetricKeyType, 'rsa');
});

test('parsePrivateKey rejects junk and public keys', () => {
  assert.throws(() => parsePrivateKey('hello'));
  assert.throws(() => parsePrivateKey(''));
  assert.throws(() => parsePrivateKey(rsa.publicKey.export({ type: 'spki', format: 'pem' })));
  assert.throws(() => parsePrivateKey('-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----'));
});

test('RSA-PSS signature verifies; query string is not signed', () => {
  const sig = signRequest(rsa.privateKey, '1703123456789', 'GET', '/trade-api/v2/portfolio/balance?x=1');
  const ok = crypto.verify('sha256', Buffer.from('1703123456789GET/trade-api/v2/portfolio/balance'),
    { key: rsa.publicKey, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST },
    Buffer.from(sig, 'base64'));
  assert.ok(ok);
});

test('Ed25519 signature verifies', () => {
  const sig = signRequest(ed.privateKey, '1', 'GET', '/p');
  assert.ok(crypto.verify(null, Buffer.from('1GET/p'), ed.publicKey, Buffer.from(sig, 'base64')));
});

test('vault: roundtrip, wrong passcode fails, nothing readable on disk', () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-'));
  assert.equal(vault.meta().connected, false);
  vault.save('pass-1', { keyId: 'abcdef12-3456', pem: pkcs8 });
  assert.deepEqual(vault.meta(), { connected: true, keyHint: '3456' });
  assert.equal(vault.load('pass-1').pem, pkcs8);
  assert.equal(vault.load('wrong'), null);
  const raw = fs.readFileSync(path.join(process.env.DATA_DIR, 'kalshi.enc'), 'utf8');
  assert.ok(!raw.includes('BEGIN') && !raw.includes('abcdef12-3456'));
  vault.remove();
  assert.equal(vault.meta().connected, false);
});

// ---- end to end: real app process against a fake Kalshi that verifies signatures ----
function startFakeKalshi() {
  const seen = [];
  const srv = http.createServer((req, res) => {
    const ts = req.headers['kalshi-access-timestamp'];
    const sig = req.headers['kalshi-access-signature'];
    const valid = req.url === '/trade-api/v2/portfolio/balance' && req.headers['kalshi-access-key'] === 'good-key-id-1234' && sig &&
      Math.abs(Date.now() - Number(ts)) < 30000 &&
      crypto.verify('sha256', Buffer.from(`${ts}GET${req.url}`),
        { key: rsa.publicKey, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST },
        Buffer.from(sig, 'base64'));
    seen.push(valid);
    res.writeHead(valid ? 200 : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify(valid ? { balance: 12345, portfolio_value: 678 } : { error: { code: 'bad_signature' } }));
  });
  return new Promise(r => srv.listen(0, () => r({ srv, port: srv.address().port, seen })));
}

async function startApp(env) {
  const child = spawn(process.execPath, ['src/server.js'], { env: { ...process.env, MOCK: '1', ...env }, cwd: new URL('..', import.meta.url).pathname });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', d => String(d).includes('KashPick on') && resolve());
    child.on('exit', c => reject(new Error('app exited ' + c)));
    setTimeout(() => reject(new Error('app start timeout')), 8000);
  });
  return child;
}

test('connect flow end to end', async () => {
  const fake = await startFakeKalshi();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-'));
  const PORT = 3700 + Math.floor(Math.random() * 200);
  const app = await startApp({ PORT: String(PORT), DATA_DIR: dir, APP_PASSCODE: 'letmein', KALSHI_AUTH_BASE: `http://localhost:${fake.port}/trade-api/v2` });
  const call = async (p, { method = 'GET', pass = 'letmein', body } = {}) => {
    const r = await fetch(`http://localhost:${PORT}${p}`, { method, headers: { 'x-passcode': pass, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, text, json: JSON.parse(text) };
  };
  try {
    // passcode gate
    assert.equal((await call('/api/kalshi/status', { pass: 'nope' })).status, 401);
    assert.equal((await call('/api/take', { method: 'POST', pass: 'nope', body: {} })).status, 401);

    // state exposes only booleans/hint, no balance or key material
    let st = await call('/api/state', { pass: '' });
    assert.deepEqual(st.json.kalshi, { enabled: true, connected: false, keyHint: null });

    // bad inputs
    assert.equal((await call('/api/kalshi/connect', { method: 'POST', body: { keyId: 'good-key-id-1234', privateKey: 'junk' } })).status, 400);
    const wrongKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const bad = await call('/api/kalshi/connect', { method: 'POST', body: { keyId: 'good-key-id-1234', privateKey: wrongKey } });
    assert.equal(bad.status, 400);
    assert.ok(!fs.existsSync(path.join(dir, 'kalshi.enc')), 'nothing saved when Kalshi rejects the key');

    // good key, pasted in an awkward single-line shape
    const ok = await call('/api/kalshi/connect', { method: 'POST', body: { keyId: 'good-key-id-1234', privateKey: pkcs1.replace(/\n/g, ' ') } });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.balance, 123.45);
    assert.equal(ok.json.keyHint, '1234');

    const status = await call('/api/kalshi/status');
    assert.equal(status.json.balance, 123.45);
    assert.equal(status.json.portfolioValue, 6.78);

    // the private key never appears in any response, and not on disk in plaintext
    const b64 = rsa.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64').slice(60, 120);
    for (const r of [ok, status, await call('/api/state', { pass: '' })]) assert.ok(!r.text.includes(b64) && !r.text.includes('PRIVATE KEY'));
    assert.ok(!fs.readFileSync(path.join(dir, 'kalshi.enc'), 'utf8').includes(b64));

    st = await call('/api/state', { pass: '' });
    assert.equal(st.json.kalshi.connected, true);
    assert.equal(st.json.kalshi.keyHint, '1234');
    assert.ok(fake.seen.includes(true));

    // disconnect deletes it
    assert.equal((await call('/api/kalshi/disconnect', { method: 'POST' })).json.connected, false);
    assert.ok(!fs.existsSync(path.join(dir, 'kalshi.enc')));
  } finally { app.kill(); fake.srv.close(); }
});

test('connect endpoints refuse to run when no APP_PASSCODE is set', async () => {
  const PORT = 3900 + Math.floor(Math.random() * 90);
  const app = await startApp({ PORT: String(PORT), DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'app-')), APP_PASSCODE: '' });
  try {
    const r = await fetch(`http://localhost:${PORT}/api/kalshi/connect`, { method: 'POST', body: '{}' });
    assert.equal(r.status, 503);
    const st = await (await fetch(`http://localhost:${PORT}/api/state`)).json();
    assert.equal(st.kalshi.enabled, false);
  } finally { app.kill(); }
});

test('repeated wrong passcodes get rate limited', async () => {
  const PORT = 4000 + Math.floor(Math.random() * 90);
  const app = await startApp({ PORT: String(PORT), DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'app-')), APP_PASSCODE: 'letmein' });
  try {
    let last;
    for (let i = 0; i < 12; i++) last = (await fetch(`http://localhost:${PORT}/api/kalshi/status`, { headers: { 'x-passcode': 'x' + i } })).status;
    assert.equal(last, 429);
    const good = await fetch(`http://localhost:${PORT}/api/kalshi/status`, { headers: { 'x-passcode': 'letmein' } });
    assert.equal(good.status, 429, 'locked out even with the right passcode until the window passes');
  } finally { app.kill(); }
});
