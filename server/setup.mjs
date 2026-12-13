// First run over the internet: the pairing code (design §14.4).
// The owner sets the password in their own browser; the page shows a 6-digit code that is not a
// credential. Whoever runs the server confirms that code on the server (scripts/setup.mjs), and only
// the browser holding that request's handle is signed in, once. Used by the API and the CLI.
import crypto from 'node:crypto';
import { hashPassword } from './auth.mjs';

export const SETUP_TTL_MS = 30 * 60_000;
export const MAX_PENDING = 3;
export const PER_IP_PER_HOUR = 3;
const HOUR = 3_600_000;

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const formatCode = (c) => `${c.slice(0, 3)}-${c.slice(3)}`;
const passwordSet = (store) => !!store.getSetting('password_hash');

/** The window is open: no password yet, and the server opened it and it has not run out. */
export const windowOpen = (store, t = Date.now()) => !passwordSet(store) && store.getSetting('setup_open_until', 0) > t;

/**
 * After the password exists, the two setup calls stay reachable for a visitor who is not signed in only
 * while a confirmed request waits for its browser to collect the session (design §14.4).
 */
export const claimOpen = (store, t = Date.now()) => passwordSet(store) && store.claimableSetupRequests(t - SETUP_TTL_MS) > 0;

/** Expired requests stay an hour after they were made, so they still count against their address. */
const purge = (store, t) => store.deleteUnconfirmedSetup({ before: t - HOUR });

export function openWindow(store, hours, t = Date.now()) {
  if (passwordSet(store)) return { error: 'password_set' };
  const until = t + hours * HOUR;
  store.setSetting('setup_open_until', until);
  return { until };
}

/** Close the window and drop every request nobody confirmed. Returns how many were dropped. */
export function closeWindow(store) {
  store.setSetting('setup_open_until', undefined);
  return store.deleteUnconfirmedSetup();
}

/** What `setup.mjs status` shows: nothing secret (no password hash, no handle). */
export function status(store, t = Date.now()) {
  purge(store, t);
  return {
    password_set: passwordSet(store),
    open_until: windowOpen(store, t) ? store.getSetting('setup_open_until') : null,
    pending: store.pendingSetupRequests(t).map((r) => ({ code: formatCode(r.code), created_at: r.created_at, expires_at: r.expires_at, ip: r.ip, ua: r.ua })),
  };
}

/**
 * A browser asks to become the owner. The password is already checked for length.
 * Returns { code, handle, expires_at } or { error: 'closed' | 'rate' | 'full' }.
 */
export function createRequest(store, { password, ip, ua }, t = Date.now()) {
  const refuse = () => {
    if (!windowOpen(store, t)) return { error: 'closed' };
    if (store.setupRequestsFrom(ip, t - HOUR) >= PER_IP_PER_HOUR) return { error: 'rate' };
    if (store.pendingSetupRequests(t).length >= MAX_PENDING) return { error: 'full' };
    return null;
  };
  purge(store, t);
  const early = refuse(); // a refused request costs no scrypt
  if (early) return early;
  const password_hash = hashPassword(password); // slow: outside the transaction
  return store.tx(() => {
    const late = refuse(); // again, under the write lock
    if (late) return late;
    const pending = store.pendingSetupRequests(t);
    let code;
    do code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0'); while (pending.some((r) => r.code === code));
    const handle = crypto.randomBytes(32).toString('base64url');
    const expires_at = t + SETUP_TTL_MS;
    store.addSetupRequest({ code, password_hash, handle_hash: sha256(handle), ip, ua: String(ua || '').slice(0, 120), created_at: t, expires_at });
    return { code, handle, expires_at };
  }, { immediate: true });
}

/**
 * The browser polls with its handle: pending | confirmed | expired | unknown.
 * `claim` is true exactly once, the first time a confirmed request is asked about: that answer
 * carries the session cookie.
 */
export function checkHandle(store, handle, t = Date.now()) {
  if (typeof handle !== 'string' || !/^[\w-]{43}$/.test(handle)) return { status: 'unknown' };
  const row = store.setupRequestByHandle(sha256(handle));
  if (!row) return { status: 'unknown' };
  if (!row.confirmed_at) return { status: row.expires_at > t ? 'pending' : 'expired' };
  const claim = !row.claimed_at && t - row.confirmed_at <= SETUP_TTL_MS && passwordSet(store);
  if (claim) store.updateSetupRequest(row.id, { claimed_at: t });
  return { status: 'confirmed', claim };
}

/**
 * On the server: make the request with this code the password. One transaction: no password yet,
 * a pending request with this code; then the password, the remote flag, every session reset, the
 * window closed and the other requests dropped. Returns { request, dropped } or { error }.
 */
export function confirm(store, input, t = Date.now()) {
  const code = String(input || '').replace(/\D/g, '');
  if (code.length !== 6) return { error: 'bad_code' };
  return store.tx(() => {
    if (passwordSet(store)) return { error: 'password_set' };
    const row = store.pendingSetupRequests(t).find((r) => r.code === code);
    if (!row) return { error: 'not_found' };
    store.setSetting('password_hash', row.password_hash);
    store.setSetting('password_remote_ok', true);
    store.setSetting('auth_epoch', t);
    store.setSetting('setup_open_until', undefined);
    // The hash is the password now; the row only needs to know it was confirmed and whether it was claimed.
    store.updateSetupRequest(row.id, { confirmed_at: t, password_hash: '' });
    const dropped = store.deleteUnconfirmedSetup();
    return { request: { code: formatCode(row.code), created_at: row.created_at, ip: row.ip, ua: row.ua }, dropped };
  }, { immediate: true });
}
