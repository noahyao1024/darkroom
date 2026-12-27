// Fake OpenUncensored video API for tests and for manual runs
// (DARKROOM_VIDEO_PROVIDER=openuncensored OPENUNCENSORED_URL=http://127.0.0.1:<port>).
//   node test/fakes/openuncensored.mjs --serve 4398 [--mp4 file.mp4]
// Import-safe and silent without --serve (node --test picks up every file under test/).
//
// Shapes follow the public reference: the catalog entries are the real ones, a Video object has
// { id, object, model, status, progress, seconds, size, error, created_at, completed_at, expires_at, ou },
// and errors are { error: { message, type, param, code, request_id } }. It is stricter than the real
// thing in one way: a field it does not know is a 400, so a test notices anything extra being sent.
// There is no DELETE and no cancel, as on the real one; any other method answers 405.
//
// Behaviour is steered by markers in the prompt:
//   [401] [402] [502] → that status at create       [rejected] → 422 upstream_rejected_request
//   [rejected-400] → 400 upstream_rejected_request  [429x2] → rate limited twice, then accepted
//   [503x1] → billing_unavailable once              [drop] → the connection dies with no answer
//   [dropx1] → the same, once; then accepted        [drop-taken] → the same, but the clip is created
//   [late] → [drop-taken], and it is on the list of clips only from the third look on
//   [fail] → accepted, then status failed           [fail-policy] → failed, by the content policy
//   [fail-once] → the first clip with this prompt fails, the next one completes
//   [slow] → never finishes                         [lost] → GET /videos/{id} answers 404
//   [gone] → completed, but the MP4 has expired     [409x2] → the MP4 is "not ready" twice
//   [504] → the clip is created, but a gateway's 504 page is what comes back
//   [500] → the same, with their own 500 internal_error
//   [no-id] → created, and a 200 that names no id   [422-validation] → the framework's own 422 {"detail": [...]}
//   [octet] [no-type] → the MP4 as application/octet-stream, or with no Content-Type at all
//   [html] → a 200 HTML page where the MP4 should be [not-mp4] → octet-stream that is not an MP4
//   [odd-state] → the clip stays in a state the reference does not name ("rendering")
//   [cut] → the MP4 breaks off half-way the first time it is fetched, and comes whole after that
//   [poll-500x2] → asking about the clip answers 500 twice, then as usual
//   [short] [empty] → the first time, a complete answer that carries only half the MP4, or none of it
// A clip belongs to the key that created it: with the other key it is a 404, as on the real one, and
// GET /videos?limit= lists only that key's, newest first. `state.list` replaces that answer: () => [status, body], or null for the usual one.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { fakeMp4 } from './venice.mjs';

export const GOOD_OU_KEY = 'ou-test-GOOD-key-7xQz';
/** A second key, as a top-up without "Add to a key I already have" would hand out: another account. */
export const OTHER_OU_KEY = 'ou-test-OTHER-key-9wRt';

const DAY_S = 24 * 3600;
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const model = (id, name, description, o) => ({
  id, object: 'model', type: 'video', name, description,
  tags: ['image-to-video', ...(o.audio ? ['audio'] : [])], operations: ['image-to-video'], input_image: 'required',
  seconds: o.seconds, default_seconds: 5, resolutions: o.resolutions, default_resolution: o.resolutions[0] ?? null,
  audio: o.audio, price_per_clip_usd: o.prices.find((p) => p.seconds === 5 && p.resolution === (o.resolutions[0] ?? null)).usd,
  prices: o.prices, typical_wait_s: o.wait, providers: ['venice'],
});

