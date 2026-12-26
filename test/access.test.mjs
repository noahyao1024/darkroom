// Cloudflare Access mode (design §14.8). A fake JWKS endpoint and keys made here; requests are real
// HTTP to 127.0.0.1 shaped like the proxy on the same machine sends them, with Access's token header.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { boot } from './server-helpers.mjs';
import { TEAM, AUD, OWNER, SERVICE, makeKey, token, serviceToken, startFakeJwks } from './fakes/access.mjs';
import { loadConfig } from '../server/config.mjs';
import { createAccessVerifier } from '../server/access.mjs';
import { startServer } from '../server/server.mjs';
import { tmpDir } from './helpers.mjs';

const SCRIPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts');
const PUBLIC = 'https://darkroom.example.com';
const HOST = 'darkroom.example.com';
const W = { 'Content-Type': 'application/json', 'X-Darkroom': '1' };
const DENIED = '{"error":"access_denied"}';
const KEY = 'vk-test-GOOD-key-k3Qa';

// Made once: RSA key generation is the slow part.
const K1 = makeKey('kid-one');
const K2 = makeKey('kid-two');
const STRANGER = makeKey('kid-one'); // same kid as K1, a different key

const settings = (jwks, extra = {}) => ({
  DARKROOM_PUBLIC_URL: PUBLIC,
  DARKROOM_AUTH: 'cloudflare-access',
  DARKROOM_CF_ACCESS_TEAM_DOMAIN: TEAM,
  DARKROOM_CF_ACCESS_AUD: AUD,
  DARKROOM_OWNER_EMAILS: ` Owner@Example.com , second@example.com`,
  DARKROOM_CF_ACCESS_SERVICE_TOKEN_IDS: SERVICE,
  DARKROOM_CF_ACCESS_CERTS_URL: jwks?.url || 'http://127.0.0.1:9/cdn-cgi/access/certs',
  ...extra,
});

async function setup({ keys = [K1], down = false, extra } = {}) {
  const jwks = await startFakeJwks(keys);
  jwks.state.down = down;
  const t = await boot({ env: settings(jwks, extra) });
  return { ...t, jwks, async close() { await t.close(); await jwks.close(); } };
}

function raw(port, { method = 'GET', path: p = '/api/state', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? JSON.stringify(body) : undefined;
    const length = data !== undefined ? { 'Content-Length': Buffer.byteLength(data) } : {};
    // A connection of its own for every request. This file also runs the CLI with execFileSync, which stops this
    // process, server included, for as long as the CLI takes; on a busy machine that is longer than the server
    // keeps an idle connection, and the next request on a kept one was answered with a reset.
    const req = http.request({ host: '127.0.0.1', port, method, path: p, agent: false, headers: { Host: `127.0.0.1:${port}`, ...length, ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, headers: res.headers, json, text }); });
    });
    req.on('error', reject);
    req.end(data);
  });
}
/** What the proxy adds to a visitor's request, and what Access adds before that. */
const remote = (tok, extra = {}) => ({ Host: HOST, 'X-Forwarded-For': '203.0.113.7', 'X-Forwarded-Proto': 'https', ...(tok ? { 'Cf-Access-Jwt-Assertion': tok } : {}), ...extra });
const write = (tok, extra = {}) => ({ ...remote(tok), ...W, Origin: PUBLIC, ...extra });
const get = (t, p, tok, extra) => raw(t.port, { path: p, headers: remote(tok, extra) });
const send = (t, method, p, tok, body = {}, extra) => raw(t.port, { method, path: p, headers: write(tok, extra), body });
const ago = (s) => Math.floor(Date.now() / 1000) - s;

