// Public mode (design §14.2). Requests are real HTTP to 127.0.0.1 shaped like the proxy on the same
// machine sends them: the public Host, X-Forwarded-For and X-Forwarded-Proto.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { boot } from './server-helpers.mjs';
import { solidPng } from './fakes/png.mjs';
import { GOOD_KEY } from './fakes/venice.mjs';
import { loadConfig } from '../server/config.mjs';
import { hashPassword, stats } from '../server/auth.mjs';
import { mediaFile } from '../server/media.mjs';

const PUBLIC = 'https://darkroom.example.com';
const HOST = 'darkroom.example.com';
const env = { DARKROOM_PUBLIC_URL: PUBLIC };
const PW = 'correct-horse-battery';
const W = { 'Content-Type': 'application/json', 'X-Darkroom': '1' };

function raw(port, { method = 'GET', path: p = '/api/state', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? JSON.stringify(body) : undefined;
    const length = data !== undefined ? { 'Content-Length': Buffer.byteLength(data) } : {};
    // A connection of its own for every request. This file also runs the CLI with execFileSync, which stops this
    // process, server included, for as long as the CLI takes; on a busy machine that is longer than the server
    // keeps an idle connection, and the next request on a kept one was answered with a reset.
    const req = http.request({ host: '127.0.0.1', port, method, path: p, agent: false, headers: { Host: `127.0.0.1:${port}`, ...length, ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(data); } catch { /* */ } resolve({ status: res.statusCode, headers: res.headers, json, text: data }); });
    });
    req.on('error', reject);
    req.end(data);
  });
}
/** What the proxy adds to a visitor's request. */
const remote = (ip = '203.0.113.7', extra = {}) => ({ Host: HOST, 'X-Forwarded-For': ip, 'X-Forwarded-Proto': 'https', ...extra });
/** ... and what the page adds to a write. */
const RW = (ip = '203.0.113.7', extra = {}) => ({ ...remote(ip), ...W, Origin: PUBLIC, ...extra });
const cookieOf = (r) => r.headers['set-cookie'][0].split(';')[0];
const remoteLogin = (t, ip, password = PW) => raw(t.port, { method: 'POST', path: '/api/auth/login', headers: RW(ip), body: { password } });

test('DARKROOM_PUBLIC_URL must be a plain https address', () => {
  assert.throws(() => loadConfig({ DARKROOM_PUBLIC_URL: 'http://darkroom.example.com' }), /https/);
  assert.throws(() => loadConfig({ DARKROOM_PUBLIC_URL: 'https://darkroom.example.com/app' }), /just https/);
  assert.throws(() => loadConfig({ DARKROOM_PUBLIC_URL: 'not a url' }), /not a URL/);
  assert.equal(loadConfig({ DARKROOM_PUBLIC_URL: 'https://Darkroom.Example.com/' }).publicUrl.host, HOST);
  assert.equal(loadConfig({ DARKROOM_PUBLIC_URL: '' }).publicUrl, null);
});

test('public mode listens on loopback only and LAN access cannot be turned on', async () => {
  const t = await boot({ env, password: PW });
  try {
    assert.equal(t.s.server.address().address, '127.0.0.1');
    const r = await t.api('PUT', '/api/settings', { lan_access: true });
    assert.equal(r.status, 403);
    assert.equal(r.json.error, 'public_mode');
    t.app.store.setSetting('lan_access', true); // even if it was on before
    await t.app.relisten();
    assert.equal(t.s.server.address().address, '127.0.0.1');
    assert.equal((await t.api('GET', '/api/state')).json.auth.lan_access, false);
    assert.equal((await t.api('GET', '/api/settings')).json.public_mode, true);
  } finally { await t.close(); }
});