const CHILI = [0.13, 0.17, 0.21, 0.26, 0.3, 0.35, 0.4, 0.46, 0.51, 0.57, 0.63, 0.69];
export const OU_CATALOG = [
  model('minimax-h3-chili-image-to-video', 'MiniMax H3 Chili', 'Animates an image into a 4 to 15 second clip at 768p with sound.', {
    seconds: range(4, 15), resolutions: ['768p'], audio: true, wait: [35, 70],
    prices: range(4, 15).map((s, i) => ({ seconds: s, resolution: '768p', usd: CHILI[i] })),
  }),
  model('wan-2.2-enhanced-image-to-video', 'Wan 2.2 Enhanced', 'Animates an image into a 5 or 8 second clip at up to 720p, without sound.', {
    seconds: [5, 8], resolutions: ['720p', '480p'], audio: false, wait: [50, 70],
    prices: [{ seconds: 5, resolution: '720p', usd: 0.4 }, { seconds: 5, resolution: '480p', usd: 0.2 }, { seconds: 8, resolution: '720p', usd: 0.64 }, { seconds: 8, resolution: '480p', usd: 0.32 }],
  }),
  model('ovi-image-to-video', 'Ovi', 'Animates an image into a 5 second clip with sound.', {
    seconds: [5], resolutions: [], audio: true, wait: [100, 220],
    prices: [{ seconds: 5, resolution: null, usd: 0.22 }],
  }),
  // Not ones this app can drive; the adapter leaves them out:
  { id: 'future-text-to-video', object: 'model', type: 'video', name: 'Future T2V', operations: ['text-to-video'], input_image: 'none', seconds: [5], default_seconds: 5, resolutions: ['720p'], default_resolution: '720p', audio: false, price_per_clip_usd: 0.1, prices: [{ seconds: 5, resolution: '720p', usd: 0.1 }], providers: ['venice'] },
  { id: 'z-image-turbo', object: 'model', type: 'image', name: 'Z-Image Turbo', operations: ['image-to-video'], seconds: [5], prices: [{ seconds: 5, resolution: null, usd: 0.01 }] },
  { id: 'unpriced-image-to-video', object: 'model', type: 'video', name: 'Unpriced', operations: ['image-to-video'], input_image: 'required', seconds: [5], default_seconds: 5, resolutions: [], default_resolution: null, audio: false, prices: [] },
];

export function ouPrice(modelId, seconds, resolution) {
  const m = OU_CATALOG.find((x) => x.id === modelId);
  return m?.prices.find((p) => p.seconds === Number(seconds) && p.resolution === (resolution ?? null))?.usd ?? null;
}

const ERROR_TYPES = { 400: 'invalid_request_error', 401: 'authentication_error', 402: 'insufficient_quota', 404: 'not_found_error', 405: 'invalid_request_error', 409: 'invalid_request_error', 410: 'invalid_request_error', 422: 'invalid_request_error', 429: 'rate_limit_error' };

/**
 * opts: processingPolls (status reads before `completed`), credit (USD on the key),
 * retryAfter (seconds sent with 429/503; none by default), redirectContent (the MP4 comes by a 302
 * to the signed link on another origin, as a storage redirect would), typicalWait ([min, max]
 * seconds, in place of every model's `typical_wait_s`), retentionS (how long a finished clip is kept;
 * 7 days as on the real one), createDelay (ms between making a clip and answering the create).
 */
