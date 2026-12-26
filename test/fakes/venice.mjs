// Fake Venice video API for tests and for manual runs (VENICE_URL=http://127.0.0.1:<port>).
//   node test/fakes/venice.mjs --serve 4399 [--mp4 file.mp4]
// Import-safe and silent without --serve (node --test picks up every file under test/).
//
// Behaviour is steered by markers in the prompt:
//   [402] [401] → that status at submit        [422] → rejected at submit, refunded
//   [422-later] → rejected while processing    [429x2] → overloaded twice, then accepted
//   [slow] → never finishes                    [expire] → retrieve answers 404
//   [cut] → the MP4 breaks off half-way the first time it is fetched, and comes whole after that
//   [short] → the first time, a complete answer that carries only half the MP4
// Models whose id contains "longcat" answer COMPLETED + download_url instead of an MP4 body.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

export const GOOD_KEY = 'vk-test-GOOD-key-k3Qa';

const spec = (id, name, privacy, model_type, extra = {}) => ({
  id, object: 'model', type: 'video', owned_by: 'venice.ai',
  model_spec: {
    name, privacy, offline: extra.offline ?? false, uncensored: !extra.censored,
    model_sets: extra.censored ? ['photorealistic'] : ['uncensored', 'photorealistic'],
    constraints: {
      model_type,
      aspect_ratios: extra.aspect_ratios || [],
      resolutions: extra.resolutions ?? ['480P', '768P', '1080P'],
      durations: extra.durations || ['5s', '10s', '15s'],
      audio: extra.audio ?? true,
      audio_configurable: extra.audio_configurable ?? false,
      audio_input: false, per_reference_audio: false, video_input: false,
      ...(extra.limit ? { prompt_character_limit: extra.limit } : {}),
      ...(extra.min_short_side ? { reference_image_min_short_side_pixels: extra.min_short_side } : {}),
    },
  },
});

export const CATALOG = [
  spec('minimax-h3-max-turbo-image-to-video', 'MiniMax H3 Max Turbo', 'private', 'image-to-video', { limit: 10000 }),
  spec('minimax-h3-max-turbo-text-to-video', 'MiniMax H3 Max Turbo', 'private', 'text-to-video', { limit: 10000, aspect_ratios: ['16:9', '1:1', '9:16'] }),
  spec('longcat-distilled-image-to-video', 'LongCat Distilled', 'private', 'image-to-video', { resolutions: ['720p'], durations: ['5s', '10s', '30s'], audio: false }),
  spec('ovi-image-to-video', 'Ovi', 'private', 'image-to-video', { resolutions: [], durations: ['5s'] }),
  spec('wan-2-2-enhanced-image-to-video', 'Wan 2.2 Enhanced', 'anonymized', 'image-to-video', { resolutions: ['720p', '480p'], durations: ['5s', '8s'], audio: false }),
  spec('wan-2.6-image-to-video', 'Wan 2.6', 'anonymized', 'image-to-video', { resolutions: ['1080p', '720p'], audio_configurable: true, min_short_side: 720 }),
  // Filtered out:
  spec('kling-censored-image-to-video', 'Kling', 'private', 'image-to-video', { censored: true }),
  spec('old-offline-image-to-video', 'Old', 'private', 'image-to-video', { offline: true }),
  spec('vidu-reference-to-video', 'Vidu Ref', 'private', 'image-to-video'),
  spec('wan-multi-angle-image-to-video', 'Multi', 'anonymized', 'image-to-video'),
  spec('upscaler', 'Upscaler', 'private', 'video-upscale'),
];

const PRICES = { '480P': 0.15, '768P': 0.24, '1080P': 0.48, '720p': 0.4, '480p': 0.2, '1080p': 0.8 };
export function fakeQuote(model, duration, resolution) {
  const secs = Number(String(duration).replace('s', '')) || 5;
  let base = PRICES[resolution] ?? 0.22;
  if (model.startsWith('longcat')) base = 0.09;
  return Math.round(base * (secs / 5) * 100) / 100;
}

// A real, playable 2-second H.264 MP4 (464×688, one flat colour), so Quick Look and <video> work.
const SAMPLE_MP4 = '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';
export function fakeMp4() {
  return Buffer.from(SAMPLE_MP4, 'base64');
}

