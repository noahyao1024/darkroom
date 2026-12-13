// The model machine's side of remote model mode (design §14.5): a small HTTP server on loopback in
// front of Ollama and mflux, for a relay program on the same machine. Text goes to Ollama untouched;
// a picture first empties Ollama, then runs mflux. One thing at a time: a FIFO lock covers every
// text request and every picture, from unloading until mflux has exited and its file is gone.
//   node server/worker.mjs        (scripts/install-worker.sh installs it as a LaunchAgent)
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { checkPrompt } from './guard.mjs';
import { SIZES, STEPS, mfluxArgs, progressParser, isMflux } from './image.mjs';
import { Ollama } from './text.mjs';
import { isLoopback } from './auth.mjs';
import { sleep } from './util.mjs';

const TEXT_ROUTES = new Set(['/v1/chat/completions', '/v1/completions', '/v1/embeddings', '/v1/responses', '/v1/messages']);
const IMAGE_ROUTE = '/v1/images/generations';
const PASS_HEADERS = ['content-type', 'accept', 'anthropic-version', 'anthropic-beta'];
const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
const MAX_BODY = 32 << 20;
const PID_FILE = 'mflux.pid';
const LOG_FIELDS = new Set(['path', 'model', 'status', 'ms', 'code', 'size', 'steps']);

function parseHostPort(raw) {
  const m = /^(\[[0-9a-f:.]+\]|[^:[\]]+)(?::(\d+))?$/i.exec(String(raw || '').trim());
  return m ? { name: m[1].toLowerCase(), port: m[2] === undefined ? null : Number(m[2]) } : null;
}

/** Settings from the environment; MFLUX_* and the timing knobs mean the same as for the server. */
export function workerConfig(overrides = {}) {
  const e = { ...process.env, ...overrides };
  const base = loadConfig(overrides);
  const listen = parseHostPort(e.DARKROOM_WORKER_LISTEN || '127.0.0.1:4311');
  const bare = listen?.name.replace(/^\[|\]$/g, '');
  if (!listen || listen.port === null || !(bare === 'localhost' || isLoopback(bare))) {
    throw new Error('DARKROOM_WORKER_LISTEN must be a loopback address with a port, e.g. 127.0.0.1:4311');
  }
  return {
    host: bare === 'localhost' ? '127.0.0.1' : bare,
    port: listen.port,
    ollamaUrl: (e.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, ''),
    mfluxBin: base.mfluxBin,
    mfluxModel: base.mfluxModel,
    mfluxBaseModel: base.mfluxBaseModel,
    imageModel: e.DARKROOM_WORKER_IMAGE_MODEL || 'z-image-turbo',
    tmpDir: e.DARKROOM_WORKER_TMP || path.join(os.homedir(), 'Library/Caches/Darkroom-worker'),
    unloadWaitMs: base.unloadWaitMs,
    killGraceMs: base.killGraceMs,
    pingMs: Number(e.DARKROOM_WORKER_PING_MS || 15000),
  };
}

/** First come, first served. acquire() resolves with release(); a signal that fires while waiting leaves the line. */
export function createLock() {
  let held = false;
  const line = [];
  const releaser = () => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = line.shift();
      if (next) next.grant(); else held = false;
    };
  };
  return {
    acquire(signal) {
      if (signal?.aborted) return Promise.reject(signal.reason);
      if (!held) { held = true; return Promise.resolve(releaser()); }
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          const i = line.indexOf(entry);
          if (i >= 0) line.splice(i, 1);
          reject(signal.reason);
        };
        const entry = { grant: () => { signal?.removeEventListener('abort', onAbort); resolve(releaser()); } };
        signal?.addEventListener('abort', onAbort, { once: true });
        line.push(entry);
      });
    },
    get held() { return held; },
    get waiting() { return line.length; },
  };
}