export async function startFakeOpenUncensored({ port = 0, mp4File, processingPolls = 2, credit = 5, retryAfter = null, redirectContent = false, typicalWait = null, retentionS = 7 * DAY_S, createDelay = 0 } = {}) {
  const mp4 = mp4File ? fs.readFileSync(mp4File) : fakeMp4();
  const state = { videos: new Map(), requests: [], counters: {}, downloads: [], spent: 0, list: null };
  let dlPort = 0;

  const view = (v) => ({
    id: v.id, object: 'video', model: v.model, status: v.status, progress: v.progress, seconds: String(v.seconds),
    size: v.status === 'completed' ? '464x688' : null, error: v.error,
    created_at: v.created_at, completed_at: v.completed_at, expires_at: v.expires_at,
    ou: { price_usd: v.price, audio: v.audio, ...(v.status === 'completed' ? { download_url: `http://127.0.0.1:${dlPort}/dl/${v.id}.mp4?sig=${v.sig}` } : {}) },
  });
  const pending = () => [...state.videos.values()].filter((v) => v.status === 'queued' || v.status === 'in_progress').reduce((s, v) => s + v.price, 0);
  const remaining = () => Math.round((credit - state.spent - pending()) * 100) / 100;

  // Move a video along: queued → in_progress → completed | failed, one step per status read.
  function advance(v) {
    if (v.status === 'completed' || v.status === 'failed') return;
    v.polls++;
    const p = v.body.prompt;
    if (p.includes('[slow]')) { v.status = 'in_progress'; v.progress = Math.min(90, v.polls * 5); return; }
    if (p.includes('[odd-state]')) { v.status = 'rendering'; v.progress = 40; return; }
    if (v.polls <= processingPolls) { v.status = v.polls === 1 ? 'queued' : 'in_progress'; v.progress = v.polls === 1 ? 0 : Math.min(95, Math.round((v.polls / (processingPolls + 1)) * 100)); return; }
    if (p.includes('[fail-policy]')) { v.status = 'failed'; v.error = { code: 'content_policy_violation', message: 'The provider refused this input under its content policy.' }; return; }
    if (p.includes('[fail]') || v.failOnce) { v.status = 'failed'; v.error = { code: 'generation_failed', message: 'The provider could not finish the clip.' }; return; }
    v.status = 'completed';
    v.progress = 100;
    v.completed_at = Math.floor(Date.now() / 1000);
    v.expires_at = v.completed_at + retentionS;
    state.spent = Math.round((state.spent + v.price) * 100) / 100; // charged only now
  }

  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { body = null; }
    const url = new URL(req.url, 'http://x');
    const auth = req.headers.authorization || '';
    state.requests.push({ method: req.method, path: url.pathname, search: url.search, body, auth, type: req.headers['content-type'] || '', at: Date.now() });
    const json = (status, obj, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };
    const fail = (status, code, message, headers = {}) => json(status, { error: { message, type: ERROR_TYPES[status] || 'api_error', param: null, code, request_id: `req_${randomBytes(6).toString('hex')}` } }, headers);
    const needKey = () => {
      if (auth === `Bearer ${GOOD_OU_KEY}` || auth === `Bearer ${OTHER_OU_KEY}`) return true;
      fail(401, 'invalid_api_key', 'Invalid or missing API key.', { 'WWW-Authenticate': 'Bearer' });
      return false;
    };
    const wait = retryAfter === null ? {} : { 'Retry-After': String(retryAfter) };

    if (req.method === 'GET' && url.pathname === '/videos/models') {
      return json(200, { object: 'list', data: typicalWait ? OU_CATALOG.map((m) => ({ ...m, typical_wait_s: typicalWait })) : OU_CATALOG });
    }
    if (req.method === 'GET' && url.pathname === '/credits') {
      if (!needKey()) return;
      return json(200, { object: 'credits', data: { remaining_usd: remaining(), balance_usd: Math.round((credit - state.spent) * 100) / 100, pending_usage_usd: Math.round(pending() * 100) / 100, currency: 'usd', top_up_url: 'https://openuncensored.com/credits' } });
    }

    if (req.method === 'GET' && url.pathname === '/videos') {
      if (!needKey()) return;
      const other = state.list?.();
      if (other) return json(...other);
      const mine = [...state.videos.values()].filter((v) => v.owner === auth && !(v.hiddenLooks-- > 0)).reverse();
      return json(200, { object: 'list', data: mine.slice(0, Number(url.searchParams.get('limit') ?? 20)).map(view) });
    }

    if (req.method === 'POST' && url.pathname === '/videos') {
      if (!needKey()) return;
      if (!body || !/^application\/json/.test(req.headers['content-type'] || '')) return fail(400, 'invalid_request', 'The body failed validation.');
      const known = new Set(['model', 'prompt', 'image', 'input_reference', 'image_url', 'seconds', 'resolution', 'size']);
      const unknown = Object.keys(body).filter((k) => !known.has(k));
      if (unknown.length) return fail(400, 'invalid_request', `Unknown field(s): ${unknown.join(', ')}`);
      const m = OU_CATALOG.find((x) => x.id === body.model && x.type === 'video' && x.operations.includes('image-to-video') && x.prices.length);
      if (!m) return fail(404, 'model_not_found', `No model with id ${String(body.model).slice(0, 80)}.`);
      const p = typeof body.prompt === 'string' ? body.prompt : '';
      if (!p.trim()) return fail(400, 'invalid_request', 'prompt is required.');
      if (p.length > 4000) return fail(400, 'prompt_too_long', 'A video prompt takes up to 4000 characters.');
      const image = body.image ?? body.input_reference ?? body.image_url;
      if (typeof image !== 'string' || !image) return fail(400, 'missing_image', 'Every video model needs one image, the first frame.');
      if (/^https:\/\//.test(image)) state.linkedImages = (state.linkedImages || 0) + 1; // the real one would go and fetch it
      else if (!/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(image) && !/^[A-Za-z0-9+/=]+$/.test(image)) return fail(400, 'invalid_image', 'The input image could not be read.');
      if (image.length > 20 * 1024 * 1024 * 1.4) return fail(400, 'image_too_large', 'The video input image is over 20 MB.');
      const secs = body.seconds === undefined ? m.default_seconds : Number(body.seconds);
      if (!m.seconds.includes(secs)) return fail(400, 'invalid_seconds', `seconds must be one of ${m.seconds.join(', ')}.`);
      const resolution = body.resolution ?? m.default_resolution;
      if (m.resolutions.length ? !m.resolutions.includes(resolution) : body.resolution !== undefined) return fail(400, 'invalid_resolution', 'resolution does not match one of the model\'s resolutions.');
      const price = ouPrice(m.id, secs, m.resolutions.length ? resolution : null);

      if (p.includes('[drop]')) return req.socket.destroy();
      if (p.includes('[dropx1]') && (state.counters[p] = (state.counters[p] || 0) + 1) === 1) return req.socket.destroy();
      if (p.includes('[401]')) return fail(401, 'invalid_api_key', 'Invalid or missing API key.', { 'WWW-Authenticate': 'Bearer' });
      if (p.includes('[402]') || remaining() < price) return fail(402, 'insufficient_credit', 'Not enough credit for the clip.');
      if (p.includes('[502]')) return fail(502, 'upstream_error', 'The video provider would not queue the job. Nothing was charged.');
      if (p.includes('[rejected-400]')) return fail(400, 'upstream_rejected_request', 'The provider rejected the request itself.');
      if (p.includes('[rejected]')) return fail(422, 'upstream_rejected_request', 'The provider rejected the request itself.');
      const again = /\[(429|503)x(\d)\]/.exec(p);
      if (again) {
        state.counters[p] = (state.counters[p] || 0) + 1;
        if (state.counters[p] <= Number(again[2])) {
          return again[1] === '429' ? fail(429, 'rate_limit_exceeded', 'Every provider for the model is rate limited.', wait)
            : fail(503, 'billing_unavailable', 'Credits could not be checked for a moment.', wait);
        }
      }
      if (p.includes('[422-validation]')) return json(422, { detail: [{ type: 'int_parsing', loc: ['body', 'seconds'], msg: 'Input should be a valid integer', input: 'five' }] });
      const v = {
        id: `video_${randomBytes(12).toString('hex')}`, sig: randomBytes(8).toString('hex'), owner: auth, body, model: m.id, seconds: secs, price, audio: m.audio,
        status: 'queued', progress: 0, polls: 0, contentReads: 0, error: null, hiddenLooks: p.includes('[late]') ? 2 : 0,
        created_at: Math.floor(Date.now() / 1000), completed_at: null, expires_at: null,
      };
      if (p.includes('[fail-once]')) { state.counters[p] = (state.counters[p] || 0) + 1; v.failOnce = state.counters[p] === 1; }
      state.videos.set(v.id, v);
      if (createDelay) await new Promise((r) => setTimeout(r, createDelay));
      // Created all the same, whatever the answer says.
      if (p.includes('[drop-taken]') || p.includes('[late]')) return req.socket.destroy();
      if (p.includes('[504]')) { res.writeHead(504, { 'Content-Type': 'text/html' }); return res.end('<html><body><h1>504 Gateway Time-out</h1></body></html>'); }
      if (p.includes('[500]')) return fail(500, 'internal_error', 'A router bug. Check the router logs.');
      if (p.includes('[no-id]')) return json(200, { object: 'video', status: 'queued', progress: 0 });
      return json(200, view(v));
    }

    const one = /^\/videos\/([^/]+)(\/content)?$/.exec(url.pathname);
    if (req.method === 'GET' && one) {
      if (!needKey()) return;
      const v = state.videos.get(decodeURIComponent(one[1]));
      if (!v || v.owner !== auth || v.body.prompt.includes('[lost]')) return fail(404, 'video_not_found', 'No video with that id on this account.');
      const hiccup = /\[poll-500x(\d)\]/.exec(v.body.prompt);
      if (!one[2] && hiccup && (v.hiccups = (v.hiccups || 0) + 1) <= Number(hiccup[1])) return fail(500, 'internal_error', 'A router bug. Check the router logs.');
      if (!one[2]) { advance(v); return json(200, view(v)); }
      if (v.status !== 'completed') return fail(409, 'video_not_ready', 'The clip has not completed yet.');
      if (v.body.prompt.includes('[gone]')) return fail(410, 'video_expired', 'The clip was deleted after 7 days.');
      v.contentReads++;
      const notYet = /\[409x(\d)\]/.exec(v.body.prompt);
      if (notYet && v.contentReads <= Number(notYet[1])) return fail(409, 'video_not_ready', 'The clip has not completed yet.');
      if (redirectContent) { res.writeHead(302, { Location: view(v).ou.download_url }); return res.end(); }
      const pr = v.body.prompt;
      if (pr.includes('[html]')) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end('<html><body>Just a moment...</body></html>'); }
      if (pr.includes('[not-mp4]')) { res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); return res.end(Buffer.from('this is not a video file at all')); }
      if (pr.includes('[no-type]')) { res.writeHead(200, { 'Content-Length': mp4.length }); return res.end(mp4); }
      if (pr.includes('[short]') && v.contentReads === 1) { res.writeHead(200, { 'Content-Type': 'video/mp4' }); return res.end(mp4.subarray(0, mp4.length >> 1)); }
      if (pr.includes('[empty]') && v.contentReads === 1) { res.writeHead(200, { 'Content-Type': 'video/mp4' }); return res.end(); }
      if (pr.includes('[cut]') && v.contentReads === 1) {
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': mp4.length });
        return res.write(mp4.subarray(0, mp4.length >> 1), () => req.socket.destroy());
      }
      res.writeHead(200, { 'Content-Type': pr.includes('[octet]') ? 'application/octet-stream' : 'video/mp4', 'Content-Length': mp4.length });
      return res.end(mp4);
    }
    if (url.pathname === '/videos' || one) return fail(405, 'method_not_allowed', 'Method not allowed.');
    fail(404, 'not_found', 'Not found.');
  });

  // The signed MP4 link lives on another origin, and needs no key: whoever holds the link can read it.
  const dl = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const m = /^\/dl\/([^/]+)\.mp4$/.exec(url.pathname);
    const v = m ? state.videos.get(m[1]) : null;
    state.downloads.push({ method: req.method, path: url.pathname, auth: req.headers.authorization || '' });
    if (!v || url.searchParams.get('sig') !== v.sig || req.method !== 'GET') { res.writeHead(403); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': mp4.length });
    res.end(mp4);
  });

  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  await new Promise((r) => dl.listen(0, '127.0.0.1', r));
  dlPort = dl.address().port;
  const close = (s) => new Promise((r) => { s.closeAllConnections(); s.close(r); });
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}`,
    close: async () => { await close(server); await close(dl); },
  };
}

const i = process.argv.indexOf('--serve');
if (i >= 0 && path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  const mi = process.argv.indexOf('--mp4');
  const fake = await startFakeOpenUncensored({ port: Number(process.argv[i + 1] || 4398), mp4File: mi >= 0 ? process.argv[mi + 1] : undefined, processingPolls: 6 });
  process.stdout.write(`fake OpenUncensored on ${fake.url} (key: ${GOOD_OU_KEY})\n`);
}
