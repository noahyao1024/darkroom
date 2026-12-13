// Cloudflare Access sign-in (design §14.8): Access does the Google login in front of the proxy and
// adds a signed token to every request it lets through; Darkroom checks that token itself on every
// request, this machine included. No cookie, no password, no way around it.
import crypto from 'node:crypto';

export const HEADER = 'cf-access-jwt-assertion';
export const SKEW_S = 60;
export const REFETCH_MS = 60_000;
export const FETCH_TIMEOUT_MS = 5000;
export const REAUTH_S = 10 * 60;
const MAX_TOKEN = 16 * 1024;
const MAX_JWKS = 256 * 1024;
const MIN_RSA_BITS = 2048;
const B64URL = /^[A-Za-z0-9_-]+$/;

const deny = (reason) => ({ ok: false, status: 403, reason });

function decodePart(s) {
  try {
    const v = JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

/** The team's signing keys: kid → public key. Only RSA keys meant for RS256 signatures. */
function parseJwks(body) {
  const keys = new Map();
  for (const k of Array.isArray(body?.keys) ? body.keys : []) {
    if (!k || k.kty !== 'RSA' || typeof k.kid !== 'string' || !k.kid) continue;
    if (k.alg !== undefined && k.alg !== 'RS256') continue;
    if (k.use !== undefined && k.use !== 'sig') continue;
    try {
      const key = crypto.createPublicKey({ key: { kty: 'RSA', n: k.n, e: k.e }, format: 'jwk' });
      if (key.asymmetricKeyDetails?.modulusLength >= MIN_RSA_BITS) keys.set(k.kid, key);
    } catch { /* not a usable key */ }
  }
  return keys;
}

/**
 * cfg: { teamDomain, aud, owners: string[], serviceTokens: string[], certsUrl }.
 * verify(token) → { ok: true, identity: { kind: 'user', email } | { kind: 'service', name }, iat, exp }
 *               | { ok: false, status: 403 | 503, reason }
 */
export function createAccessVerifier(cfg, { now = Date.now, fetchImpl = fetch } = {}) {
  const owners = new Set(cfg.owners);
  const services = new Set(cfg.serviceTokens);
  let keys = new Map();
  let lastFetch = -Infinity;
  let inflight = null;

  async function fetchKeys() {
    const res = await fetchImpl(cfg.certsUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), redirect: 'error', headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`jwks_http_${res.status}`);
    const text = await res.text();
    if (text.length > MAX_JWKS) throw new Error('jwks_too_large');
    return parseJwks(JSON.parse(text));
  }

  /**
   * Keys come from the cache; an unknown kid fetches the set again, at most once a minute (a new
   * set replaces the old one, so a key Access dropped stops working). Concurrent misses share a fetch.
   */
  async function keyFor(kid) {
    if (keys.has(kid)) return keys.get(kid);
    if (now() - lastFetch >= REFETCH_MS) {
      if (!inflight) {
        lastFetch = now();
        inflight = fetchKeys().then((k) => { keys = k; }, () => { /* keep what we had */ }).finally(() => { inflight = null; });
      }
      await inflight;
    } else if (inflight) await inflight;
    return keys.get(kid) || null;
  }

  async function verify(token) {
    if (typeof token !== 'string' || !token) return deny('missing');
    if (token.length > MAX_TOKEN) return deny('malformed');
    const parts = token.split('.');
    if (parts.length !== 3 || !B64URL.test(parts[0]) || !B64URL.test(parts[1]) || (parts[2] && !B64URL.test(parts[2]))) return deny('malformed');
    const header = decodePart(parts[0]);
    const claims = decodePart(parts[1]);
    if (!header || !claims) return deny('malformed');
    // RS256 and nothing else: no "none", no HMAC with the public key as the secret.
    if (header.alg !== 'RS256') return deny('alg');
    if (header.crit !== undefined) return deny('malformed');
    if (typeof header.kid !== 'string' || !header.kid) return deny('kid');

    const key = await keyFor(header.kid);
    if (!key) return keys.size ? deny('kid') : { ok: false, status: 503, reason: 'jwks_unavailable' };
    const sig = Buffer.from(parts[2], 'base64url');
    if (!sig.length || !crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, sig)) return deny('signature');

    if (claims.iss !== cfg.teamDomain) return deny('iss');
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(cfg.aud)) return deny('aud');
    const t = now() / 1000;
    const num = (v) => typeof v === 'number' && Number.isFinite(v);
    if (!num(claims.exp) || !num(claims.iat)) return deny('malformed');
    if (t > claims.exp + SKEW_S) return deny('expired');
    if (claims.nbf !== undefined && (!num(claims.nbf) || t < claims.nbf - SKEW_S)) return deny('not_yet_valid');
    if (t < claims.iat - SKEW_S) return deny('not_yet_valid');
    if (claims.type !== 'app') return deny('type');

    let identity = null;
    if (typeof claims.email === 'string' && claims.email) {
      const email = claims.email.trim().toLowerCase();
      if (owners.has(email)) identity = { kind: 'user', email };
    } else if (typeof claims.common_name === 'string' && claims.common_name && services.has(claims.common_name)) {
      identity = { kind: 'service', name: claims.common_name };
    }
    if (!identity) return deny('identity');
    return { ok: true, identity, iat: claims.iat, exp: claims.exp };
  }

  /** Signed in with Google in the last ten minutes: the bar for changing the Venice key. */
  const fresh = (r) => r?.ok && r.identity.kind === 'user' && now() / 1000 - r.iat <= REAUTH_S;

  return { verify, fresh, keyCount: () => keys.size };
}