function assertHardened(r, label) {
  assert.equal(r.headers['x-robots-tag'], 'noindex, nofollow, noarchive', label);
  assert.equal(r.headers['cache-control'], 'private, no-store', label);
  assert.equal(r.headers['x-content-type-options'], 'nosniff', label);
  assert.equal(r.headers['x-frame-options'], 'DENY', label);
  assert.equal(r.headers['referrer-policy'], 'no-referrer', label);
  assert.match(r.headers['content-security-policy'] || '', /default-src 'self'/, label);
  assert.equal(r.headers.server, undefined, label);
  assert.equal(r.headers['x-powered-by'], undefined, label);
}

test('cloudflare-access refuses to start without every required setting', async () => {
  const base = settings(null);
  const drop = (k) => { const e = { ...base }; e[k] = ''; return e; };
  assert.throws(() => loadConfig(drop('DARKROOM_PUBLIC_URL')), /needs DARKROOM_PUBLIC_URL/);
  assert.throws(() => loadConfig(drop('DARKROOM_CF_ACCESS_TEAM_DOMAIN')), /TEAM_DOMAIN is required/);
  assert.throws(() => loadConfig(drop('DARKROOM_CF_ACCESS_AUD')), /AUD is required/);
  assert.throws(() => loadConfig(drop('DARKROOM_OWNER_EMAILS')), /OWNER_EMAILS is required/);
  assert.throws(() => loadConfig({ ...base, DARKROOM_OWNER_EMAILS: ' , ' }), /OWNER_EMAILS is required/);
  assert.throws(() => loadConfig({ ...base, DARKROOM_OWNER_EMAILS: 'not-an-email' }), /email addresses/);
  assert.throws(() => loadConfig({ ...base, DARKROOM_AUTH: 'google' }), /cloudflare-access or unset/);
  assert.throws(() => loadConfig({ ...base, DARKROOM_CF_ACCESS_TEAM_DOMAIN: 'http://example.cloudflareaccess.com' }), /https/);
  assert.throws(() => loadConfig({ ...base, DARKROOM_CF_ACCESS_TEAM_DOMAIN: `${TEAM}/cdn-cgi` }), /just https/);
  assert.throws(() => loadConfig({ ...base, DARKROOM_CF_ACCESS_CERTS_URL: 'http://certs.example.com/x' }), /https/);

  const c = loadConfig({ ...base, DARKROOM_CF_ACCESS_SERVICE_TOKEN_IDS: '', DARKROOM_CF_ACCESS_CERTS_URL: '' }).access;
  assert.deepEqual(c, { mode: 'cloudflare-access', teamDomain: TEAM, aud: AUD, owners: [OWNER, 'second@example.com'], serviceTokens: [], certsUrl: `${TEAM}/cdn-cgi/access/certs` });
  assert.equal(loadConfig({ DARKROOM_AUTH: '' }).access, null, 'unset: the password, as before');

  const dir = tmpDir();
  await assert.rejects(startServer({ ...drop('DARKROOM_CF_ACCESS_AUD'), DARKROOM_PORT: '0', DARKROOM_HOME: path.join(dir, 'h'), DARKROOM_MEDIA: path.join(dir, 'm') }), /AUD is required/);
});

test('a valid token gets the app, the API and the stream; the address matches whatever its case', async () => {
  const t = await setup();
  try {
    const tok = token(K1, { email: 'OWNER@example.COM' });
    const page = await get(t, '/', tok);
    assert.equal(page.status, 200);
    assert.match(page.text, /app\.js/, '"/" is the app, not a sign-in page');
    const state = await get(t, '/api/state', tok);
    assert.equal(state.status, 200);
    assert.equal(state.json.auth.mode, 'cloudflare-access');
    const s = await get(t, '/api/settings', tok);
    assert.deepEqual(s.json.access, { email: OWNER, service: false, fresh: true });
    assert.equal(s.json.auth_mode, 'cloudflare-access');
    assert.equal((await send(t, 'POST', '/api/chats', tok)).status, 200);
    assert.equal((await get(t, '/api/no-such-route', tok)).status, 404);
    assert.equal((await get(t, '/media/nope', tok)).status, 404);
    // Writes still come from the public origin only.
    assert.equal((await send(t, 'POST', '/api/chats', tok, {}, { Origin: 'https://evil.example' })).json.error, 'cross_origin');
    // Within the 60-second allowance.
    assert.equal((await get(t, '/api/state', token(K1, { exp: ago(30), iat: ago(4000), nbf: ago(4000) }))).status, 200);
    assert.equal((await get(t, '/api/state', token(K1, { nbf: ago(-30), iat: ago(-30) }))).status, 200);
    assert.equal((await get(t, '/api/state', token(K1, { aud: AUD }))).status, 200, 'aud as a string');
    assert.equal(t.jwks.hits, 1, 'the keys were fetched once and cached');
  } finally { await t.close(); }
});