test('no password yet: every remote request is 403, the sign-in page aside; this machine sets it', async () => {
  const t = await boot({ env });
  try {
    const tries = [['GET', '/api/state'], ['GET', '/api/settings'], ['GET', '/api/events'], ['GET', '/media/x'], ['GET', '/app.js'],
      ['GET', '/index.html'], ['GET', '/nope'], ['POST', '/api/auth/login'], ['PUT', '/api/settings/password'], ['POST', '/api/chats']];
    for (const [method, p] of tries) {
      const r = await raw(t.port, { method, path: p, headers: method === 'GET' ? remote() : RW(), body: method === 'GET' ? undefined : { password: PW } });
      assert.equal(r.status, 403, `${method} ${p}`);
      assert.equal(r.json.error, 'setup_required');
    }
    assert.ok(!t.app.auth.passwordSet(), 'a remote request cannot set the first password');
    const page = await raw(t.port, { path: '/', headers: remote() });
    assert.equal(page.status, 200);
    assert.match(page.text, /login\.js/);

    assert.equal((await raw(t.port)).status, 200, 'this machine gets in before a password exists');
    assert.equal((await t.api('PUT', '/api/settings/password', { password: 'eleven-char' })).json.error, 'password_short', '12 at least, here too');
    assert.equal((await t.api('PUT', '/api/settings/password', { password: PW })).status, 200);
    assert.equal(t.app.store.getSetting('password_remote_ok'), true);
  } finally { await t.close(); }
});

test('signed out: the sign-in page and the login call, and one identical 401 for every other path', async () => {
  const t = await boot({ env, password: PW });
  try {
    const tries = [['GET', '/api/state'], ['GET', '/api/chats'], ['GET', '/api/events'], ['GET', '/media/abc'], ['GET', '/media/abc/thumb'],
      ['GET', '/app.js'], ['GET', '/index.html'], ['GET', '/no/such/path'], ['GET', '/api/no-such-route'], ['GET', '/api/auth/login'],
      ['HEAD', '/app.js'], ['POST', '/api/chats'], ['DELETE', '/api/jobs/x'], ['PUT', '/api/settings/password'], ['POST', '/api/auth/lock']];
    const bodies = new Set();
    for (const [method, p] of tries) {
      const r = await raw(t.port, { method, path: p, headers: method === 'GET' || method === 'HEAD' ? remote() : RW(), body: method === 'GET' || method === 'HEAD' ? undefined : {} });
      assert.equal(r.status, 401, `${method} ${p}`);
      if (method !== 'HEAD') bodies.add(r.text);
    }
    // Even a write that breaks the write rules gets the same answer: nothing tells what exists.
    bodies.add((await raw(t.port, { method: 'POST', path: '/api/chats', headers: remote(), body: {} })).text);
    assert.deepEqual([...bodies], ['{"error":"login_required"}']);

    for (const p of ['/', '/login.html', '/login.js', '/styles.css', '/favicon.svg']) {
      assert.equal((await raw(t.port, { path: p, headers: remote() })).status, 200, p);
    }
    assert.match((await raw(t.port, { path: '/', headers: remote() })).text, /login\.js/, '"/" is the sign-in page');

    const login = await remoteLogin(t, '203.0.113.8');
    assert.equal(login.status, 200);
    const Cookie = cookieOf(login);
    assert.match((await raw(t.port, { path: '/', headers: remote('203.0.113.8', { Cookie }) })).text, /app\.js/, 'signed in, "/" is the app');
    assert.equal((await raw(t.port, { headers: remote('203.0.113.8', { Cookie }) })).status, 200);
    assert.equal((await raw(t.port, { path: '/api/no-such-route', headers: remote('203.0.113.8', { Cookie }) })).status, 404);
    assert.equal((await raw(t.port, { method: 'POST', path: '/api/chats', headers: RW('203.0.113.8', { Cookie }), body: {} })).status, 200);
    // Writes must come from the public origin.
    for (const Origin of ['http://darkroom.example.com', 'https://evil.example', `http://127.0.0.1:${t.port}`]) {
      const r = await raw(t.port, { method: 'POST', path: '/api/chats', headers: RW('203.0.113.8', { Cookie, Origin }), body: {} });
      assert.equal(r.json.error, 'cross_origin', Origin);
    }
  } finally { await t.close(); }
});

