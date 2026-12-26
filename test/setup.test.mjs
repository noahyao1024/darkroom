// First run over the internet with a pairing code (design §14.4), driven through the real CLI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { boot } from './server-helpers.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'setup.mjs');
const PUBLIC = 'https://darkroom.example.com';
const env = { DARKROOM_PUBLIC_URL: PUBLIC };
const W = { 'Content-Type': 'application/json', 'X-Darkroom': '1' };
const PW_A = 'owner-picked-this-one';
const PW_B = 'somebody-else-tried-this';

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
const remote = (ip, extra = {}) => ({ Host: 'darkroom.example.com', 'X-Forwarded-For': ip, 'X-Forwarded-Proto': 'https', 'User-Agent': 'TestPhone/1.0', ...extra });
const post = (t, p, ip, body, extra) => raw(t.port, { method: 'POST', path: p, headers: { ...remote(ip, extra), ...W, Origin: PUBLIC }, body });
const ask = (t, ip, password, extra) => post(t, '/api/setup/request', ip, { password }, extra);
const poll = (t, ip, handle) => post(t, '/api/setup/status', ip, { handle });
/** What any other path answers a visitor who is not signed in. */
const missing = async (t, ip) => {
  const r = await raw(t.port, { path: '/no/such/path', headers: remote(ip) });
  return [r.status, r.text];
};