test('every token that does not pass gets the same 403, with every security header', async () => {
  const t = await setup();
  try {
    const pem = K1.publicKey.export({ type: 'spki', format: 'pem' });
    const good = token(K1);
    const [h, p] = good.split('.');
    const otherClaims = token(K1, { email: 'intruder@example.com' }).split('.')[1];
    const cases = {
      'no header': null,
      'not a token': 'abc',
      'empty parts': '..',
      'signature from another key': token(STRANGER),
      'claims swapped under a valid signature': `${h}.${otherClaims}.${good.split('.')[2]}`,
      'signature cut off': `${h}.${p}.`,
      'unknown kid': token(K2),
      'no kid': token(K1, {}, { header: { kid: undefined } }),
      'alg none': token(K1, {}, { header: { alg: 'none' }, sign: () => '' }),
      'alg HS256 keyed with the public key': token(K1, {}, { header: { alg: 'HS256' }, sign: (i) => crypto.createHmac('sha256', pem).update(i).digest('base64url') }),
      'alg RS512': token(K1, {}, { header: { alg: 'RS512' }, sign: (i) => crypto.sign('RSA-SHA512', Buffer.from(i), K1.privateKey).toString('base64url') }),
      expired: token(K1, { exp: ago(61), iat: ago(4000), nbf: ago(4000) }),
      'no exp': token(K1, { exp: undefined }),
      'nbf in the future': token(K1, { nbf: ago(-120) }),
      'iat in the future': token(K1, { iat: ago(-120) }),
      'wrong iss': token(K1, { iss: 'https://other.cloudflareaccess.com' }),
      'wrong aud': token(K1, { aud: ['some-other-app'] }),
      'wrong type': token(K1, { type: 'org' }),
      'address not on the list': token(K1, { email: 'intruder@example.com' }),
      'no address and no service token': token(K1, { email: undefined }),
      'service token not on the list': serviceToken(K1, 'other-client-id.access'),
    };
    const bodies = new Set();
    for (const [label, tok] of Object.entries(cases)) {
      for (const [method, p] of [['GET', '/api/state'], ['GET', '/'], ['POST', '/api/chats']]) {
        const r = method === 'GET' ? await get(t, p, tok) : await send(t, method, p, tok);
        assert.equal(r.status, 403, `${label}: ${method} ${p}`);
        assertHardened(r, `${label}: ${method} ${p}`);
        bodies.add(r.text);
      }
    }
    // Only the header counts: the token as Access's cookie gets nothing.
    const cookie = await get(t, '/api/state', null, { Cookie: `CF_Authorization=${good}` });
    assert.equal(cookie.status, 403);
    bodies.add(cookie.text);
    // A bad token, a missing route: the same answer, nothing tells what exists.
    bodies.add((await get(t, '/no/such/path', 'abc')).text);
    assert.deepEqual([...bodies], [DENIED]);
    const head = await raw(t.port, { method: 'HEAD', path: '/app.js', headers: remote(null) });
    assert.equal(head.status, 403);
    assertHardened(head, 'HEAD');

    // The log has reason codes, never a token.
    await new Promise((r) => setTimeout(r, 100));
    const logText = fs.readFileSync(path.join(t.app.cfg.logDir, 'darkroom.log'), 'utf8');
    for (const code of ['missing', 'malformed', 'signature', 'kid', 'alg', 'expired', 'not_yet_valid', 'iss', 'aud', 'type', 'identity']) {
      assert.match(logText, new RegExp(`"event":"access_denied","code":"${code}"`), code);
    }
    assert.ok(!logText.includes(good.split('.')[0]), 'no token in the log');
  } finally { await t.close(); }
});

