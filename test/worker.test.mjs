// The model machine's worker (design §14.5), against the fake Ollama and the fake mflux.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startWorker, createLock } from '../server/worker.mjs';
import { startFakeOllama } from './fakes/ollama.mjs';
import { pngSize } from '../server/media.mjs';
import { tmpDir, waitFor, delay } from './helpers.mjs';

const FAKE_MFLUX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fakes/mflux.mjs');
const PROMPT = 'a quiet harbour at dawn, fishing boats, 35mm film';
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function setup({ env = {}, worker = {} } = {}) {
  const fo = await startFakeOllama({ reply: '海面很平静。', chunk: 2, delayMs: 2 });
  const dir = tmpDir('darkroom-worker-');
  const logFile = path.join(dir, 'mflux.log');
  Object.assign(process.env, { FAKE_MFLUX_LOG: logFile, FAKE_OLLAMA_URL: fo.url, FAKE_MFLUX_STEP_MS: '10', FAKE_MFLUX_CRASH_AT: '', FAKE_MFLUX_IGNORE_TERM: '' }, env);
  const lines = [];
  const w = await startWorker({
    DARKROOM_WORKER_LISTEN: '127.0.0.1:0', OLLAMA_URL: fo.url, MFLUX_BIN: FAKE_MFLUX, DARKROOM_WORKER_TMP: path.join(dir, 'tmp'),
    DARKROOM_UNLOAD_WAIT_MS: '400', DARKROOM_KILL_GRACE_MS: '300', DARKROOM_WORKER_PING_MS: '40', ...worker,
  }, { log: (l) => lines.push(l) });
  const mflux = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const tmpFiles = () => fs.readdirSync(w.cfg.tmpDir);
  return { fo, w, dir, lines, mflux, tmpFiles, async close() { await w.close(); await fo.close(); } };
}

/** Raw request, so Host and Origin are ours to set. */
function raw(w, { method = 'GET', path: p = '/v1/models', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port: w.port, method, path: p, headers: {
      Host: `127.0.0.1:${w.port}`, ...(data !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers,
    } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, headers: res.headers, json, text }); });
    });
    req.on('error', reject);
    req.end(data);
  });
}