/** Run scripts/setup.mjs against the test server's data. Returns { code, out }. */
function cli(t, ...args) {
  try {
    const out = execFileSync(process.execPath, [SCRIPT, ...args], { env: { ...process.env, DARKROOM_HOME: t.app.cfg.dataDir, DARKROOM_PUBLIC_URL: '' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { code: 0, out };
  } catch (e) { return { code: e.status, out: `${e.stdout}${e.stderr}` }; }
}

test('window not open: setup requests are 403 and the page says only that setup is not done', async () => {
  const t = await boot({ env });
  try {
    const r = await ask(t, '203.0.113.1', PW_A);
    assert.equal(r.status, 403);
    assert.equal(r.json.error, 'setup_closed');
    assert.deepEqual((await raw(t.port, { headers: remote('203.0.113.1') })).json, { error: 'setup_required', setup_open: false });
    assert.equal(cli(t, 'status').out.trim().split('\n')[0], '首次设置没有开放。');

    assert.equal(cli(t, 'open', '--hours', '2').code, 0);
    assert.deepEqual((await raw(t.port, { headers: remote('203.0.113.1') })).json, { error: 'setup_required', setup_open: true });
    // Open, a remote visitor still gets no data and cannot log in; only the setup calls answer.
    assert.equal((await post(t, '/api/auth/login', '203.0.113.1', { password: PW_A })).status, 403);
    assert.equal((await raw(t.port, { path: '/api/chats', headers: remote('203.0.113.1') })).status, 403);
    assert.equal((await ask(t, '203.0.113.1', 'too-short')).json.error, 'password_short');

    assert.equal(cli(t, 'close').code, 0);
    assert.equal((await ask(t, '203.0.113.1', PW_A)).status, 403, 'closed again');
  } finally { await t.close(); }
});

test('limits: 3 per address per hour, 3 pending at most; a request expires after 30 minutes', async () => {
  const t = await boot({ env });
  try {
    cli(t, 'open');
    for (let i = 0; i < 3; i++) assert.equal((await ask(t, '203.0.113.5', `${PW_A}-${i}`)).status, 200);
    const fourth = await ask(t, '203.0.113.5', PW_A);
    assert.equal(fourth.status, 429);
    assert.equal(fourth.json.error, 'too_many_requests');
    const full = await ask(t, '203.0.113.6', PW_A);
    assert.equal(full.status, 429);
    assert.equal(full.json.error, 'setup_full');

    const status = cli(t, 'status').out;
    assert.match(status, /待确认 3 条/);
    assert.match(status, /\d{3}-\d{3}  .*203\.0\.113\.5 · TestPhone\/1\.0/);
    assert.ok(!status.includes(PW_A) && !/scrypt/.test(status), 'no secrets in status');

    // Make them all 31 minutes old: expired, so a new address may ask again.
    const old = Date.now() - 31 * 60_000;
    t.app.store.db.prepare('UPDATE setup_requests SET created_at = ?, expires_at = ?').run(old, old + 30 * 60_000);
    assert.match(cli(t, 'status').out, /没有待确认的请求/);
    const fresh = await ask(t, '203.0.113.6', PW_A);
    assert.equal(fresh.status, 200);
    assert.equal((await ask(t, '203.0.113.5', PW_A)).status, 429, 'expired requests still count for their address within the hour');
  } finally { await t.close(); }
});

test('an expired request cannot be confirmed and its browser hears "expired"', async () => {
  const t = await boot({ env });
  try {
    cli(t, 'open');
    const r = (await ask(t, '203.0.113.7', PW_A)).json;
    assert.match(r.code, /^\d{3}-\d{3}$/);
    assert.match(r.handle, /^[\w-]{43}$/);
    assert.ok(r.expires_at - Date.now() > 29 * 60_000 && r.expires_at - Date.now() <= 30 * 60_000);
    assert.equal((await poll(t, '203.0.113.7', r.handle)).json.status, 'pending');
    t.app.store.db.prepare('UPDATE setup_requests SET expires_at = ?').run(Date.now() - 1);
    assert.equal((await poll(t, '203.0.113.7', r.handle)).json.status, 'expired');
    const c = cli(t, 'confirm', r.code);
    assert.equal(c.code, 1);
    assert.match(c.out, /找不到这个配对码/);
    assert.equal(t.app.auth.passwordSet(), false);
  } finally { await t.close(); }
});

test('confirm: only the browser holding the handle gets a session, once; the rest are dropped; then setup is closed', async () => {
  const t = await boot({ env });
  try {
    cli(t, 'open');
    const a = (await ask(t, '203.0.113.10', PW_A)).json;
    const b = (await ask(t, '198.51.100.20', PW_B)).json;
    assert.notEqual(a.code, b.code);
    assert.equal(cli(t, 'confirm', 'not-a-code').code, 1);

    const c = cli(t, 'confirm', a.code.replace('-', ''));
    assert.equal(c.code, 0, c.out);
    assert.match(c.out, new RegExp(`已确认 ${a.code}：.*203\\.0\\.113\\.10 · TestPhone/1\\.0`));
    assert.match(c.out, /丢弃了 1 条/);
    assert.ok(t.app.auth.passwordSet());
    assert.equal(t.app.store.getSetting('password_remote_ok'), true);
    assert.equal(t.app.store.getSetting('setup_open_until', null), null, 'the window closed');
    assert.deepEqual(t.app.store.db.prepare('SELECT password_hash FROM setup_requests').all().map((r) => r.password_hash), [''],
      'only the confirmed row is left, without the hash: it lives on as the password');
    const early = await ask(t, '203.0.113.13', PW_B);
    assert.equal(early.status, 403, 'confirmed and waiting to be claimed: a new request is refused');
    assert.equal(early.json.error, 'setup_closed');

    // Someone who only saw the code has nothing: the code is not a handle and not the password.
    assert.equal((await poll(t, '198.51.100.99', a.code)).json.status, 'unknown');
    assert.equal((await post(t, '/api/auth/login', '198.51.100.99', { password: a.code })).status, 401);
    assert.equal((await poll(t, '198.51.100.20', b.handle)).json.status, 'unknown', 'the other request was dropped');

    const first = await poll(t, '203.0.113.10', a.handle);
    assert.equal(first.json.status, 'confirmed');
    const set = first.headers['set-cookie'][0];
    assert.match(set, /^__Host-darkroom_session=[\w.-]+; Secure; HttpOnly; SameSite=Strict; Path=\/; Max-Age=604800$/);
    const Cookie = set.split(';')[0];
    assert.equal((await raw(t.port, { headers: remote('203.0.113.10', { Cookie }) })).status, 200, 'signed in');
    // Claimed: nothing waits any more, so to a visitor who is not signed in the setup calls are like any
    // other path, and the handle gets no second cookie.
    const second = await poll(t, '203.0.113.10', a.handle);
    assert.equal(second.headers['set-cookie'], undefined, 'only once');
    assert.deepEqual([second.status, second.text], await missing(t, '203.0.113.10'));
    const after = await ask(t, '203.0.113.13', PW_B);
    assert.deepEqual([after.status, after.text], await missing(t, '203.0.113.13'));

    assert.equal((await post(t, '/api/auth/login', '203.0.113.11', { password: PW_A })).status, 200, 'the password is the one typed in the browser');
    assert.equal((await post(t, '/api/auth/login', '203.0.113.12', { password: PW_B })).status, 401);

    assert.equal((await ask(t, '203.0.113.13', PW_B, { Cookie })).status, 403, 'signed in: no more setup requests once a password exists');
    assert.equal((await t.api('POST', '/api/setup/request', { password: PW_B })).status, 403, 'nor from this machine');
    assert.equal(cli(t, 'open').code, 1, 'and it cannot be reopened while the password is set');
    assert.equal(cli(t, 'confirm', b.code).code, 1);
  } finally { await t.close(); }
});

test('confirmed but never claimed: after 30 minutes the setup calls are the same 401 as any other path', async () => {
  const t = await boot({ env });
  try {
    cli(t, 'open');
    const a = (await ask(t, '203.0.113.20', PW_A)).json;
    assert.equal(cli(t, 'confirm', a.code).code, 0);
    assert.equal((await poll(t, '198.51.100.40', 'z'.repeat(43))).json.status, 'unknown', 'within 30 minutes the call answers');
    const old = Date.now() - 31 * 60_000;
    t.app.store.db.prepare('UPDATE setup_requests SET confirmed_at = ?').run(old);
    const status = await poll(t, '203.0.113.20', a.handle);
    assert.deepEqual([status.status, status.text], await missing(t, '203.0.113.20'));
    assert.equal(status.headers['set-cookie'], undefined);
    const request = await ask(t, '203.0.113.21', PW_B);
    assert.deepEqual([request.status, request.text], await missing(t, '203.0.113.21'));
    assert.equal((await post(t, '/api/auth/login', '203.0.113.22', { password: PW_A })).status, 200, 'the password still works');
  } finally { await t.close(); }
});

test('wrong handles count against the attempt limits', async () => {
  const t = await boot({ env });
  try {
    cli(t, 'open');
    const ip = '203.0.113.30';
    for (let i = 0; i < 4; i++) assert.equal((await poll(t, ip, `${'x'.repeat(42)}${i}`)).json.status, 'unknown');
    const fifth = await poll(t, ip, 'y'.repeat(43));
    assert.equal(fifth.status, 429);
    assert.equal((await ask(t, ip, PW_A)).status, 429, 'and that address cannot ask for setup either');
    assert.equal((await ask(t, '203.0.113.31', PW_A)).status, 200);
  } finally { await t.close(); }
});