test('service tokens: only the ones on the list get in', async () => {
  const t = await setup();
  try {
    const r = await get(t, '/api/state', serviceToken(K1));
    assert.equal(r.status, 200);
    assert.deepEqual((await get(t, '/api/settings', serviceToken(K1))).json.access, { email: null, service: true, fresh: false });
    assert.equal((await get(t, '/api/state', serviceToken(K1, 'other-client-id.access'))).text, DENIED);
  } finally { await t.close(); }

  const none = await setup({ extra: { DARKROOM_CF_ACCESS_SERVICE_TOKEN_IDS: '' } });
  try {
    assert.equal((await get(none, '/api/state', serviceToken(K1))).text, DENIED, 'none allowed by default');
    assert.equal((await get(none, '/api/state', token(K1))).status, 200);
  } finally { await none.close(); }
});

test('signing keys: an unknown kid fetches them again, at most once a minute; a dropped key stops working', async () => {
  const jwks = await startFakeJwks([K1]);
  let now = Date.now();
  const v = createAccessVerifier(loadConfig(settings(jwks)).access, { now: () => now });
  try {
    assert.equal((await v.verify(token(K1))).ok, true);
    assert.equal(jwks.hits, 1);
    jwks.publish([K1, K2]); // Access rotates: the new key appears
    now += 10_000;
    assert.equal((await v.verify(token(K2))).reason, 'kid', 'too soon to fetch again');
    assert.equal((await v.verify(token(makeKey('kid-x')))).reason, 'kid');
    assert.equal(jwks.hits, 1, 'no fetch inside the minute, however many unknown kids');
    now += 50_000;
    const [a, b] = await Promise.all([v.verify(token(K2)), v.verify(token(K2))]);
    assert.ok(a.ok && b.ok, 'the new key is fetched and accepted');
    assert.equal(jwks.hits, 2, 'one fetch for both');
    assert.equal((await v.verify(token(K1))).ok, true, 'the old one still works while Access lists it');

    jwks.publish([K2]); // ... and drops the old one
    now += 60_000;
    assert.equal((await v.verify(token(makeKey('kid-y')))).reason, 'kid');
    assert.equal(jwks.hits, 3);
    assert.equal((await v.verify(token(K1))).reason, 'kid', 'a key no longer listed is not trusted');
    assert.equal(v.keyCount(), 1);
  } finally { await jwks.close(); }
});

