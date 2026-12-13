import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { boot } from './server-helpers.mjs';
import { waitFor } from './helpers.mjs';
import { GOOD_KEY } from './fakes/venice.mjs';
import { isPrivate, isLoopback, hashPassword, verifyPassword } from '../server/auth.mjs';

// Raw request so we control Host and every header.
function raw(port, { method = 'GET', path: p = '/api/state', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(data); } catch { /* */ } resolve({ status: res.statusCode, headers: res.headers, json, text: data }); });
    });
    req.on('error', reject);
    if (body !== undefined) req.end(JSON.stringify(body)); else req.end();
  });
}
const W = { 'Content-Type': 'application/json', 'X-Darkroom': '1' };
const LAN = { 'X-Forwarded-For': '10.0.0.20' }; // not "this Mac": a forwarded request

test('address helpers', () => {
  for (const a of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.ok(isLoopback(a));
  for (const a of ['10.0.1.250', '192.168.1.2', '172.20.0.1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) assert.ok(isPrivate(a), a);
  for (const a of ['8.8.8.8', '172.32.0.1', '2001:db8::1', '100.64.0.1']) assert.ok(!isPrivate(a), a);
  const h = hashPassword('correct horse');
  assert.match(h, /^scrypt\$/);
  assert.ok(verifyPassword('correct horse', h));
  assert.ok(!verifyPassword('wrong horse', h));
});

test('Host header must name this Mac and the right port, else 421', async () => {
  const t = await boot();
  try {
    assert.equal((await raw(t.port)).status, 200);
    assert.equal((await raw(t.port, { headers: { Host: `localhost:${t.port}` } })).status, 200);
    assert.equal((await raw(t.port, { headers: { Host: `evil.example:${t.port}` } })).status, 421);
    assert.equal((await raw(t.port, { headers: { Host: `127.0.0.1:${t.port + 1}` } })).status, 421);
    assert.equal((await raw(t.port, { headers: { Host: '127.0.0.1' } })).status, 421);
    assert.equal((await raw(t.port, { path: '/', headers: { Host: `rebind.attacker.test:${t.port}` } })).status, 421, 'static files too (DNS rebinding)');
  } finally { await t.close(); }
});

test('writes need JSON + X-Darkroom and no cross-site Origin', async () => {
  const t = await boot();
  try {
    const p = '/api/chats';
    assert.equal((await raw(t.port, { method: 'POST', path: p, headers: W, body: {} })).status, 200);
    assert.equal((await raw(t.port, { method: 'POST', path: p, headers: { 'Content-Type': 'application/json' }, body: {} })).json.error, 'missing_header');
    assert.equal((await raw(t.port, { method: 'POST', path: p, headers: { 'Content-Type': 'text/plain', 'X-Darkroom': '1' }, body: {} })).json.error, 'content_type');
    const cross = await raw(t.port, { method: 'POST', path: p, headers: { ...W, Origin: 'http://evil.example' }, body: {} });
    assert.equal(cross.status, 403);
    assert.equal(cross.json.error, 'cross_origin');
    assert.equal((await raw(t.port, { method: 'POST', path: p, headers: { ...W, Origin: `http://127.0.0.1:${t.port}` }, body: {} })).status, 200);
    assert.equal((await raw(t.port, { method: 'DELETE', path: '/api/chats', headers: { ...W, 'Sec-Fetch-Site': 'cross-site' }, body: { confirm: true } })).status, 403);
  } finally { await t.close(); }
});

test('LAN: off by default; needs a password to turn on; then a session cookie; 5 wrong tries lock 60 s', async () => {
  const t = await boot();
  try {
    assert.equal((await raw(t.port, { headers: LAN })).json.error, 'lan_disabled');
    assert.equal(t.s.server.address().address, '127.0.0.1', 'listens on loopback only by default');

    const noPw = await raw(t.port, { method: 'PUT', path: '/api/settings', headers: W, body: { lan_access: true } });
    assert.equal(noPw.json.error, 'password_required');
    assert.equal((await raw(t.port, { method: 'PUT', path: '/api/settings/password', headers: W, body: { password: 'short' } })).json.error, 'password_short');
    const set = await raw(t.port, { method: 'PUT', path: '/api/settings/password', headers: W, body: { password: 'rainy-cafe-42' } });
    assert.equal(set.status, 200);
    assert.match(set.headers['set-cookie'][0], /HttpOnly/, 'the device that set it stays signed in');
    const hash = t.app.store.getSetting('password_hash');
    assert.match(hash, /^scrypt\$/);
    assert.ok(!hash.includes('rainy-cafe-42'));

    // Only this Mac may turn LAN access on.
    t.app.store.setSetting('lan_access', true); // simulate: already on, to reach the checks below without rebinding
    assert.equal((await raw(t.port, { method: 'PUT', path: '/api/settings', headers: { ...W, ...LAN }, body: { lan_access: false } })).status, 401);

    const anon = await raw(t.port, { headers: LAN });
    assert.equal(anon.status, 401);
    assert.equal(anon.json.error, 'login_required');
    assert.equal((await raw(t.port, { path: '/media/whatever', headers: LAN })).status, 401, 'media needs a session too');
    assert.equal((await raw(t.port, { path: '/', headers: LAN })).status, 200, 'the page itself loads, to show the login');

    const bad = await raw(t.port, { method: 'POST', path: '/api/auth/login', headers: { ...W, ...LAN }, body: { password: 'nope' } });
    assert.equal(bad.status, 401);
    const good = await raw(t.port, { method: 'POST', path: '/api/auth/login', headers: { ...W, ...LAN }, body: { password: 'rainy-cafe-42' } });
    assert.equal(good.status, 200);
    const cookie = good.headers['set-cookie'][0];
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.ok(!/token|key/i.test(good.text));
    const session = cookie.split(';')[0];
    assert.equal((await raw(t.port, { headers: { ...LAN, Cookie: session } })).status, 200);
    assert.equal((await raw(t.port, { headers: { ...LAN, Cookie: session.replace(/.$/, 'x') } })).status, 401, 'tampered cookie');

    // A logged-in LAN device still cannot do the local-only things.
    const lanKey = await raw(t.port, { method: 'PUT', path: '/api/settings/venice-key', headers: { ...W, ...LAN, Cookie: session }, body: { key: GOOD_KEY } });
    assert.equal(lanKey.status, 403);
    assert.equal(lanKey.json.error, 'local_only');
    assert.equal((await raw(t.port, { method: 'DELETE', path: '/api/settings/venice-key', headers: { ...W, ...LAN, Cookie: session } })).status, 403);
    assert.equal((await raw(t.port, { method: 'PUT', path: '/api/settings/password', headers: { ...W, ...LAN, Cookie: session }, body: { password: 'another-one-99' } })).status, 403);
    assert.equal((await raw(t.port, { method: 'PUT', path: '/api/settings', headers: { ...W, ...LAN, Cookie: session }, body: { lan_access: false } })).status, 403);

    // Brute force: 5 wrong in a row → 60 s lock, even for the right password.
    const LAN2 = { 'X-Forwarded-For': '10.0.0.21' };
    let last;
    for (let i = 0; i < 5; i++) last = await raw(t.port, { method: 'POST', path: '/api/auth/login', headers: { ...W, ...LAN2 }, body: { password: `wrong-${i}` } });
    assert.equal(last.status, 429);
    const locked = await raw(t.port, { method: 'POST', path: '/api/auth/login', headers: { ...W, ...LAN2 }, body: { password: 'rainy-cafe-42' } });
    assert.equal(locked.status, 429);
    assert.equal(locked.json.error, 'too_many_attempts');
  } finally { await t.close(); }
});

test('once a password exists every visit needs it, this Mac included; lock signs everyone out', async () => {
  const t = await boot();
  try {
    assert.equal((await raw(t.port)).status, 200, 'first run: this Mac gets in to set the password');
    assert.equal((await raw(t.port, { method: 'POST', path: '/api/auth/lock', headers: W })).json.error, 'no_password');
    const set = await raw(t.port, { method: 'PUT', path: '/api/settings/password', headers: W, body: { password: 'cafe42' } });
    assert.equal(set.status, 200, 'six characters are enough');
    const first = set.headers['set-cookie'][0].split(';')[0];

    const bare = await raw(t.port);
    assert.equal(bare.status, 401);
    assert.equal(bare.json.error, 'locked');
    assert.equal((await raw(t.port, { path: '/media/whatever' })).status, 401, 'pictures too');
    assert.equal((await raw(t.port, { path: '/api/events' })).status, 401, 'and the event stream');
    assert.equal((await raw(t.port, { path: '/' })).status, 200, 'the page itself loads, to show the login');
    assert.equal((await raw(t.port, { headers: { Cookie: first } })).status, 200);

    // The password can be changed with a session, never cleared.
    assert.equal((await raw(t.port, { method: 'PUT', path: '/api/settings/password', headers: W, body: { password: 'another-one' } })).status, 401);
    for (const password of [null, '']) {
      assert.equal((await raw(t.port, { method: 'PUT', path: '/api/settings/password', headers: { ...W, Cookie: first }, body: { password } })).json.error, 'password_short');
    }
    assert.ok(t.app.auth.passwordSet());

    assert.equal((await raw(t.port, { method: 'POST', path: '/api/auth/lock', headers: { ...W, Cookie: first } })).status, 200);
    assert.equal((await raw(t.port, { headers: { Cookie: first } })).status, 401, 'the old session is gone');
    const login = await raw(t.port, { method: 'POST', path: '/api/auth/login', headers: W, body: { password: 'cafe42' } });
    assert.equal(login.status, 200);
    assert.equal((await raw(t.port, { headers: { Cookie: login.headers['set-cookie'][0].split(';')[0] } })).status, 200);
  } finally { await t.close(); }
});

test('another site open in a browser on this Mac cannot read the API or the pictures', async () => {
  const t = await boot();
  try {
    const cross = { 'Sec-Fetch-Site': 'cross-site' };
    assert.equal((await raw(t.port, { headers: cross })).json.error, 'cross_site');
    assert.equal((await raw(t.port, { path: '/media/whatever', headers: cross })).status, 403);
    assert.equal((await raw(t.port, { path: '/api/events', headers: cross })).status, 403);
    assert.equal((await raw(t.port, { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 200);
    assert.equal((await raw(t.port)).headers['cross-origin-resource-policy'], 'same-origin');
  } finally { await t.close(); }
});

test('turning LAN access on rebinds the socket, and back', async () => {
  // The test binds the "LAN" socket to ::1 so it never listens on the real network.
  const t = await boot({ env: { DARKROOM_LAN_HOST: '::1' } });
  try {
    const set = await raw(t.port, { method: 'PUT', path: '/api/settings/password', headers: W, body: { password: 'rainy-cafe-42' } });
    const Cookie = set.headers['set-cookie'][0].split(';')[0];
    assert.equal((await raw(t.port, { method: 'PUT', path: '/api/settings', headers: { ...W, Cookie }, body: { lan_access: true } })).status, 200);
    await waitFor(() => t.s.server.address()?.address === '::1', { timeout: 3000 });
    const r6 = await new Promise((resolve, reject) => {
      http.get({ host: '::1', port: t.port, path: '/api/state', headers: { Host: `[::1]:${t.port}`, Cookie } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
    });
    assert.equal(r6, 200);
    const off = await new Promise((resolve, reject) => {
      const req = http.request({ host: '::1', port: t.port, method: 'PUT', path: '/api/settings', headers: { ...W, Host: `[::1]:${t.port}`, Cookie } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
      req.end(JSON.stringify({ lan_access: false }));
    });
    assert.equal(off, 200);
    await waitFor(() => t.s.server.address()?.address === '127.0.0.1', { timeout: 3000 });
    assert.equal((await raw(t.port, { headers: { Cookie } })).status, 200);
  } finally { await t.close(); }
});

test('the Venice key never appears in any response, event or log; files are private', async () => {
  const t = await boot();
  try {
    const put = await raw(t.port, { method: 'PUT', path: '/api/settings/venice-key', headers: W, body: { key: GOOD_KEY } });
    assert.deepEqual(put.json.venice_key, { set: true, tail: 'k3Qa' });
    assert.ok(!put.text.includes(GOOD_KEY));
    assert.equal((await raw(t.port, { method: 'POST', path: '/api/settings/venice-key/test', headers: W })).json.ok, true);

    // Exercise everything once, including a paid video, then look everywhere.
    const chat = (await t.api('POST', '/api/chats', {})).json.chat;
    await t.api('POST', `/api/chats/${chat.id}/messages`, { content: '写一段故事开场：雨夜咖啡馆。' });
    await t.api('POST', '/api/videos', { prompt: 'a slow pan across a misty valley', model: 'minimax-h3-max-turbo-text-to-video', duration: '5s', resolution: '768P' });
    await waitFor(async () => (await t.api('GET', '/api/jobs')).json.active.length === 0, { timeout: 8000 });
    const bodies = [];
    for (const p of ['/api/state', '/api/settings', '/api/jobs', '/api/assets', '/api/chats', `/api/chats/${chat.id}`, '/api/video/models']) {
      bodies.push((await raw(t.port, { path: p })).text);
    }
    const sse = await new Promise((resolve) => {
      const req = http.get({ host: '127.0.0.1', port: t.port, path: '/api/events', headers: { Host: `127.0.0.1:${t.port}` } }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; if (data.includes('\n\n')) { req.destroy(); resolve(data); } });
      });
    });
    bodies.push(sse);
    for (const b of bodies) assert.ok(!b.includes(GOOD_KEY), 'key leaked in a response');

    const logDir = path.join(t.app.cfg.dataDir, 'logs');
    await new Promise((r) => setTimeout(r, 100));
    const logs = fs.readdirSync(logDir).map((f) => fs.readFileSync(path.join(logDir, f), 'utf8')).join('\n');
    assert.ok(logs.length > 0);
    assert.ok(!logs.includes(GOOD_KEY), 'key in the log');
    assert.ok(!logs.includes('雨夜咖啡馆') && !logs.includes('misty valley'), 'no prompts or chat text in the log');

    const secretsFile = path.join(t.app.cfg.dataDir, 'secrets.json');
    assert.equal(fs.statSync(secretsFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(t.app.cfg.dataDir).mode & 0o777, 0o700);

    assert.equal((await raw(t.port, { method: 'DELETE', path: '/api/settings/venice-key', headers: W })).json.venice_key.set, false);
    assert.ok(!fs.readFileSync(secretsFile, 'utf8').includes(GOOD_KEY));
  } finally { await t.close(); }
});

test('security headers and no tokens in media URLs', async () => {
  const t = await boot();
  try {
    const r = await raw(t.port, { path: '/' });
    assert.match(r.headers['content-security-policy'], /default-src 'self'/);
    assert.equal(r.headers['x-frame-options'], 'DENY');
    assert.equal((await raw(t.port, { path: '/../server/auth.mjs' })).status, 404);
    assert.equal((await raw(t.port, { path: '/secrets.json' })).status, 404);
  } finally { await t.close(); }
});

test('reverse proxy: DARKROOM_ALLOWED_HOSTS + DARKROOM_TRUST_PROXY supports HTTPS while keeping local-only actions restricted', async () => {
  const t = await boot({ password: 'rainy-cafe-42', env: { DARKROOM_ALLOWED_HOSTS: 'studio.example.com', DARKROOM_TRUST_PROXY: '1' } });
  try {
    const proxy = { Host: 'studio.example.com', 'X-Forwarded-For': '203.0.113.5', 'X-Forwarded-Proto': 'https' };
    assert.equal((await raw(t.port, { headers: { ...proxy, Host: 'other.example.com' } })).status, 421);
    assert.equal((await raw(t.port, { headers: proxy })).status, 401, 'allowed host reaches login check without lan_access');

    const login = await raw(t.port, {
      method: 'POST', path: '/api/auth/login',
      headers: { ...W, ...proxy, Origin: 'https://studio.example.com' },
      body: { password: 'rainy-cafe-42' },
    });
    assert.equal(login.status, 200);
    assert.match(login.headers['set-cookie'][0], /;\s*Secure\b/, 'HTTPS proxy session gets Secure cookie');
    const session = login.headers['set-cookie'][0].split(';')[0];

    assert.equal((await raw(t.port, { headers: { ...proxy, Cookie: session } })).status, 200);
    assert.equal((await raw(t.port, {
      method: 'POST', path: '/api/chats',
      headers: { ...W, ...proxy, Cookie: session, Origin: 'https://studio.example.com' },
      body: {},
    })).status, 200);
    // Remote proxy requests are still never treated as local loopback for key/password mutations.
    assert.equal((await raw(t.port, {
      method: 'PUT', path: '/api/settings/venice-key',
      headers: { ...W, ...proxy, Cookie: session, Origin: 'https://studio.example.com' },
      body: { key: GOOD_KEY },
    })).status, 403);
  } finally { await t.close(); }
});
