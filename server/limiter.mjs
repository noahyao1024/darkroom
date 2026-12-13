// Password attempt limits for public mode (design §14.2, row 4).
//   Per client IP: 5 failures in a row lock it for 1 minute; each later lock doubles, up to 1 hour.
//   A success clears the IP.
//   Whole site: 20 remote failures within 10 minutes freeze every remote password check for 15 minutes.
// A blocked attempt is answered before any scrypt runs.

const DEFAULTS = {
  fails: 5, baseMs: 60_000, maxMs: 3_600_000,
  globalFails: 20, globalWindowMs: 10 * 60_000, freezeMs: 15 * 60_000,
  forgetMs: 24 * 3_600_000,
};

export function createLimiter(opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const now = o.now || Date.now;
  const ips = new Map(); // ip → { fails, level, until, seen }
  let recent = []; // times of remote failures
  let frozenUntil = 0;

  const secs = (until, t) => Math.max(1, Math.ceil((until - t) / 1000));

  /** null when the attempt may go ahead, else { retry_after, scope }. */
  function blocked(ip, { remote = true } = {}) {
    const t = now();
    if (remote && frozenUntil > t) return { retry_after: secs(frozenUntil, t), scope: 'site' };
    const e = ips.get(ip);
    if (e && e.until > t) return { retry_after: secs(e.until, t), scope: 'ip' };
    return null;
  }

  function prune(t) {
    if (ips.size < 500) return;
    for (const [ip, e] of ips) if (e.until <= t && t - e.seen > o.forgetMs) ips.delete(ip);
  }

  /** Record a failure. Returns what blocked() now says (the lock this failure caused, if any). */
  function fail(ip, { remote = true } = {}) {
    const t = now();
    prune(t);
    const e = ips.get(ip) || { fails: 0, level: 0, until: 0, seen: t };
    e.seen = t;
    e.fails += 1;
    if (e.fails >= o.fails) {
      e.level += 1;
      e.until = t + Math.min(o.baseMs * 2 ** (e.level - 1), o.maxMs);
      e.fails = 0;
    }
    ips.set(ip, e);
    if (remote) {
      recent = recent.filter((x) => t - x < o.globalWindowMs);
      recent.push(t);
      if (recent.length >= o.globalFails) {
        frozenUntil = t + o.freezeMs;
        recent = [];
      }
    }
    return blocked(ip, { remote });
  }

  const succeed = (ip) => { ips.delete(ip); };

  return { blocked, fail, succeed, frozen: () => frozenUntil > now() };
}
