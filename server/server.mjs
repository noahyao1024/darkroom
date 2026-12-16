// HTTP: access checks, routing, static files, media and the SSE stream (design §8–§10).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { createApp } from './app.mjs';
import { matchRoute } from './api.mjs';
import { bus, emit } from './bus.mjs';
import { serveFile, thumbPath } from './media.mjs';
import { HttpError } from './util.mjs';
import { log } from './log.mjs';
import { localHostnames } from './auth.mjs';
import { windowOpen, claimOpen } from './setup.mjs';
import { SKEW_S } from './access.mjs';

const WEB_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const STATIC_TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml' };
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' blob: data:; media-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
const MAX_BODY = 1 << 20;
// Public mode (design §14.2): on every response, whatever the handler wrote.
const PUBLIC_HEADERS = { 'X-Robots-Tag': 'noindex, nofollow, noarchive', 'Cache-Control': 'private, no-store' };
// What a remote visitor who is not signed in can reach (design §14.2 row 7).
const LOGIN_FILES = new Set(['/', '/login.html', '/login.js', '/styles.css', '/favicon.svg']);
const LOGIN_ROUTES = new Set(['POST /api/auth/login']);
// The first-run exception (design §14.4): open before a password exists (they check the window
// themselves), and after that only while a confirmed request waits to be claimed. No data either way.
const SETUP_ROUTES = new Set(['POST /api/setup/request', 'POST /api/setup/status']);
// Cloudflare Access mode (design §14.8): one answer for every token that does not pass, whatever the reason.
const ACCESS_DENIED = [403, { error: 'access_denied' }];
const ACCESS_UNAVAILABLE = [503, { error: 'access_unavailable' }];
// The password's own pages, gone in that mode.
const PASSWORD_FILES = new Set(['/login.html', '/login.js']);

/** Make `fixed` win over any value a later writeHead() passes for the same header. */
function pinHeaders(res, fixed) {
  const names = new Set(Object.keys(fixed).map((k) => k.toLowerCase()));
  for (const [k, v] of Object.entries(fixed)) res.setHeader(k, v);
  const writeHead = res.writeHead;
  res.writeHead = function (status, ...rest) {
    const i = rest.findIndex((x) => x && typeof x === 'object');
    if (i >= 0) rest[i] = Object.fromEntries(Object.entries(rest[i]).filter(([k]) => !names.has(k.toLowerCase())));
    return writeHead.call(this, status, ...rest);
  };
}

function send(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body), ...headers });
  res.end(body);
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new HttpError(413, 'too_large');
    chunks.push(c);
  }
  if (!size) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { throw new HttpError(400, 'bad_json'); }
}

/** Write requests: JSON, X-Darkroom: 1, and no cross-site Origin (design §8). */
function checkWrite(req, expectedOrigin) {
  if (req.method === 'GET' || req.method === 'HEAD') return null;
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') return 'content_type';
  if (req.headers['x-darkroom'] !== '1') return 'missing_header';
  const origin = req.headers.origin;
  if (origin && origin !== expectedOrigin) return 'cross_origin';
  if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) return 'cross_site';
  return null;
}

function staticFiles() {
  const files = new Map();
  for (const name of fs.readdirSync(WEB_DIR)) {
    const ext = path.extname(name);
    if (STATIC_TYPES[ext]) files.set(`/${name}`, path.join(WEB_DIR, name));
  }
  files.set('/', path.join(WEB_DIR, 'index.html'));
  return files;
}