test('forwarding headers: only the proxy shape is remote, nothing forged is local, anything else is 421', async () => {
  const t = await boot({ env });
  try {
    assert.equal((await raw(t.port)).status, 200, 'this machine');
    assert.equal((await raw(t.port, { headers: { Host: `localhost:${t.port}` } })).status, 200, 'this machine, by name');
    const cases = [
      { Host: `127.0.0.1:${t.port}`, 'X-Forwarded-For': '127.0.0.1' },
      { Host: `localhost:${t.port}`, 'X-Real-IP': '127.0.0.1' },
      { Host: `127.0.0.1:${t.port}`, Forwarded: 'for=127.0.0.1' },
      { Host: `127.0.0.1:${t.port}`, 'X-Forwarded-For': '203.0.113.7', 'X-Forwarded-Proto': 'https' },
      { Host: 'other.example.com', 'X-Forwarded-For': '203.0.113.7', 'X-Forwarded-Proto': 'https' },
      { Host: `${HOST}:8443`, 'X-Forwarded-For': '203.0.113.7', 'X-Forwarded-Proto': 'https' },
      { Host: HOST },
      { Host: HOST, 'X-Forwarded-For': '203.0.113.7' },
      { Host: HOST, 'X-Forwarded-For': '203.0.113.7', 'X-Forwarded-Proto': 'http' },
      { Host: HOST, 'X-Forwarded-Proto': 'https' },
      { Host: HOST, 'X-Forwarded-For': 'not-an-address', 'X-Forwarded-Proto': 'https' },
      { Host: `evil.example:${t.port}` },
      { Host: `127.0.0.1:${t.port + 1}` },
    ];
    for (const headers of cases) {
      const r = await raw(t.port, { headers });
      assert.equal(r.status, 421, JSON.stringify(headers));
      assert.equal(r.json.error, 'misdirected');
    }
    // A loopback address in X-Forwarded-For is just another visitor.
    const r = await raw(t.port, { headers: remote('127.0.0.1') });
    assert.equal(r.status, 403);
    assert.equal(r.json.error, 'setup_required');
    assert.equal((await raw(t.port, { headers: remote('203.0.113.7', { Host: `${HOST}:443` }) })).status, 403, 'the default port spelled out is the same host');
  } finally { await t.close(); }
});

test('a password shorter than 12 cannot be used from the internet', async () => {
  const t = await boot({ env });
  try {
    // A password set before public mode: right password, still refused remotely, and no cookie.
    t.app.store.setSetting('password_hash', hashPassword('short-pw'));
    t.app.store.setSetting('auth_epoch', Date.now());
    const r = await remoteLogin(t, '203.0.113.20', 'short-pw');
    assert.equal(r.status, 403);
    assert.equal(r.json.error, 'password_too_short');
    assert.ok(!r.headers['set-cookie']);
    // A session made on this machine does not get in remotely either.
    const local = await t.api('POST', '/api/auth/login', { password: 'short-pw' });
    assert.equal(local.status, 200);
    const Cookie = local.headers.getSetCookie()[0].split(';')[0];
    assert.equal((await raw(t.port, { headers: { Cookie } })).status, 200);
    assert.equal((await raw(t.port, { headers: remote('203.0.113.20', { Cookie }) })).status, 401);
    // Changing it to a long one (current password required) lets remote visitors in.
    const ch = await raw(t.port, { method: 'PUT', path: '/api/settings/password', headers: { ...W, Cookie }, body: { current_password: 'short-pw', password: PW } });
    assert.equal(ch.status, 200);
    assert.equal((await remoteLogin(t, '203.0.113.20')).status, 200);
  } finally { await t.close(); }
});

test('lockout: 5 failures lock the address (no scrypt while locked); 20 site-wide freeze remote checks, not this machine', async () => {
  const t = await boot({ env, password: PW });
  try {
    const ip = '203.0.113.30';
    for (let i = 0; i < 4; i++) assert.equal((await remoteLogin(t, ip, `wrong-${i}`)).status, 401);
    const fifth = await remoteLogin(t, ip, 'wrong-4');
    assert.equal(fifth.status, 429);
    assert.equal(fifth.headers['retry-after'], '60');
    const before = stats.verify;
    const locked = await remoteLogin(t, ip, PW);
    assert.equal(locked.status, 429, 'even the right password');
    assert.equal(locked.json.error, 'too_many_attempts');
    // The address is the last X-Forwarded-For item; anything put in front of it changes nothing.
    assert.equal((await raw(t.port, { method: 'POST', path: '/api/auth/login', headers: RW(`198.51.100.1, ${ip}`), body: { password: PW } })).status, 429);
    assert.equal(stats.verify, before, 'scrypt did not run for a locked address');
    assert.equal((await remoteLogin(t, '203.0.113.31')).status, 200, 'other addresses are not locked');

    // 5 failures so far; 15 more from all over make 20 within 10 minutes.
    for (let i = 0; i < 15; i++) await remoteLogin(t, `198.51.100.${i + 10}`, 'nope');
    const b2 = stats.verify;
    const frozen = await remoteLogin(t, '198.51.100.99');
    assert.equal(frozen.status, 429);
    assert.equal(frozen.headers['retry-after'], String(15 * 60));
    assert.equal(stats.verify, b2, 'no scrypt while frozen');
    assert.equal((await t.api('POST', '/api/auth/login', { password: PW })).status, 200, 'this machine is not frozen');
  } finally { await t.close(); }
});

