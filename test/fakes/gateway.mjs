// Fake OpenAI-compatible gateway in front of the darkroom worker:
// GET /v1/models, streaming POST /v1/chat/completions and POST /v1/images/generations (SSE).
// state.image / state.text pick how the next request answers. Import-safe: nothing runs on import.
import http from 'node:http';
import { solidPng } from './png.mjs';

export const GATEWAY_TOKEN = 'gw-test-token';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function startFakeGateway({ models = ['rocinante-x:12b', 'z-image-turbo'] } = {}) {
  const state = {
    models, requests: [], aborted: 0,
    // image: ok | offline | busy429 | busy503 | guard | unload_failed | early_end | drop (mid-stream)
    image: 'ok', text: 'ok', // text: ok | offline | busy
    queueMs: 0, stepMs: 5,
  };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const json = body ? JSON.parse(body) : null;
    state.requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, accept: req.headers.accept, body: json });
    const reply = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const notAvailable = () => reply(404, { error: { message: `model "${json?.model}" is not available on any connected node`, type: 'invalid_request_error' } });
    if (req.headers.authorization !== `Bearer ${GATEWAY_TOKEN}`) return reply(401, { error: { message: 'invalid token' } });

    if (req.method === 'GET' && req.url === '/v1/models') {
      return reply(200, { object: 'list', data: state.models.map((id) => ({ id, object: 'model' })) });
    }

    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      if (state.text === 'offline') return notAvailable();
      if (state.text === 'busy') return reply(503, { error: { message: 'queue timeout' } });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const delta of ['窗外', '还在', '下雨。']) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/images/generations') {
      const mode = state.image;
      if (mode === 'offline') return notAvailable();
      if (mode === 'busy429') return reply(429, { error: { message: 'too many requests' } });
      if (mode === 'busy503') return reply(503, { error: { message: 'queue timeout' } });
      if (mode === 'guard') return reply(422, { error: { code: 'guard', message: '这里不生成任何包含未成年人的图片或视频。（命中：「x」）' } });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      let closed = false;
      res.on('close', () => { if (!res.writableFinished) { closed = true; state.aborted += 1; } });
      const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
      res.write(': ping\n\n');
      send('image_generation.progress', { phase: 'queued' });
      await sleep(state.queueMs);
      if (closed) return;
      send('image_generation.progress', { phase: 'unloading' });
      if (mode === 'unload_failed') { res.end(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { code: 'unload_failed', message: 'still loaded' } })}\n\n`); return; }
      send('image_generation.progress', { phase: 'loading' });
      if (mode === 'drop') { await sleep(10); req.socket.destroy(); return; }
      const total = json.steps || 9;
      for (let step = 1; step <= total; step++) {
        await sleep(state.stepMs);
        if (closed) return;
        send('image_generation.progress', { phase: 'generating', step, total, remaining_ms: (total - step) * state.stepMs });
      }
      if (mode === 'early_end') return res.end();
      const [w, h] = String(json.size).split('x').map(Number);
      send('image_generation.completed', { b64_json: solidPng(w, h).toString('base64'), output_format: 'png', size: json.size, seed: json.seed, elapsed_ms: 1234 });
      res.end();
      return;
    }
    reply(404, { error: { message: 'not found' } });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  };
}