export function createServer(app) {
  const statics = staticFiles();
  const sseClients = new Set();
  const pub = app.auth.publicMode;
  const access = app.auth.accessMode;
  app.auth.onLock(() => { for (const c of sseClients) c.end(); });

  // Why a token was turned away goes to the log as a code, never the token; at most a line a minute per code.
  const denials = new Map();
  function logDenied(reason) {
    const d = denials.get(reason) || { t: 0, n: 0 };
    d.n += 1;
    if (Date.now() - d.t >= 60_000) { log('access_denied', { code: reason, count: d.n }); d.t = Date.now(); d.n = 0; }
    denials.set(reason, d);
  }

  /**
   * Public mode, remote request: before a password exists everything is 403 (design §14.2 row 2);
   * after that, without a session, only the login page and the login call answer, and every other
   * path gets the same 401 whether it exists or not (row 7). Returns null to carry on.
   */
  function remoteGate(req, p) {
    const route = `${req.method} ${p}`;
    if ((req.method === 'GET' || req.method === 'HEAD') && LOGIN_FILES.has(p)) return null;
    if (!app.auth.passwordSet()) return SETUP_ROUTES.has(route) ? null : [403, { error: 'setup_required', setup_open: windowOpen(app.store) }];
    if (LOGIN_ROUTES.has(route) || app.auth.authenticate(req).ok) return null;
    if (SETUP_ROUTES.has(route) && claimOpen(app.store)) return null;
    return [401, { error: 'login_required' }];
  }

  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (pub) pinHeaders(res, PUBLIC_HEADERS);
    try {
      let remote = false;
      let granted = null; // Cloudflare Access mode: the checked token
      if (pub) {
        const kind = app.auth.classify(req);
        remote = kind === 'remote';
        let stop = !kind ? [421, { error: 'misdirected' }] : !access && remote && remoteGate(req, p);
        if (!stop && access) {
          // Every request, this machine's included: no token that passes, no way in.
          granted = await app.auth.checkAccess(req);
          if (!granted.ok) {
            logDenied(granted.reason);
            stop = granted.status === 503 ? ACCESS_UNAVAILABLE : ACCESS_DENIED;
          }
        }
        if (stop) {
          req.resume(); // answered without reading the body: drain it so the connection stays usable
          return send(res, ...stop);
        }
      } else {
        if (!app.auth.checkHost(req)) return send(res, 421, { error: 'misdirected' });
        if (!app.auth.addressAllowed(req)) return send(res, 403, { error: 'forbidden' });
        if (!app.auth.isLocal(req) && !app.settings().lan_access && !app.auth.isAllowedHost(req)) return send(res, 403, { error: 'lan_disabled' });
      }
      const local = app.auth.isLocal(req);

      if ((req.method === 'GET' || req.method === 'HEAD') && statics.has(p) && !(access && PASSWORD_FILES.has(p))) {
        // A remote visitor who is not signed in gets the login page at "/".
        const file = p === '/' && remote && !access && !app.auth.authenticate(req).ok ? statics.get('/login.html') : statics.get(p);
        const type = STATIC_TYPES[path.extname(file)];
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': type, 'Cache-Control': 'no-cache' });
        if (req.method === 'HEAD') return res.end();
        return fs.createReadStream(file).pipe(res);
      }

      const isApi = p.startsWith('/api/');
      const isMedia = p.startsWith('/media/');
      if (!isApi && !isMedia) return send(res, 404, { error: 'not_found' });

      // Another site open in a browser on this Mac must not reach the API or the pictures (design §8).
      if (req.headers['sec-fetch-site'] === 'cross-site') return send(res, 403, { error: 'cross_site' });
      const origin = remote ? app.auth.publicOrigin : `${app.auth.isHttps(req) ? 'https' : 'http'}://${req.headers.host}`;
      const writeProblem = checkWrite(req, origin);
      if (writeProblem) return send(res, 403, { error: writeProblem });

      let m = isApi ? matchRoute(req.method, p) : null;
      // The password, its sign-in, first-run pairing and the lock do not exist in Cloudflare Access mode.
      if (access && m?.opts.password) m = null;
      const who = granted ? { ok: true, local, access: granted } : app.auth.authenticate(req);
      if (!(m?.opts.public) && !who.ok) {
        if (remote) return send(res, 401, { error: 'login_required' });
        return send(res, who.status, { error: who.code, password_set: app.auth.passwordSet(), local });
      }

      if (isMedia) {
        const mm = /^\/media\/([\w-]+)(\/thumb)?$/.exec(p);
        if (!mm || (req.method !== 'GET' && req.method !== 'HEAD')) return send(res, 404, { error: 'not_found' });
        const asset = app.store.getAsset(mm[1]);
        if (!asset) return send(res, 404, { error: 'not_found' });
        if (mm[2]) {
          const t = thumbPath(app.cfg.dataDir, asset.id);
          if (fs.existsSync(t)) return serveFile(req, res, t);
          if (asset.kind === 'image') return serveFile(req, res, asset.file);
          return send(res, 404, { error: 'no_thumb' });
        }
        // 「下载素材」 numbers the files in posting order: 01-<id>.png (design §13.3).
        const n = Number(url.searchParams.get('n'));
        const stem = Number.isInteger(n) && n >= 1 && n <= 99 ? `${String(n).padStart(2, '0')}-${asset.id}` : `darkroom-${asset.id}`;
        const download = url.searchParams.get('download') === '1' ? `${stem}${path.extname(asset.file)}` : undefined;
        return serveFile(req, res, asset.file, { download });
      }

      if (p === '/api/events' && req.method === 'GET') return openStream(req, res, who);
      if (!m) return send(res, 404, { error: 'not_found' });
      app.auth.touch();

      const body = req.method === 'GET' ? {} : await readJson(req);
      const headers = {};
      const after = [];
      const result = await m.handler({
        app, req, body, params: m.params, query: url.searchParams, local, access: granted,
        setHeader: (k, v) => { headers[k] = v; },
        afterResponse: (fn) => after.push(fn),
        emitAsset: (data) => emit('asset', data),
      });
      send(res, 200, result ?? { ok: true }, headers);
      for (const fn of after) setTimeout(fn, 20);
    } catch (err) {
      if (err instanceof HttpError) {
        const headers = pub && err.extra?.retry_after ? { 'Retry-After': String(err.extra.retry_after) } : {};
        return send(res, err.status, { error: err.code, message: err.message !== err.code ? err.message : undefined, ...(err.extra || {}) }, headers);
      }
      log('http_error', { code: err?.code || err?.name || 'error' });
      if (!res.headersSent) send(res, 500, { error: 'internal' });
      else res.end();
    }
  };

  function openStream(req, res, who) {
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const write = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    write('snapshot', {
      state: app.getState(),
      jobs: [...app.store.activeJobs(), ...app.store.recentJobs(20)].map(app.publicJob),
      settings: app.settings(),
    });
    const onEvent = ({ type, data }) => write(type, data);
    bus.on('event', onEvent);
    // A real event, not a comment line (the page cannot see those): the page counts on hearing
    // something this often and opens a new stream after a longer silence (design §4).
    const ping = setInterval(() => write('ping', { now: Date.now() }), app.cfg.pingMs);
    const client = { end: () => res.end() };
    sseClients.add(client);
    // Cloudflare Access mode: the stream ends with the token it was opened with; the page reconnects with a new one.
    const expiry = who?.access ? setTimeout(() => res.end(), Math.min(Math.max(0, (who.access.exp + SKEW_S) * 1000 - Date.now()), 2 ** 31 - 1)) : null;
    expiry?.unref();
    req.on('close', () => { clearInterval(ping); clearTimeout(expiry); bus.off('event', onEvent); sseClients.delete(client); });
  }

  const server = http.createServer(handler);
  server.keepAliveTimeout = 5000;
  return server;
}

