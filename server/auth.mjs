// Access and safety (design §8): Host check, who counts as "this Mac", the password, sessions, lock.
import crypto from 'node:crypto';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

export const COOKIE = 'darkroom_session';
const SESSION_MAX_AGE_S = 30 * 24 * 3600;
const IDLE_MS = 30 * 60_000;
const FAIL_LIMIT = 5;
const FAIL_LOCK_MS = 60_000;
const FORWARD_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'x-real-ip', 'via'];

const strip = (addr = '') => addr.replace(/^::ffff:/i, '');

export function isLoopback(addr) {
  const a = strip(addr);
  return a === '::1' || /^127\./.test(a);
}

export function isPrivate(addr) {
  const a = strip(addr).toLowerCase();
  if (isLoopback(a)) return true;
  if (/^10\./.test(a) || /^192\.168\./.test(a)) return true;
  const m = /^172\.(\d+)\./.exec(a);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  if (/^169\.254\./.test(a)) return true;
  return /^f[cd][0-9a-f]{2}:/.test(a) || /^fe[89ab][0-9a-f]:/.test(a);
}

/** Every name this Mac answers to: loopback names, its .local names and its private IPs. */
export function localHostnames() {
  const names = new Set(['localhost', '127.0.0.1', '[::1]']);
  const h = os.hostname().toLowerCase();
  names.add(h);
  names.add(h.replace(/\.local$/, '') + '.local');
  try {
    const lhn = execFileSync('/usr/sbin/scutil', ['--get', 'LocalHostName'], { encoding: 'utf8', timeout: 2000 }).trim().toLowerCase();
    if (lhn) names.add(`${lhn}.local`);
  } catch { /* not macOS or not set */ }
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (!isPrivate(ni.address)) continue;
      names.add(ni.family === 'IPv6' ? `[${ni.address.split('%')[0].toLowerCase()}]` : ni.address);
    }
  }
  return names;
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(password, stored) {
  const [alg, N, r, p, salt, hash] = String(stored || '').split('$');
  if (alg !== 'scrypt' || !hash) return false;
  const want = Buffer.from(hash, 'base64');
  const got = crypto.scryptSync(String(password), Buffer.from(salt, 'base64'), want.length, { N: Number(N), r: Number(r), p: Number(p) });
  return crypto.timingSafeEqual(want, got);
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

/**
 * deps: { store, secrets: { get(), update(patch) }, port(): number, allowedHosts?: string[], trustProxy?: boolean }
 */
export function createAuth({ store, secrets, port, allowedHosts = [], trustProxy = false }) {
  let hosts = localHostnames();
  const extraHosts = new Set(allowedHosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean));
  const hostTimer = setInterval(() => { hosts = localHostnames(); }, 60_000);
  hostTimer.unref();
  const failures = new Map(); // ip → { count, until }
  let lastActivity = Date.now();
  const onLockListeners = new Set();

  const secret = () => {
    let s = secrets.get().session_secret;
    if (!s) { s = crypto.randomBytes(32).toString('base64'); secrets.update({ session_secret: s }); }
    return s;
  };
  const sign = (payload) => crypto.createHmac('sha256', secret()).update(payload).digest('base64url');
  const passwordSet = () => !!store.getSetting('password_hash');
  const epoch = () => store.getSetting('auth_epoch', 0);

  function isAllowedHost(req) {
    if (!extraHosts.size) return false;
    const raw = String(req.headers.host || '').toLowerCase();
    const m = /^(\[[0-9a-f:.]+\]|[^:]+)(?::(\d+))?$/.exec(raw);
    if (!m) return false;
    if (extraHosts.has(raw)) return true;
    const p = m[2] ? Number(m[2]) : null;
    return extraHosts.has(m[1]) && (p === null || p === 80 || p === 443 || p === port());
  }

  function checkHost(req) {
    const raw = String(req.headers.host || '').toLowerCase();
    const m = /^(\[[0-9a-f:.]+\]|[^:]+)(?::(\d+))?$/.exec(raw);
    if (!m) return false;
    const p = Number(m[2] || 80);
    return (p === port() && hosts.has(m[1])) || isAllowedHost(req);
  }

  const forwarded = (req) => FORWARD_HEADERS.some((h) => h in req.headers);
  const isHttps = (req) => trustProxy && String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
  const isLocal = (req) => isLoopback(req.socket.remoteAddress) && !forwarded(req);
  const addressAllowed = (req) => isPrivate(req.socket.remoteAddress) || (trustProxy && isAllowedHost(req));

  function session(req) {
    const v = parseCookies(req.headers.cookie)[COOKIE];
    if (!v) return null;
    const [iat, nonce, sig] = v.split('.');
    if (!iat || !nonce || !sig) return null;
    const want = sign(`${iat}.${nonce}`);
    if (want.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig))) return null;
    const t = Number(iat);
    if (!(t >= epoch()) || Date.now() - t > SESSION_MAX_AGE_S * 1000) return null;
    return { iat: t };
  }

  function issueCookie(req) {
    const iat = String(Math.max(Date.now(), epoch()));
    const nonce = crypto.randomBytes(12).toString('base64url');
    const secure = isHttps(req) ? '; Secure' : '';
    return `${COOKIE}=${iat}.${nonce}.${sign(`${iat}.${nonce}`)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_AGE_S}${secure}`;
  }

  /**
   * Who may use the API. Once a password exists, everyone needs a session, this Mac included.
   * Before that only this Mac gets in, and the page makes setting one the first step.
   */
  function authenticate(req) {
    const local = isLocal(req);
    if (!passwordSet()) return local ? { ok: true, local } : { ok: false, local, status: 401, code: 'login_required' };
    if (session(req)) return { ok: true, local };
    return { ok: false, local, status: 401, code: local ? 'locked' : 'login_required' };
  }

  /** Sign every device out; the next request from anywhere needs the password again. */
  function lock() {
    if (!passwordSet()) return false;
    store.setSetting('auth_epoch', Date.now());
    for (const fn of onLockListeners) fn();
    return true;
  }

  function login(req, password) {
    const ip = strip(req.socket.remoteAddress);
    const f = failures.get(ip);
    if (f?.until && f.until > Date.now()) return { ok: false, status: 429, code: 'too_many_attempts', retry_after: Math.ceil((f.until - Date.now()) / 1000) };
    if (!passwordSet()) return { ok: false, status: 400, code: 'no_password' };
    if (!verifyPassword(password, store.getSetting('password_hash'))) {
      const count = (f?.until && f.until <= Date.now() ? 0 : f?.count || 0) + 1;
      failures.set(ip, { count: count >= FAIL_LIMIT ? 0 : count, until: count >= FAIL_LIMIT ? Date.now() + FAIL_LOCK_MS : 0 });
      return { ok: false, status: count >= FAIL_LIMIT ? 429 : 401, code: count >= FAIL_LIMIT ? 'too_many_attempts' : 'wrong_password', retry_after: count >= FAIL_LIMIT ? 60 : undefined };
    }
    failures.delete(ip);
    lastActivity = Date.now();
    return { ok: true, cookie: issueCookie(req) };
  }

  function setPassword(password) {
    store.setSetting('password_hash', hashPassword(password));
    store.setSetting('auth_epoch', Date.now()); // signs everyone out
    for (const fn of onLockListeners) fn();
  }

  // "闲置 30 分钟后锁定"
  const idleTimer = setInterval(() => {
    if (store.getSetting('idle_lock', true) && passwordSet() && Date.now() - lastActivity > IDLE_MS && store.getSetting('auth_epoch', 0) < lastActivity) lock();
  }, 30_000);
  idleTimer.unref();

  return {
    checkHost, isAllowedHost, isHttps, isLocal, addressAllowed, authenticate, login, lock, setPassword, issueCookie,
    passwordSet,
    touch: () => { lastActivity = Date.now(); },
    onLock: (fn) => onLockListeners.add(fn),
    refreshHosts: () => { hosts = localHostnames(); },
    hosts: () => hosts,
    stop: () => { clearInterval(hostTimer); clearInterval(idleTimer); },
  };
}