const errorBody = (code, message) => JSON.stringify({ error: { code, message } });
function reply(res, status, code, message = code) {
  if (res.headersSent) return res.end();
  const body = errorBody(code, message);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw Object.assign(new Error('too large'), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

/** The OpenAI-shaped request, checked; returns { error, status?, message } or the picture's parameters. */
export function imageParams(b, cfg) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'bad_request', message: 'body must be a JSON object' };
  if (b.model !== undefined && b.model !== cfg.imageModel) return { status: 404, error: 'model_not_found', message: `model "${b.model}" is not served here` };
  const prompt = typeof b.prompt === 'string' ? b.prompt.trim() : '';
  if (!prompt || prompt.length > 4000) return { error: 'bad_prompt', message: 'prompt must be 1-4000 characters' };
  const size = SIZES.find((s) => `${s.width}x${s.height}` === b.size);
  if (!size) return { error: 'bad_size', message: `size must be one of ${SIZES.map((s) => `${s.width}x${s.height}`).join(', ')}` };
  if (b.n !== undefined && b.n !== 1) return { error: 'bad_n', message: 'n must be 1' };
  if (b.response_format !== undefined && b.response_format !== 'b64_json') return { error: 'bad_response_format', message: 'response_format must be b64_json' };
  const steps = b.steps ?? STEPS.default;
  if (!Number.isInteger(steps) || steps < STEPS.min || steps > STEPS.max) return { error: 'bad_steps', message: `steps must be ${STEPS.min}-${STEPS.max}` };
  const seed = b.seed ?? crypto.randomInt(0, 2 ** 31);
  if (!Number.isSafeInteger(seed) || seed < 0) return { error: 'bad_seed', message: 'seed must be a non-negative integer' };
  return { prompt, width: size.width, height: size.height, size: b.size, steps, seed };
}