test('session cookie: __Host- name, Secure; HttpOnly; SameSite=Strict; Path=/; 7 days, enforced by the server too', async () => {
  const t = await boot({ env, password: PW });
  try {
    const login = await remoteLogin(t, '203.0.113.50');
    const set = login.headers['set-cookie'][0];
    assert.match(set, /^__Host-darkroom_session=[\w.-]+; Secure; HttpOnly; SameSite=Strict; Path=\/; Max-Age=604800$/);
    assert.equal((await raw(t.port, { headers: remote('203.0.113.50', { Cookie: cookieOf(login) }) })).status, 200);

    t.app.store.setSetting('auth_epoch', 0); // only the age decides below
    const secret = t.app.secrets.get().session_secret;
    const forge = (iat, name = '__Host-darkroom_session') => {
      const sig = crypto.createHmac('sha256', secret).update(`${iat}.n0nce`).digest('base64url');
      return `${name}=${iat}.n0nce.${sig}`;
    };
    const DAY = 86400_000;
    const status = async (Cookie) => (await raw(t.port, { headers: remote('203.0.113.50', { Cookie }) })).status;
    assert.equal(await status(forge(Date.now() - 6 * DAY)), 200);
    assert.equal(await status(forge(Date.now() - 7 * DAY - 60_000)), 401, 'older than 7 days');
    assert.equal(await status(forge(Date.now(), 'darkroom_session')), 401, 'only the __Host- name counts');
  } finally { await t.close(); }
});

test('changing the password or the key: a session alone gets 403; the current password works; old sessions end', async () => {
  const t = await boot({ env, password: PW });
  try {
    const ip = '203.0.113.40';
    const a = cookieOf(await remoteLogin(t, ip));
    const b = cookieOf(await remoteLogin(t, '203.0.113.41'));
    const put = (method, p, body, Cookie = a) => raw(t.port, { method, path: p, headers: RW(ip, { Cookie }), body });
    const NEW = 'a-brand-new-long-password';

    let r = await put('PUT', '/api/settings/password', { password: NEW });
    assert.equal(r.status, 403);
    assert.equal(r.json.error, 'current_password_required');
    r = await put('PUT', '/api/settings/password', { current_password: 'wrong-wrong-wrong', password: NEW });
    assert.equal(r.status, 403);
    assert.equal(r.json.error, 'wrong_password');
    assert.equal((await put('PUT', '/api/settings/venice-key', { key: GOOD_KEY })).json.error, 'current_password_required');
    assert.equal((await put('DELETE', '/api/settings/venice-key', {})).status, 403);
    assert.equal(t.app.secrets.keyStatus().set, false);

    r = await put('PUT', '/api/settings/venice-key', { current_password: PW, key: GOOD_KEY });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.venice_key, { set: true, tail: 'k3Qa' });
    assert.ok(!r.text.includes(GOOD_KEY));
    r = await put('DELETE', '/api/settings/venice-key', { current_password: PW });
    assert.equal(r.status, 200);
    assert.equal(r.json.venice_key.set, false);

    // This machine needs it as well.
    const local = await t.api('PUT', '/api/settings/venice-key', { key: GOOD_KEY });
    assert.equal(local.status, 403);
    assert.equal(local.json.error, 'current_password_required');

    r = await put('PUT', '/api/settings/password', { current_password: PW, password: NEW });
    assert.equal(r.status, 200);
    const a2 = cookieOf(r);
    const status = async (Cookie, h = remote(ip, { Cookie })) => (await raw(t.port, { headers: h })).status;
    assert.equal(await status(a2), 200, 'the device that changed it stays signed in');
    assert.equal(await status(a), 401, 'its old cookie is gone');
    assert.equal(await status(b), 401, 'every other session too');
    assert.equal(await status(null, { Cookie: t.cookie }), 401, 'this machine included');
    assert.equal((await remoteLogin(t, '203.0.113.42', PW)).status, 401);
    assert.equal((await remoteLogin(t, '203.0.113.42', NEW)).status, 200);
  } finally { await t.close(); }
});