/** Start everything. Returns { app, server, url, close }. */
export async function startServer(overrides = {}) {
  const cfg = loadConfig(overrides);
  const app = createApp(cfg);
  let server = createServer(app);

  // Public mode never leaves loopback: the proxy on this machine is the only way in.
  const hostFor = () => (!app.auth.publicMode && app.settings().lan_access && app.auth.passwordSet() ? cfg.lanHost : '127.0.0.1');
  const listen = (srv, host) => new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(cfg.port, host, () => { srv.off('error', reject); resolve(); });
  });

  await listen(server, hostFor());
  const port = server.address().port;
  cfg.port = port;
  app.setPort(port);
  app.lanName = () => [...localHostnames()].find((h) => h.endsWith('.local')) || 'localhost';
  // Switching LAN access on or off rebinds the socket (127.0.0.1 ⇄ 0.0.0.0).
  app.relisten = async () => {
    const host = hostFor();
    if (server.address()?.address === host) return;
    const old = server;
    await new Promise((r) => { old.close(r); old.closeAllConnections(); });
    server = createServer(app);
    await listen(server, host);
    app.auth.refreshHosts();
    log('listening', { host, port });
  };
  app.start();
  log('listening', { host: hostFor(), port, status: app.auth.publicMode ? 'public' : undefined });

  return {
    app,
    get server() { return server; },
    url: `http://127.0.0.1:${port}`,
    port,
    async close() {
      await new Promise((r) => { server.close(r); server.closeAllConnections(); });
      await app.stop();
    },
  };
}

// Run directly: node server/server.mjs
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077); // the database, pictures and logs are for this user only
  const s = await startServer();
  process.stdout.write(`暗房 listening on ${s.url}\n`);
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await s.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