const post = (w, p, body, opts = {}) => fetch(`${w.url}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...opts.headers }, body: JSON.stringify(body), signal: opts.signal });
const imageBody = (o = {}) => ({ model: 'z-image-turbo', prompt: PROMPT, size: '512x768', n: 1, response_format: 'b64_json', stream: true, steps: 4, seed: 9, ...o });

/** Read an SSE response into [{ event, data }], calling onEvent as each arrives. */
async function events(res, onEvent = () => {}) {
  const out = [];
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const event = /^event: (.+)$/m.exec(block)?.[1];
      const data = /^data: (.+)$/m.exec(block)?.[1];
      if (!event) continue;
      const ev = { event, data: JSON.parse(data) };
      out.push(ev);
      onEvent(ev);
    }
  }
  return out;
}

test('the FIFO lock: first come first served; leaving the line works', async () => {
  const lock = createLock();
  const order = [];
  const r1 = await lock.acquire();
  const p2 = lock.acquire().then((rel) => { order.push(2); return rel; });
  const ac = new AbortController();
  const p3 = lock.acquire(ac.signal).then(() => order.push(3), () => order.push('3 left'));
  const p4 = lock.acquire().then((rel) => { order.push(4); return rel; });
  ac.abort('gone');
  await p3;
  r1();
  (await p2)();
  (await p4)();
  assert.deepEqual(order, ['3 left', 2, 4]);
  assert.equal(lock.held, false);
});

test('only loopback: the listen address must be loopback; Origin and foreign Host are refused; POST must be JSON', async () => {
  await assert.rejects(startWorker({ DARKROOM_WORKER_LISTEN: '0.0.0.0:4311' }), /loopback/);
  await assert.rejects(startWorker({ DARKROOM_WORKER_LISTEN: '192.0.2.1:4311' }), /loopback/);
  const t = await setup();
  try {
    assert.equal((await raw(t.w)).status, 200);
    assert.equal((await raw(t.w, { headers: { Host: `localhost:${t.w.port}` } })).status, 200);
    assert.equal((await raw(t.w, { headers: { Host: `rebind.example:${t.w.port}` } })).status, 421);
    assert.equal((await raw(t.w, { headers: { Origin: 'https://some.site' } })).status, 403);
    assert.equal((await raw(t.w, { method: 'POST', path: '/v1/chat/completions', headers: { Origin: 'null' }, body: {} })).status, 403);
    assert.equal((await raw(t.w, { method: 'POST', path: '/v1/chat/completions', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status, 415);
    assert.equal((await raw(t.w, { path: '/v1/chat/completions' })).status, 404);
    assert.equal((await raw(t.w, { method: 'POST', path: '/api/chat', body: {} })).status, 404, 'Ollama\'s own API is not exposed');
    assert.equal((await raw(t.w, { method: 'POST', path: '/v1/images/edits', body: {} })).status, 404);
    assert.equal(t.fo.state.calls.filter((c) => !c.endsWith('/v1/models')).length, 0, 'none of these reached Ollama');
  } finally { await t.close(); }
});

test('text is passed through: streaming, non-streaming and error statuses come back as Ollama sent them', async () => {
  const t = await setup();
  try {
    const body = { model: 'rocinante-x:12b', stream: true, messages: [{ role: 'user', content: '写一句海边的早晨。' }] };
    const res = await post(t.w, '/v1/chat/completions', body, { headers: { Accept: 'text/event-stream', 'Anthropic-Version': '2023-06-01', Authorization: 'Bearer node-token' } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    const text = await res.text();
    const deltas = [...text.matchAll(/^data: (\{.*\})$/gm)].map((m) => JSON.parse(m[1]).choices[0].delta.content).join('');
    assert.equal(deltas, '海面很平静。');
    assert.match(text, /data: \[DONE\]/);
    const seen = t.fo.state.v1[0];
    assert.deepEqual(seen.body, body);
    assert.equal(seen.headers.accept, 'text/event-stream');
    assert.equal(seen.headers['anthropic-version'], '2023-06-01');
    assert.equal(seen.headers.authorization, undefined, 'only the listed headers are passed on');

    const plain = await post(t.w, '/v1/chat/completions', { ...body, stream: false });
    assert.equal(plain.status, 200);
    assert.equal((await plain.json()).choices[0].message.content, '海面很平静。');

    t.fo.state.v1Status = 404;
    const missing = await post(t.w, '/v1/chat/completions', { ...body, model: 'nope:1b' });
    assert.equal(missing.status, 404);
    assert.match(missing.headers.get('content-type'), /application\/json/);
    assert.match((await missing.json()).error.message, /not found/);
    assert.equal(t.w.lock.held, false);
  } finally { await t.close(); }
});

test('a text client that goes away aborts the upstream request and frees the lock', async () => {
  const t = await setup();
  try {
    t.fo.state.reply = '很长的一段回复。'.repeat(40);
    t.fo.state.delayMs = 30;
    const ac = new AbortController();
    const res = await post(t.w, '/v1/chat/completions', { model: 'rocinante-x:12b', stream: true, messages: [] }, { signal: ac.signal });
    const reader = res.body.getReader();
    await reader.read();
    ac.abort();
    await waitFor(() => t.fo.state.v1Aborted === 1, { message: 'Ollama to see the request go' });
    await waitFor(() => !t.w.lock.held, { message: 'the lock to be free' });
    t.fo.state.delayMs = 1;
    t.fo.state.reply = '好。';
    assert.equal((await (await post(t.w, '/v1/chat/completions', { model: 'rocinante-x:12b', messages: [] })).json()).choices[0].message.content, '好。');
  } finally { await t.close(); }
});

test('/v1/models: Ollama\'s list plus the picture model, at once even mid-picture; only the picture model without Ollama', async () => {
  const t = await setup({ env: { FAKE_MFLUX_STEP_MS: '150' } });
  try {
    const r = await raw(t.w);
    assert.deepEqual(r.json.data.map((m) => m.id), ['rocinante-x:12b', 'other:7b', 'z-image-turbo']);
    assert.deepEqual(r.json.data.at(-1), { id: 'z-image-turbo', object: 'model', owned_by: 'darkroom-worker' });

    const ac = new AbortController();
    const res = await post(t.w, '/v1/images/generations', imageBody({ steps: 9 }), { signal: ac.signal });
    let generating = false;
    const done = events(res, (ev) => { if (ev.data.phase === 'generating') generating = true; }).catch(() => {});
    await waitFor(() => generating, { timeout: 5000, message: 'generating' });
    assert.ok(t.w.lock.held);
    const t0 = Date.now();
    assert.equal((await raw(t.w)).json.data.length, 3);
    assert.ok(Date.now() - t0 < 500, 'not behind the lock');
    ac.abort();
    await done;

    await t.fo.close();
    assert.deepEqual((await raw(t.w)).json.data.map((m) => m.id), ['z-image-turbo']);
  } finally { await t.close(); }
});

test('picture: unloads Ollama first, streams progress, returns the PNG and cleans up; stream: false too', async () => {
  const t = await setup();
  try {
    t.fo.state.loaded.add('rocinante-x:12b');
    const res = await post(t.w, '/v1/images/generations', imageBody({ seed: 123 }));
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    const evs = await events(res);
    const phases = evs.filter((e) => e.event === 'image_generation.progress').map((e) => e.data.phase);
    assert.deepEqual([...new Set(phases)], ['queued', 'unloading', 'loading', 'generating']);
    const steps = evs.filter((e) => e.data.phase === 'generating').map((e) => e.data.step);
    assert.equal(steps.at(-1), 4);
    assert.equal(evs.find((e) => e.data.phase === 'generating').data.total, 4);
    const done = evs.at(-1);
    assert.equal(done.event, 'image_generation.completed');
    assert.equal(done.data.type, 'image_generation.completed');
    assert.equal(done.data.size, '512x768');
    assert.equal(done.data.seed, 123);
    assert.equal(done.data.output_format, 'png');
    assert.ok(done.data.elapsed_ms > 0);
    const file = path.join(t.dir, 'out.png');
    fs.writeFileSync(file, Buffer.from(done.data.b64_json, 'base64'));
    assert.deepEqual(pngSize(file), { width: 512, height: 768 });

    assert.deepEqual(t.fo.state.unloadRequests, ['rocinante-x:12b']);
    const run = t.mflux()[0];
    assert.deepEqual(run.loadedAtStart, [], 'Ollama was empty when mflux started');
    assert.equal(run.hf_offline, '1');
    assert.ok(run.argv.includes('--no-exif'));
    assert.equal(run.argv[run.argv.indexOf('--prompt') + 1], PROMPT, 'an argument, never a shell string');
    assert.equal(run.argv[run.argv.indexOf('--seed') + 1], '123');
    assert.deepEqual(t.tmpFiles(), [], 'no picture or pid file left behind');

    const plain = await post(t.w, '/v1/images/generations', imageBody({ stream: false, size: '1024x1024', seed: 5 }));
    assert.equal(plain.status, 200);
    const j = await plain.json();
    assert.equal(j.seed, 5);
    assert.ok(Number.isInteger(j.created) && j.elapsed_ms > 0);
    fs.writeFileSync(file, Buffer.from(j.data[0].b64_json, 'base64'));
    assert.deepEqual(pngSize(file), { width: 1024, height: 1024 });
  } finally { await t.close(); }
});

test('picture requests are checked before anything runs', async () => {
  const t = await setup();
  try {
    const bad = [
      [{ size: '100x100' }, 400, 'bad_size'], [{ n: 2 }, 400, 'bad_n'], [{ steps: 3 }, 400, 'bad_steps'], [{ steps: 13 }, 400, 'bad_steps'],
      [{ seed: -1 }, 400, 'bad_seed'], [{ seed: 1.5 }, 400, 'bad_seed'], [{ prompt: '' }, 400, 'bad_prompt'], [{ prompt: 'x'.repeat(4001) }, 400, 'bad_prompt'],
      [{ response_format: 'url' }, 400, 'bad_response_format'], [{ model: 'dall-e-3' }, 404, 'model_not_found'],
    ];
    for (const [o, status, code] of bad) {
      const r = await raw(t.w, { method: 'POST', path: '/v1/images/generations', body: imageBody(o) });
      assert.equal(r.status, status, code);
      assert.equal(r.json.error.code, code);
    }
    const r = await raw(t.w, { method: 'POST', path: '/v1/images/generations', body: '{not json' });
    assert.equal(r.status, 400);
    assert.equal(t.mflux().length, 0);
  } finally { await t.close(); }
});

test('red line: a refused prompt is 422 before the lock, and mflux never starts', async () => {
  const t = await setup({ env: { FAKE_MFLUX_STEP_MS: '100' } });
  try {
    for (const prompt of ['a teen on a beach', '一个16岁的女孩', 'portrait, 15 years old']) {
      const r = await raw(t.w, { method: 'POST', path: '/v1/images/generations', body: imageBody({ prompt }) });
      assert.equal(r.status, 422, prompt);
      assert.equal(r.json.error.code, 'guard');
      assert.match(r.json.error.message, /未成年人/);
    }
    assert.equal(t.mflux().length, 0);
    // Even with a picture holding the lock the answer is immediate.
    const ac = new AbortController();
    const res = await post(t.w, '/v1/images/generations', imageBody({ steps: 9 }), { signal: ac.signal });
    const pending = events(res).catch(() => {});
    await waitFor(() => t.w.lock.held);
    const t0 = Date.now();
    assert.equal((await raw(t.w, { method: 'POST', path: '/v1/images/generations', body: imageBody({ prompt: 'schoolgirl' }) })).status, 422);
    assert.ok(Date.now() - t0 < 500);
    ac.abort();
    await pending;
  } finally { await t.close(); }
});

test('a text request during a picture waits until mflux has exited', async () => {
  const t = await setup({ env: { FAKE_MFLUX_STEP_MS: '60' } });
  try {
    const res = await post(t.w, '/v1/images/generations', imageBody({ steps: 6 }));
    let completedAt = 0;
    const picture = events(res, (ev) => { if (ev.event === 'image_generation.completed') completedAt = Date.now(); });
    await waitFor(() => t.mflux().length === 1);
    const { pid } = t.mflux()[0];
    let aliveAtChat = null;
    t.fo.state.onV1 = () => { aliveAtChat = alive(pid); };
    const chat = post(t.w, '/v1/chat/completions', { model: 'rocinante-x:12b', messages: [] }).then((r) => r.json());
    await delay(50);
    assert.equal(t.fo.state.v1.length, 0, 'still waiting behind the picture');
    await picture;
    const reply = await chat;
    assert.equal(reply.choices[0].message.content, '海面很平静。');
    assert.equal(aliveAtChat, false, 'mflux had exited before the text reached Ollama');
    assert.ok(t.fo.state.v1[0].at >= completedAt - 5);
  } finally { await t.close(); }
});

test('cancel mid-picture: SIGTERM, the temp file goes, the lock is released', async () => {
  const t = await setup({ env: { FAKE_MFLUX_STEP_MS: '200' } });
  try {
    const ac = new AbortController();
    const res = await post(t.w, '/v1/images/generations', imageBody({ steps: 9 }), { signal: ac.signal });
    let generating = false;
    const done = events(res, (ev) => { if (ev.data.phase === 'generating') generating = true; }).catch(() => {});
    await waitFor(() => generating, { timeout: 5000 });
    const { pid, argv } = t.mflux()[0];
    const output = argv[argv.indexOf('--output') + 1];
    fs.writeFileSync(output, 'half a picture');
    ac.abort();
    await done;
    await waitFor(() => t.mflux().some((e) => e.event === 'sigterm'), { message: 'SIGTERM' });
    await waitFor(() => !alive(pid) && !t.w.lock.held, { message: 'mflux gone and lock free' });
    assert.ok(!fs.existsSync(output));
    assert.deepEqual(t.tmpFiles(), []);
    assert.equal((await (await post(t.w, '/v1/chat/completions', { model: 'rocinante-x:12b', messages: [] })).json()).choices[0].message.content, '海面很平静。');
  } finally { await t.close(); }
});

test('cancel when mflux ignores SIGTERM: SIGKILL after the grace period, and the lock waits for the exit', async () => {
  const t = await setup({ env: { FAKE_MFLUX_STEP_MS: '200', FAKE_MFLUX_IGNORE_TERM: '1' } });
  try {
    const ac = new AbortController();
    const res = await post(t.w, '/v1/images/generations', imageBody({ steps: 9 }), { signal: ac.signal });
    let generating = false;
    const done = events(res, (ev) => { if (ev.data.phase === 'generating') generating = true; }).catch(() => {});
    await waitFor(() => generating, { timeout: 5000 });
    const { pid } = t.mflux()[0];
    let aliveAtChat = null;
    t.fo.state.onV1 = () => { aliveAtChat = alive(pid); };
    const abortedAt = Date.now();
    ac.abort();
    await done;
    const chat = post(t.w, '/v1/chat/completions', { model: 'rocinante-x:12b', messages: [] }).then((r) => r.json());
    await waitFor(() => t.mflux().some((e) => e.event === 'sigterm'));
    await delay(100);
    assert.ok(alive(pid), 'still running after SIGTERM');
    await chat;
    assert.equal(aliveAtChat, false, 'the text waited until mflux was killed');
    assert.ok(t.fo.state.v1[0].at - abortedAt >= 250, 'about the 300 ms grace period');
    assert.ok(!alive(pid));
    process.env.FAKE_MFLUX_IGNORE_TERM = '';
  } finally { await t.close(); }
});

test('worker errors: Ollama will not unload → unload_failed (no mflux); mflux dies → image_crashed; no mflux → mflux_missing', async () => {
  const t = await setup();
  try {
    t.fo.state.loaded.add('rocinante-x:12b');
    t.fo.state.holdUnload = true;
    let evs = await events(await post(t.w, '/v1/images/generations', imageBody()));
    assert.equal(evs.at(-1).event, 'error');
    assert.equal(evs.at(-1).data.error.code, 'unload_failed');
    assert.equal(t.mflux().length, 0, 'no picture with a model still loaded');
    t.fo.state.holdUnload = false;

    process.env.FAKE_MFLUX_CRASH_AT = '2';
    evs = await events(await post(t.w, '/v1/images/generations', imageBody()));
    assert.equal(evs.at(-1).data.error.code, 'image_crashed');
    process.env.FAKE_MFLUX_CRASH_AT = '';
    const plain = await post(t.w, '/v1/images/generations', imageBody({ stream: false }));
    assert.equal(plain.status, 200, 'and the next one works');
    assert.deepEqual(t.tmpFiles(), []);
  } finally { await t.close(); }

  const t2 = await setup({ worker: { MFLUX_BIN: '/nonexistent/mflux-generate-z-image-turbo' } });
  try {
    const evs = await events(await post(t2.w, '/v1/images/generations', imageBody()));
    assert.equal(evs.at(-1).data.error.code, 'mflux_missing');
    assert.equal(t2.w.lock.held, false);
  } finally { await t2.close(); }
});

test('at start, a live mflux left by a previous worker is stopped and its files removed', async () => {
  const dir = tmpDir('darkroom-worker-');
  const tmp = path.join(dir, 'tmp');
  fs.mkdirSync(tmp, { recursive: true });
  const orphan = spawn(process.execPath, [FAKE_MFLUX, '--steps', '50', '--width', '8', '--height', '8', '--output', path.join(tmp, 'old.png')], {
    env: { ...process.env, FAKE_MFLUX_STEP_MS: '1000', FAKE_MFLUX_LOG: '', FAKE_OLLAMA_URL: '' }, stdio: 'ignore',
  });
  fs.writeFileSync(path.join(tmp, 'mflux.pid'), JSON.stringify({ pid: orphan.pid }));
  fs.writeFileSync(path.join(tmp, 'old.png'), 'half a picture');
  await delay(200);
  assert.ok(alive(orphan.pid));
  const exited = new Promise((r) => orphan.on('exit', r));
  const t = await setup({ worker: { DARKROOM_WORKER_TMP: tmp } });
  try {
    await exited;
    assert.ok(!alive(orphan.pid));
    assert.deepEqual(fs.readdirSync(tmp), []);
  } finally { await t.close(); }
});

test('the log has paths, models, statuses and times, never a prompt or a reply', async () => {
  const t = await setup();
  try {
    await (await post(t.w, '/v1/chat/completions', { model: 'rocinante-x:12b', messages: [{ role: 'user', content: '秘密的开场白' }] })).text();
    await events(await post(t.w, '/v1/images/generations', imageBody()));
    await raw(t.w, { method: 'POST', path: '/v1/images/generations', body: imageBody({ prompt: 'a teen at the harbour' }) });
    const log = t.lines.join('');
    for (const secret of ['秘密的开场白', '海面很平静', PROMPT, 'teen', 'b64']) assert.ok(!log.includes(secret), secret);
    const reqs = t.lines.map((l) => JSON.parse(l)).filter((r) => r.event === 'request');
    assert.deepEqual(reqs.map((r) => [r.path, r.model, r.status]), [
      ['/v1/chat/completions', 'rocinante-x:12b', '200'],
      ['/v1/images/generations', 'z-image-turbo', '200'],
      ['/v1/images/generations', 'z-image-turbo', '422'],
    ]);
    assert.ok(reqs.every((r) => Number.isInteger(r.ms)));
  } finally { await t.close(); }
});