/** stream: true → SSE (design §14.5); stream: false → one JSON answer at the end. */
function sseOut(res, pingMs) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
  res.write(': ping\n\n');
  const ping = setInterval(() => res.write(': ping\n\n'), pingMs);
  const send = (type, data) => { if (!res.writableEnded) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`); };
  const end = () => { clearInterval(ping); if (!res.writableEnded) res.end(); };
  return {
    progress: (d) => send('image_generation.progress', d),
    completed: (d) => { send('image_generation.completed', d); end(); },
    error: (code, message) => { send('error', { error: { code, message } }); end(); },
    end,
  };
}
function jsonOut(res) {
  return {
    progress() {},
    completed(d) {
      const body = JSON.stringify({ created: Math.floor(Date.now() / 1000), data: [{ b64_json: d.b64_json }], seed: d.seed, elapsed_ms: d.elapsed_ms });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    },
    error: (code, message) => reply(res, 500, code, message),
    end() { if (!res.writableEnded) res.end(); },
  };
}

const MESSAGES = {
  unload_failed: 'Ollama did not unload its models in time; no picture was started.',
  image_crashed: 'mflux stopped before the picture was finished.',
  mflux_missing: 'mflux could not be started.',
};

export async function startWorker(overrides = {}, { log: sink } = {}) {
  const cfg = workerConfig(overrides);
  const write = sink || ((line) => process.stdout.write(line));
  // Metadata only: never a prompt, a message or a picture (design §14.5).
  const log = (event, fields = {}) => {
    const rec = { t: new Date().toISOString(), event };
    for (const [k, v] of Object.entries(fields)) if (LOG_FIELDS.has(k) && v !== undefined && v !== null) rec[k] = v;
    write(`${JSON.stringify(rec)}\n`);
  };

  fs.mkdirSync(cfg.tmpDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(cfg.tmpDir, 0o700);
  const pidFile = path.join(cfg.tmpDir, PID_FILE);
  await clearLeftovers();

  const ollama = new Ollama(cfg.ollamaUrl);
  const lock = createLock();
  const active = new Set(); // { controller, done }

  /** A previous worker died mid-picture: stop its mflux and remove what it left behind. */
  async function clearLeftovers() {
    let pid = null;
    try { pid = JSON.parse(fs.readFileSync(pidFile, 'utf8')).pid; } catch { /* none */ }
    if (Number.isInteger(pid) && isMflux(pid)) {
      try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ }
      const end = Date.now() + cfg.killGraceMs;
      while (Date.now() < end && isMflux(pid)) await sleep(50);
      if (isMflux(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
      log('leftover_killed', {});
    }
    for (const name of fs.readdirSync(cfg.tmpDir)) fs.rmSync(path.join(cfg.tmpDir, name), { force: true, recursive: true });
  }

  async function models(res) {
    let list = [];
    try {
      const r = await fetch(`${cfg.ollamaUrl}/v1/models`, { signal: AbortSignal.timeout(3000) });
      if (r.ok) list = ((await r.json()).data || []).filter((m) => m && typeof m.id === 'string' && m.id !== cfg.imageModel);
    } catch { /* Ollama is not running: pictures only */ }
    const body = JSON.stringify({ object: 'list', data: [...list, { id: cfg.imageModel, object: 'model', owned_by: 'darkroom-worker' }] });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  }

  async function text(req, res, p, body, signal) {
    let release;
    try { release = await lock.acquire(signal); } catch { return 'gone'; }
    try {
      if (signal.aborted) return 'gone';
      const headers = {};
      for (const k of PASS_HEADERS) if (req.headers[k]) headers[k] = req.headers[k];
      let up;
      try {
        up = await fetch(cfg.ollamaUrl + p, { method: 'POST', headers, body, signal });
      } catch {
        if (signal.aborted) return 'gone';
        reply(res, 502, 'ollama_down', 'Ollama is not running.');
        return 502;
      }
      res.writeHead(up.status, { 'Content-Type': up.headers.get('content-type') || 'application/json' });
      try {
        for await (const chunk of up.body) res.write(chunk);
      } catch { /* the client went away and the upstream request was aborted */ }
      res.end();
      return signal.aborted ? 'gone' : up.status;
    } finally {
      release();
    }
  }

  /** Run mflux into the temp dir; resolves once the process has exited and its file is gone. */
  async function mflux(params, signal, onStep) {
    const output = path.join(cfg.tmpDir, `${crypto.randomBytes(8).toString('hex')}.png`);
    const started = Date.now();
    const child = spawn(cfg.mfluxBin, mfluxArgs({ model: cfg.mfluxModel, baseModel: cfg.mfluxBaseModel, ...params, output }), {
      env: { ...process.env, HF_HUB_OFFLINE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (child.pid) fs.writeFileSync(pidFile, JSON.stringify({ pid: child.pid }), { mode: 0o600 });
    const onEvent = (ev) => { if (ev.step !== undefined) onStep(ev); };
    child.stderr.on('data', progressParser(onEvent));
    child.stdout.on('data', progressParser(onEvent));
    let killTimer;
    const stop = () => {
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), cfg.killGraceMs);
    };
    if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
    const code = await new Promise((resolve) => {
      child.on('error', () => resolve('missing'));
      child.on('close', (c, sig) => resolve(sig ? `signal:${sig}` : c));
    });
    clearTimeout(killTimer);
    signal.removeEventListener('abort', stop);
    fs.rmSync(pidFile, { force: true });
    try {
      if (signal.aborted) return { aborted: true };
      if (code === 'missing') return { error: 'mflux_missing' };
      if (code !== 0 || !fs.existsSync(output)) return { error: 'image_crashed' };
      return { png: fs.readFileSync(output), elapsed_ms: Date.now() - started };
    } finally {
      fs.rmSync(output, { force: true });
    }
  }

  async function image(res, body, signal) {
    let input;
    try { input = JSON.parse(body.toString('utf8')); } catch { reply(res, 400, 'bad_json', 'body is not JSON'); return 400; }
    const params = imageParams(input, cfg);
    if (params.error) { reply(res, params.status || 400, params.error, params.message); return params.status || 400; }
    // The red line holds for every caller of this machine, not only Darkroom (design §6, §14.5).
    const hit = checkPrompt(params.prompt);
    if (hit) { reply(res, 422, 'guard', hit.message); return 422; }

    const out = input.stream === true ? sseOut(res, cfg.pingMs) : jsonOut(res);
    out.progress({ phase: 'queued' });
    let release;
    try { release = await lock.acquire(signal); } catch { out.end(); return 'gone'; }
    try {
      if (signal.aborted) return 'gone';
      out.progress({ phase: 'unloading' });
      const { remaining } = await ollama.unloadAll({ timeoutMs: cfg.unloadWaitMs, signal });
      if (remaining.length) { out.error('unload_failed', MESSAGES.unload_failed); return 'unload_failed'; }
      out.progress({ phase: 'loading' });
      const { prompt, width, height, steps, seed } = params;
      const r = await mflux({ prompt, width, height, steps, seed }, signal, (ev) => {
        out.progress({ phase: 'generating', step: ev.step, total: ev.total, remaining_ms: ev.remainingSec !== null ? ev.remainingSec * 1000 : null });
      });
      if (r.aborted) return 'gone';
      if (r.error) { out.error(r.error, MESSAGES[r.error]); return r.error; }
      out.completed({ b64_json: r.png.toString('base64'), output_format: 'png', size: params.size, seed, elapsed_ms: r.elapsed_ms });
      return 200;
    } catch {
      if (signal.aborted) return 'gone';
      out.error('image_crashed', MESSAGES.image_crashed);
      return 'image_crashed';
    } finally {
      out.end();
      release();
    }
  }

  async function handle(req, res) {
    const p = new URL(req.url, 'http://x').pathname;
    // Only programs on this machine, by a loopback name, never a page in a browser (design §14.5).
    const host = parseHostPort(req.headers.host);
    if (!isLoopback(req.socket.remoteAddress) || !host || !LOOPBACK_NAMES.has(host.name)) return reply(res, 421, 'misdirected');
    if ('origin' in req.headers) return reply(res, 403, 'forbidden', 'browser requests are not accepted');
    if (req.method === 'GET' && p === '/v1/models') return models(res);
    if (req.method !== 'POST' || !(TEXT_ROUTES.has(p) || p === IMAGE_ROUTE)) return reply(res, 404, 'not_found');
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') return reply(res, 415, 'content_type', 'POST bodies must be application/json');

    const controller = new AbortController();
    res.on('close', () => { if (!res.writableFinished) controller.abort('client_gone'); });
    const entry = { controller };
    active.add(entry);
    const started = Date.now();
    let status;
    let model;
    try {
      const body = await readBody(req);
      try { model = JSON.parse(body.toString('utf8'))?.model; } catch { /* the handler answers */ }
      status = p === IMAGE_ROUTE ? await image(res, body, controller.signal) : await text(req, res, p, body, controller.signal);
    } catch (e) {
      status = e.status || 'gone';
      if (e.status) reply(res, e.status, 'too_large');
    } finally {
      active.delete(entry);
      log('request', { path: p, model: typeof model === 'string' ? model.slice(0, 80) : undefined, status: String(status), ms: Date.now() - started });
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => reply(res, 500, 'internal'));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, cfg.host, () => { server.off('error', reject); resolve(); });
  });
  const { port } = server.address();
  log('listening', { path: `${cfg.host}:${port}` });

  return {
    cfg, lock, port,
    url: `http://${cfg.host.includes(':') ? `[${cfg.host}]` : cfg.host}:${port}`,
    /** Stop taking requests, cancel what is running (mflux included) and wait for it to wind down. */
    async close() {
      const closed = new Promise((r) => server.close(r));
      for (const a of active) a.controller.abort('shutdown');
      const end = Date.now() + cfg.killGraceMs + 2000;
      while (active.size && Date.now() < end) await sleep(20);
      server.closeAllConnections();
      await closed;
    },
  };
}

// Run directly: node server/worker.mjs
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  const w = await startWorker();
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await w.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