export async function startFakeVenice({ port = 0, mp4File, processingPolls = 2, average = 145000 } = {}) {
  const mp4 = mp4File ? fs.readFileSync(mp4File) : fakeMp4();
  const state = { jobs: new Map(), requests: [], deleted: new Set(), counters: {} };
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url, 'http://x');
    const auth = req.headers.authorization || '';
    state.requests.push({ method: req.method, path: url.pathname, body, auth });
    const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const needKey = () => { if (auth !== `Bearer ${GOOD_KEY}`) { json(401, { error: 'Authentication failed' }); return false; } return true; };

    if (req.method === 'GET' && url.pathname === '/models') return json(200, { object: 'list', type: 'video', data: CATALOG });
    if (req.method === 'POST' && url.pathname === '/video/quote') {
      const m = CATALOG.find((x) => x.id === body.model);
      if (!m) return json(404, { error: `Specified model not found: ${body.model}.` });
      return json(200, { quote: fakeQuote(body.model, body.duration, body.resolution) });
    }
    if (req.method === 'GET' && url.pathname === '/api_keys/rate_limits') {
      if (!needKey()) return;
      return json(200, { data: { balances: { USD: 5 } } });
    }
    if (req.method === 'POST' && url.pathname === '/video/queue') {
      if (!needKey()) return;
      const m = CATALOG.find((x) => x.id === body.model);
      if (!m) return json(404, { error: 'model not found' });
      const c = m.model_spec.constraints;
      const allowed = new Set(['model', 'prompt', 'duration', 'negative_prompt']);
      if (c.resolutions.length) allowed.add('resolution');
      if (c.model_type === 'image-to-video') allowed.add('image_url');
      if (c.model_type === 'text-to-video' && c.aspect_ratios.length) allowed.add('aspect_ratio');
      if (c.audio_configurable) allowed.add('audio');
      const unknown = Object.keys(body).filter((k) => !allowed.has(k));
      if (unknown.length) return json(400, { error: `Unrecognized key(s) in object: ${unknown.join(', ')}` });
      if (c.model_type === 'image-to-video' && !/^data:image\/jpeg;base64,/.test(body.image_url || '')) return json(400, { error: 'image_url must be a JPEG data URL' });
      const p = body.prompt || '';
      if (p.includes('[401]')) return json(401, { error: 'Authentication failed' });
      if (p.includes('[402]')) return json(402, { error: 'Insufficient balance' });
      if (p.includes('[422]')) return json(422, { error: 'Content policy', credits_refunded: true, suggested_prompt: 'a calm lake at dawn' });
      const m429 = /\[429x(\d)\]/.exec(p);
      if (m429) {
        state.counters[p] = (state.counters[p] || 0) + 1;
        if (state.counters[p] <= Number(m429[1])) return json(429, { error: 'Model at capacity' });
      }
      const queue_id = randomUUID();
      const viaUrl = body.model.includes('longcat');
      const port = server.address().port;
      state.jobs.set(queue_id, { body, polls: 0, viaUrl, download: viaUrl ? `http://127.0.0.1:${port}/download/${queue_id}.mp4` : null });
      return json(200, { model: body.model, queue_id, ...(viaUrl ? { download_url: state.jobs.get(queue_id).download } : {}) });
    }
    if (req.method === 'POST' && url.pathname === '/video/retrieve') {
      if (!needKey()) return;
      const j = state.jobs.get(body.queue_id);
      if (!j || state.deleted.has(body.queue_id) || j.body.prompt.includes('[expire]')) return json(404, { error: 'Not found' });
      j.polls++;
      if (j.body.prompt.includes('[422-later]') && j.polls >= 2) return json(422, { error: 'Rejected by upstream', credits_refunded: true });
      if (j.body.prompt.includes('[slow]') || j.polls <= processingPolls) {
        return json(200, { status: 'PROCESSING', average_execution_time: average, execution_duration: j.polls * 5000 });
      }
      if (j.viaUrl) return json(200, { status: 'COMPLETED' });
      if (body.delete_media_on_completion) state.deleted.add(body.queue_id);
      if (j.body.prompt.includes('[short]') && !j.cut) { j.cut = true; res.writeHead(200, { 'Content-Type': 'video/mp4' }); return res.end(mp4.subarray(0, mp4.length >> 1)); }
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': mp4.length });
      if (j.body.prompt.includes('[cut]') && !j.cut) { j.cut = true; return res.write(mp4.subarray(0, mp4.length >> 1), () => req.socket.destroy()); }
      return res.end(mp4);
    }
    if (url.pathname.startsWith('/download/')) {
      const id = url.pathname.slice('/download/'.length).replace(/\.mp4$/, '');
      if (state.deleted.has(id)) return json(404, { error: 'gone' });
      if (req.method === 'DELETE') { state.deleted.add(id); res.writeHead(204); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': mp4.length });
      return res.end(mp4);
    }
    if (req.method === 'POST' && url.pathname === '/video/complete') {
      if (!needKey()) return;
      state.deleted.add(body.queue_id);
      return json(200, { success: true });
    }
    json(404, { error: 'not found' });
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  };
}

// Only when this file is the one being run: the other fake imports it for the sample MP4.
const i = process.argv.indexOf('--serve');
if (i >= 0 && path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  const mi = process.argv.indexOf('--mp4');
  const fake = await startFakeVenice({ port: Number(process.argv[i + 1] || 4399), mp4File: mi >= 0 ? process.argv[mi + 1] : undefined, processingPolls: 6 });
  process.stdout.write(`fake Venice on ${fake.url} (key: ${GOOD_KEY})\n`);
}
