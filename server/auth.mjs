// Access and safety (design §8): Host check, who counts as "this Mac", the password, sessions, lock.
// Public mode (design §14.2) replaces the Host and LAN rules with "local" / "remote" / 421.
import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createLimiter } from './limiter.mjs';
import { createAccessVerifier, HEADER as ACCESS_HEADER } from './access.mjs';

export const COOKIE = 'darkroom_session';
export const PUBLIC_COOKIE = '__Host-darkroom_session';
export const PUBLIC_PASSWORD_MIN = 12;
const SESSION_MAX_AGE_S = 30 * 24 * 3600;
const PUBLIC_MAX_AGE_S = 7 * 24 * 3600;
const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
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

// How many password checks reached scrypt. Tests use it to prove a locked attempt never does.
export const stats = { verify: 0 };

export function verifyPassword(password, stored) {
  const [alg, N, r, p, salt, hash] = String(stored || '').split('$');
  if (alg !== 'scrypt' || !hash) return false;
  stats.verify += 1;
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

function parseHost(raw) {
  const m = /^(\[[0-9a-f:.]+\]|[^:]+)(?::(\d+))?$/.exec(String(raw || '').toLowerCase());
  return m ? { name: m[1], port: m[2] ? Number(m[2]) : null } : null;
}

/**
 * deps: { store, secrets: { get(), update(patch) }, port(): number, allowedHosts?: string[], trustProxy?: boolean,
 *         publicUrl?: { origin, host, hostname, port }, access?: config.access (design §14.8) }
 */
export function createAuth({ store, secrets, port, allowedHosts = [], trustProxy = false, publicUrl = null, access = null }) {
  const pub = publicUrl;
  const verifier = access ? createAccessVerifier(access) : null;
  const cookieName = pub ? PUBLIC_COOKIE : COOKIE;
  const maxAgeS = pub ? PUBLIC_MAX_AGE_S : SESSION_MAX_AGE_S;
  const limiter = createLimiter();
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
  const remoteOk = () => store.getSetting('password_remote_ok', false) === true;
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

  /** The client address the proxy saw: the last X-Forwarded-For item (the proxy overwrites the header). */
  function forwardedIp(req) {
    const last = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim().replace(/^\[|\]$/g, '');
    return net.isIP(strip(last)) ? strip(last).toLowerCase() : null;
  }

  /**
   * Public mode: every request is "local" (this machine, straight to 127.0.0.1, no forwarding headers,
   * a loopback Host with our port) or "remote" (from the proxy on this machine: the public Host,
   * X-Forwarded-Proto https and X-Forwarded-For). Anything else is null → 421 (design §14.2 row 1).
   */
  function classify(req) {
    if (!isLoopback(req.socket.remoteAddress)) return null;
    if (!forwarded(req)) {
      const h = parseHost(req.headers.host);
      return h && LOOPBACK_NAMES.has(h.name) && h.port === port() ? 'local' : null;
    }
    const host = String(req.headers.host || '').toLowerCase();
    const hostOk = host === pub.host || (!pub.port && host === `${pub.hostname}:443`);
    const proto = String(req.headers['x-forwarded-proto'] || '').trim().toLowerCase();
    return hostOk && proto === 'https' && forwardedIp(req) ? 'remote' : null;
  }
  const kinds = new WeakMap();
  const kindOf = (req) => {
    if (!kinds.has(req)) kinds.set(req, classify(req));
    return kinds.get(req);
  };

  const isRemote = (req) => !!pub && kindOf(req) === 'remote';
  const isHttps = (req) => (pub ? isRemote(req) : trustProxy && String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https');
  const isLocal = (req) => (pub ? kindOf(req) === 'local' : isLoopback(req.socket.remoteAddress) && !forwarded(req));
  const addressAllowed = (req) => isPrivate(req.socket.remoteAddress) || (trustProxy && isAllowedHost(req));
  const clientIp = (req) => (isRemote(req) ? forwardedIp(req) : strip(req.socket.remoteAddress));

  function session(req) {
    const v = parseCookies(req.headers.cookie)[cookieName];
    if (!v) return null;
    const [iat, nonce, sig] = v.split('.');
    if (!iat || !nonce || !sig) return null;
    const want = sign(`${iat}.${nonce}`);
    if (want.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig))) return null;
    const t = Number(iat);
    if (!(t >= epoch()) || Date.now() - t > maxAgeS * 1000) return null;
    // A password too short for the internet keeps remote visitors out, sessions included.
    if (isRemote(req) && !remoteOk()) return null;
    return { iat: t };
  }

  function issueCookie(req) {
    const iat = String(Math.max(Date.now(), epoch()));
    const nonce = crypto.randomBytes(12).toString('base64url');
    const value = `${iat}.${nonce}.${sign(`${iat}.${nonce}`)}`;
    if (pub) return `${PUBLIC_COOKIE}=${value}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=${PUBLIC_MAX_AGE_S}`;
    const secure = isHttps(req) ? '; Secure' : '';
    return `${COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_AGE_S}${secure}`;
  }

  /**
   * Who may use the API. Once a password exists, everyone needs a session, this Mac included.
   * Before that only this Mac gets in, and the page makes setting one the first step.
   */
  function authenticate(req) {
    const local = isLocal(req);
    // Cloudflare Access mode: sessions and the password count for nothing (see checkAccess).
    if (verifier) return { ok: false, local, status: 403, code: 'access_denied' };
    if (!passwordSet()) {
      if (local) return { ok: true, local };
      return isRemote(req) ? { ok: false, local, status: 403, code: 'setup_required' } : { ok: false, local, status: 401, code: 'login_required' };
    }
    if (session(req)) return { ok: true, local };
    return { ok: false, local, status: 401, code: local ? 'locked' : 'login_required' };
  }

  /**
   * Cloudflare Access mode: the token on this request, checked once per request. Only the header
   * counts, never the CF_Authorization cookie, and a request from this machine needs one too.
   */
  const accessResults = new WeakMap();
  function checkAccess(req) {
    if (!accessResults.has(req)) {
      const raw = req.headers[ACCESS_HEADER];
      accessResults.set(req, verifier.verify(Array.isArray(raw) ? '' : raw).then((r) => ({ ...r, local: isLocal(req) })));
    }
    return accessResults.get(req);
  }

  /** Sign every device out; the next request from anywhere needs the password again. */
  function lock() {
    if (verifier || !passwordSet()) return false;
    store.setSetting('auth_epoch', Date.now());
    for (const fn of onLockListeners) fn();
    return true;
  }

  const tooMany = (b) => ({ ok: false, status: 429, code: 'too_many_attempts', retry_after: b.retry_after });

  /** Public mode login: the limiter runs first, so a blocked attempt never reaches scrypt. */
  function loginPublic(req, password) {
    const remote = isRemote(req);
    const ip = clientIp(req);
    const b = limiter.blocked(ip, { remote });
    if (b) return tooMany(b);
    if (!passwordSet()) return { ok: false, status: 400, code: 'no_password' };
    if (!verifyPassword(password, store.getSetting('password_hash'))) {
      const locked = limiter.fail(ip, { remote });
      return locked ? tooMany(locked) : { ok: false, status: 401, code: 'wrong_password' };
    }
    limiter.succeed(ip);
    if (remote && !remoteOk()) return { ok: false, status: 403, code: 'password_too_short' };
    lastActivity = Date.now();
    return { ok: true, cookie: issueCookie(req) };
  }

  /** Public mode: the current password again before changing the password or the key (design §14.2 row 6). */
  function confirmPassword(req, password) {
    if (typeof password !== 'string' || !password) return { ok: false, status: 403, code: 'current_password_required' };
    const remote = isRemote(req);
    const ip = clientIp(req);
    const b = limiter.blocked(ip, { remote });
    if (b) return tooMany(b);
    if (!verifyPassword(password, store.getSetting('password_hash'))) {
      const locked = limiter.fail(ip, { remote });
      return locked ? tooMany(locked) : { ok: false, status: 403, code: 'wrong_password' };
    }
    limiter.succeed(ip);
    return { ok: true };
  }

  function login(req, password) {
    if (pub) return loginPublic(req, password);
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
    store.setSetting('password_remote_ok', password.length >= PUBLIC_PASSWORD_MIN);
    store.setSetting('auth_epoch', Date.now()); // signs everyone out
    for (const fn of onLockListeners) fn();
  }

  // "闲置 30 分钟后锁定". Not in Cloudflare Access mode: Access owns the session there.
  const idleTimer = verifier ? null : setInterval(() => {
    if (store.getSetting('idle_lock', true) && passwordSet() && Date.now() - lastActivity > IDLE_MS && store.getSetting('auth_epoch', 0) < lastActivity) lock();
  }, 30_000);
  idleTimer?.unref();

  return {
    checkHost, isAllowedHost, isHttps, isLocal, addressAllowed, authenticate, login, lock, setPassword, issueCookie,
    passwordSet, confirmPassword, clientIp, isRemote, limiter, checkAccess,
    classify: kindOf,
    publicMode: !!pub,
    accessMode: !!verifier,
    freshSignIn: (r) => !!verifier?.fresh(r),
    publicOrigin: pub?.origin || null,
    touch: () => { lastActivity = Date.now(); },
    onLock: (fn) => onLockListeners.add(fn),
    refreshHosts: () => { hosts = localHostnames(); },
    hosts: () => hosts,
    stop: () => { clearInterval(hostTimer); clearInterval(idleTimer); },
  };
}