test('signing keys unreachable: 503 with nothing cached, cached keys keep working', async () => {
  const jwks = await startFakeJwks([K1]);
  jwks.state.down = true;
  let now = Date.now();
  const v = createAccessVerifier(loadConfig(settings(jwks)).access, { now: () => now });
  const sawSignal = [];
  const v2 = createAccessVerifier(loadConfig(settings(jwks)).access, { fetchImpl: (url, opts) => { sawSignal.push(opts.signal instanceof AbortSignal); return fetch(url, opts); } });
  try {
    assert.deepEqual(await v.verify(token(K1)), { ok: false, status: 503, reason: 'jwks_unavailable' });
    jwks.state.down = false;
    now += 30_000;
    assert.equal((await v.verify(token(K1))).status, 503, 'still nothing cached, and not a minute yet');
    assert.equal(jwks.hits, 1);
    now += 30_000;
    assert.equal((await v.verify(token(K1))).ok, true, 'a minute later it fetches again');
    await v2.verify(token(K1));
    assert.deepEqual(sawSignal, [true], 'the fetch has a time limit');
  } finally { await jwks.close(); }

  // Through the server.
  const t = await setup({ down: true });
  try {
    const r = await get(t, '/api/state', token(K1));
    assert.equal(r.status, 503);
    assert.deepEqual(r.json, { error: 'access_unavailable' });
    assertHardened(r, '503');
    assert.equal((await get(t, '/api/state', null)).text, DENIED, 'no token needs no keys: still 403');
    assert.equal((await get(t, '/api/state', token(K1, {}, { header: { alg: 'none' }, sign: () => '' }))).text, DENIED);
  } finally { await t.close(); }

  const c = await setup();
  try {
    assert.equal((await get(c, '/api/state', token(K1))).status, 200);
    c.jwks.state.down = true;
    assert.equal((await get(c, '/api/state', token(K1))).status, 200, 'the cached key keeps working');
    assert.equal((await get(c, '/api/state', token(K2))).text, DENIED, 'an unknown kid with keys cached is a 403');
  } finally { await c.close(); }
});