test('every response carries X-Robots-Tag and Cache-Control: private, no-store; a 500 says nothing more than "internal"', async () => {
  const t = await boot({ env, password: PW });
  try {
    const ip = '203.0.113.60';
    const Cookie = cookieOf(await remoteLogin(t, ip));
    const id = 'asset0000abcd';
    const file = mediaFile(t.app.cfg.mediaDir, id, 'png');
    fs.writeFileSync(file, solidPng(8, 8));
    t.app.store.createAsset({ id, kind: 'image', file, width: 8, height: 8, prompt: 'a lake', params: {} });

    const seen = [];
    const check = async (label, opts, status) => {
      const r = await raw(t.port, opts);
      assert.equal(r.status, status, label);
      assert.equal(r.headers['x-robots-tag'], 'noindex, nofollow, noarchive', label);
      assert.equal(r.headers['cache-control'], 'private, no-store', label);
      assert.equal(r.headers.server, undefined, label);
      assert.equal(r.headers['x-powered-by'], undefined, label);
      seen.push(status);
      return r;
    };
    const me = (extra) => remote(ip, { Cookie, ...extra });
    await check('signed out', { headers: remote() }, 401);
    await check('sign-in page', { path: '/', headers: remote() }, 200);
    await check('app page', { path: '/', headers: me() }, 200);
    await check('script', { path: '/app.js', headers: me() }, 200);
    await check('api', { headers: me() }, 200);
    await check('missing route', { path: '/api/nope', headers: me() }, 404);
    await check('missing media', { path: '/media/nope', headers: me() }, 404);
    await check('media', { path: `/media/${id}`, headers: me() }, 200);
    await check('media range', { path: `/media/${id}`, headers: me({ Range: 'bytes=0-9' }) }, 206);
    await check('cross-site', { headers: me({ 'Sec-Fetch-Site': 'cross-site' }) }, 403);
    await check('wrong host', { headers: { Host: 'other.example.com' } }, 421);
    await check('this machine', { path: '/' }, 200);
    await check('write', { method: 'POST', path: '/api/chats', headers: RW(ip, { Cookie }), body: undefined }, 200);

    t.app.store.listChats = () => { throw new Error('boom at /private/path/darkroom.db'); };
    const r = await check('internal error', { path: '/api/chats', headers: me() }, 500);
    assert.equal(r.text, '{"error":"internal"}');

    const sse = await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port: t.port, path: '/api/events', headers: me() }, (res) => { req.destroy(); resolve(res.headers); });
      req.on('error', reject);
    });
    assert.equal(sse['x-robots-tag'], 'noindex, nofollow, noarchive');
    assert.equal(sse['cache-control'], 'private, no-store');
    assert.deepEqual([...new Set(seen)].sort(), [200, 206, 401, 403, 404, 421, 500]);
  } finally { await t.close(); }
});

test('reset-password clears the remote flag too', async () => {
  const t = await boot({ env, password: PW });
  try {
    const { execFileSync } = await import('node:child_process');
    // fileURLToPath, not URL.pathname: a checkout in a folder with a space in its name is `%20` there.
    const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'reset-password.mjs');
    execFileSync(process.execPath, [script], { env: { ...process.env, DARKROOM_HOME: t.app.cfg.dataDir, ...env } });
    assert.equal(t.app.auth.passwordSet(), false);
    assert.equal(t.app.store.getSetting('password_remote_ok', false), false);
    assert.equal((await raw(t.port, { headers: remote() })).json.error, 'setup_required');
  } finally { await t.close(); }
});
