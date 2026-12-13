// Fake Ollama: /api/ps, /api/tags, /api/generate (keep_alive 0 unloads), streaming /api/chat,
// and its OpenAI-compatible /v1/models and /v1/chat/completions (what the worker forwards to).
// Import-safe: does nothing unless startFakeOllama() is called.
import http from 'node:http';

export async function startFakeOllama({ reply = '雨是从傍晚开始下的。', chunk = 2, delayMs = 5, loadMs = 0 } = {}) {
  const state = {
    loaded: new Set(), calls: [], chats: [], unloadRequests: [], reply, delayMs, holdUnload: false,
    // /v1: v1Status answers every chat with that error status; onV1(json) runs as each chat arrives.
    v1Models: ['rocinante-x:12b', 'other:7b'], v1: [], v1Aborted: 0, v1Status: 0, onV1: null,
  };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const json = body ? JSON.parse(body) : {};
    state.calls.push(`${req.method} ${req.url}`);
    if (req.url === '/api/ps') {
      res.end(JSON.stringify({ models: [...state.loaded].map((name) => ({ name, model: name })) }));
    } else if (req.url === '/api/tags') {
      res.end(JSON.stringify({ models: [{ name: 'rocinante-x:12b' }, { name: 'other:7b' }] }));
    } else if (req.url === '/api/generate' && json.keep_alive === 0) {
      state.unloadRequests.push(json.model);
      if (!state.holdUnload) state.loaded.delete(json.model);
      res.end(JSON.stringify({ model: json.model, done: true, done_reason: 'unload' }));
    } else if (req.url === '/api/chat') {
      state.chats.push(json);
      if (!state.loaded.has(json.model) && loadMs) await new Promise((r) => setTimeout(r, loadMs));
      state.loaded.add(json.model);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      const text = typeof state.reply === 'function' ? state.reply(json) : state.reply;
      const chars = [...text];
      let closed = false;
      res.on('close', () => { closed = true; });
      for (let i = 0; i < chars.length && !closed; i += chunk) {
        res.write(JSON.stringify({ model: json.model, message: { role: 'assistant', content: chars.slice(i, i + chunk).join('') }, done: false }) + '\n');
        await new Promise((r) => setTimeout(r, state.delayMs));
      }
      if (!closed) res.end(JSON.stringify({ model: json.model, message: { role: 'assistant', content: '' }, done: true }) + '\n');
    } else if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: state.v1Models.map((id) => ({ id, object: 'model', created: 0, owned_by: 'library' })) }));
    } else if (req.url === '/v1/chat/completions') {
      state.v1.push({ at: Date.now(), headers: { ...req.headers }, body: json });
      state.onV1?.(json);
      if (state.v1Status) {
        res.writeHead(state.v1Status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `model "${json.model}" not found, try pulling it first`, type: 'api_error' } }));
        return;
      }
      const text = typeof state.reply === 'function' ? state.reply(json) : state.reply;
      if (!json.stream) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'chat.completion', model: json.model, choices: [{ index: 0, message: { role: 'assistant', content: text } }] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      let closed = false;
      res.on('close', () => { if (!res.writableFinished) { closed = true; state.v1Aborted += 1; } });
      const chars = [...text];
      for (let i = 0; i < chars.length && !closed; i += chunk) {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: chars.slice(i, i + chunk).join('') } }] })}\n\n`);
        await new Promise((r) => setTimeout(r, state.delayMs));
      }
      if (!closed) res.end('data: [DONE]\n\n');
    } else {
      res.statusCode = 404;
      res.end('{"error":"not found"}');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  };
}