test('the password, its sign-in and first-run pairing are gone (404); this machine needs a token too (403)', async () => {
  const t = await setup();
  try {
    const tok = token(K1);
    const gone = [['POST', '/api/auth/login', { password: 'whatever-it-is' }], ['PUT', '/api/settings/password', { password: 'a-new-long-password' }],
      ['POST', '/api/setup/request', { password: 'a-new-long-password' }], ['POST', '/api/setup/status', { handle: 'x' }], ['POST', '/api/auth/lock', {}]];
    for (const [method, p, body] of gone) {
      const r = await send(t, method, p, tok, body);
      assert.equal(r.status, 404, `${method} ${p}`);
      assert.equal((await send(t, method, p, null, body)).text, DENIED, `${method} ${p} without a token`);
    }
    for (const p of ['/login.html', '/login.js']) assert.equal((await get(t, p, tok)).status, 404, p);
    assert.ok(!t.app.auth.passwordSet());
    // The idle lock is off and its switch does nothing.
    assert.equal(t.app.auth.lock(), false);
    await send(t, 'PUT', '/api/settings', tok, { idle_lock: false });
    assert.equal(t.app.store.getSetting('idle_lock'), undefined);

    // This machine, straight to 127.0.0.1: no token, no way in, whatever the path.
    for (const [method, p] of [['GET', '/'], ['GET', '/api/state'], ['GET', '/login.html'], ['GET', '/api/events'], ['POST', '/api/auth/login'], ['PUT', '/api/settings/password']]) {
      const headers = method === 'GET' ? {} : { ...W, Origin: `http://127.0.0.1:${t.port}` };
      const r = await raw(t.port, { method, path: p, headers, body: method === 'GET' ? undefined : { password: 'a-new-long-password' } });
      assert.equal(r.status, 403, `local ${method} ${p}`);
      assert.equal(r.text, DENIED);
      assertHardened(r, `local ${method} ${p}`);
    }
    assert.ok(!t.app.auth.passwordSet(), 'nothing set a password');
    // A password and a session left over from password mode count for nothing.
    t.app.auth.setPassword('left-over-password');
    const cookie = t.app.auth.issueCookie({ headers: {} }).split(';')[0];
    assert.equal((await raw(t.port, { headers: { Cookie: cookie } })).text, DENIED);
    assert.equal((await get(t, '/api/state', null, { Cookie: cookie })).text, DENIED);
    assert.equal((await send(t, 'POST', '/api/auth/login', tok, { password: 'left-over-password' })).status, 404);
    // Forwarding headers from this machine are no shortcut either.
    assert.equal((await raw(t.port, { headers: { 'X-Forwarded-For': '127.0.0.1' } })).status, 421);

    // The first-run script refuses, even without the server's settings (the server recorded its mode).
    let out;
    try {
      execFileSync(process.execPath, [path.join(SCRIPTS, 'setup.mjs'), 'open'], { env: { ...process.env, DARKROOM_HOME: t.app.cfg.dataDir, DARKROOM_PUBLIC_URL: '', DARKROOM_AUTH: '' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      assert.fail('setup.mjs should refuse');
    } catch (e) { out = { code: e.status, text: `${e.stdout}${e.stderr}` }; }
    assert.equal(out.code, 1);
    assert.match(out.text, /Cloudflare Access/);
    assert.equal(t.app.store.getSetting('setup_open_until'), undefined);
  } finally { await t.close(); }
});

test('changing the Venice key: a Google sign-in in the last ten minutes, never a service token', async () => {
  const t = await setup();
  try {
    const stale = token(K1, { iat: ago(11 * 60), nbf: ago(11 * 60) });
    assert.equal((await get(t, '/api/settings', stale)).json.access.fresh, false);
    for (const method of ['PUT', 'DELETE']) {
      const r = await send(t, method, '/api/settings/venice-key', stale, { key: KEY });
      assert.equal(r.status, 403, method);
      assert.equal(r.json.error, 'reauth_required');
      assert.match(r.json.message, /Google/);
      assertHardened(r, `${method} reauth`);
    }
    assert.equal(t.app.secrets.keyStatus().set, false);

    for (const method of ['PUT', 'DELETE']) {
      const r = await send(t, method, '/api/settings/venice-key', serviceToken(K1), { key: KEY });
      assert.equal(r.status, 403, `service token ${method}`);
      assert.equal(r.json.error, 'owner_only');
    }
    assert.equal(t.app.secrets.keyStatus().set, false);

    const fresh = token(K1, { iat: ago(9 * 60), nbf: ago(9 * 60) });
    const put = await send(t, 'PUT', '/api/settings/venice-key', fresh, { key: KEY }); // no current password needed
    assert.equal(put.status, 200);
    assert.deepEqual(put.json.venice_key, { set: true, tail: 'k3Qa' });
    assert.equal((await send(t, 'DELETE', '/api/settings/venice-key', stale)).json.error, 'reauth_required');
    assert.equal(t.app.secrets.keyStatus().set, true, 'a stale sign-in cannot clear it either');
    assert.equal((await send(t, 'POST', '/api/settings/venice-key/test', serviceToken(K1))).status, 200, 'testing the key is not changing it');
    assert.equal((await send(t, 'DELETE', '/api/settings/venice-key', fresh)).status, 200);
    assert.equal(t.app.secrets.keyStatus().set, false);
  } finally { await t.close(); }
});

test('the live stream ends when its token does', async () => {
  const t = await setup();
  try {
    // Expired 58 s ago by its own clock: inside the 60-second allowance for another 1–2 seconds.
    const tok = token(K1, { exp: ago(58), iat: ago(4000), nbf: ago(4000) });
    const started = Date.now();
    const ended = await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port: t.port, path: '/api/events', headers: remote(tok) }, (res) => {
        assert.equal(res.statusCode, 200);
        res.resume();
        res.on('end', () => resolve(Date.now() - started));
      });
      req.on('error', reject);
      setTimeout(() => { req.destroy(); reject(new Error('the stream outlived its token')); }, 5000);
    });
    assert.ok(ended > 800 && ended < 4000, `ended after ${ended} ms`);
  } finally { await t.close(); }
});

test('without DARKROOM_AUTH nothing changes: password mode, and no mode recorded', async () => {
  const t = await boot({ env: { DARKROOM_PUBLIC_URL: PUBLIC } });
  try {
    assert.equal((await t.api('GET', '/api/state')).json.auth.mode, 'password');
    assert.equal(t.app.store.getSetting('auth_mode'), undefined);
    assert.equal((await get(t, '/api/state', token(K1))).json.error, 'setup_required', 'a token means nothing here');
  } finally { await t.close(); }
});
