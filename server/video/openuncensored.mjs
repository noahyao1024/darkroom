// OpenUncensored video API (design §5.4). Image to video only, shaped like OpenAI's Videos API.
//   GET  /videos/models         the catalog: lengths, resolutions and the price of each (no key)
//   POST /videos                → Video { id, status: 'queued' }
//   GET  /videos/{id}           → Video { status: queued | in_progress | completed | failed, progress, error, expires_at, ou }
//   GET  /videos/{id}/content   → the MP4 (409 before it completes, 410 once it has expired)
//   GET  /videos?limit=20       → what this key made, newest first: where a create without a clear answer is looked for
//   GET  /credits               → what is left on the key; this is how a key is tested
// What it does not have: a quote endpoint (the catalog carries every price), text to video, cancel,
// and delete. A finished clip stays on their side until it expires, 7 days later.
import { ProviderError } from './error.mjs';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
export const PROMPT_LIMIT = 4000;
const RETRY_AFTER_CAP_MS = 60_000;
// How far back their list is read. The reference shows this number, and names neither a larger one nor a second page.
const LIST_LIMIT = 20;

export const OPENUNCENSORED = {
  id: 'openuncensored',
  name: 'OpenUncensored',
  secret: 'openuncensored_key',
  key_prefix: 'ou-',
  text_to_video: false,
  // No delete endpoint: the clip stays there for this many days after it completes.
  remote_delete: false,
  retention_days: 7,
  // Credit is checked at create and taken when the clip completes; a failed clip costs nothing.
  charge: 'on_completion',
  defaults: { video_model: 'minimax-h3-chili-image-to-video', video_model_t2v: '', video_duration: '5s', video_resolution: '768p' },
};

const resValue = (r) => (/^(\d+)/.test(r) ? Number(/^(\d+)/.exec(r)[1]) : 0);
const seconds = (d) => Number(String(d ?? '').replace(/s$/, ''));
const priceKey = (secs, resolution) => `${secs}|${resolution || ''}`;

/** Models this app can drive: one first frame in, one clip out, with a known price. */
export function isSelectable(m) {
  return !!m && typeof m.id === 'string' && m.type === 'video'
    && Array.isArray(m.operations) && m.operations.includes('image-to-video')
    && Array.isArray(m.seconds) && m.seconds.some(Number.isInteger)
    && Array.isArray(m.prices) && m.prices.length > 0;
}

export function normalizeModel(m) {
  const secs = [...new Set(m.seconds.filter((s) => Number.isInteger(s) && s > 0))].sort((a, b) => a - b);
  const resolutions = [...new Set((m.resolutions || []).filter((r) => typeof r === 'string'))].sort((a, b) => resValue(a) - resValue(b));
  const prices = {};
  for (const p of m.prices) {
    if (Number.isInteger(p?.seconds) && typeof p.usd === 'number' && p.usd >= 0) prices[priceKey(p.seconds, p.resolution)] = p.usd;
  }
  const defaultSecs = secs.includes(m.default_seconds) ? m.default_seconds : secs.includes(5) ? 5 : secs[0];
  const default_resolution = resolutions.includes(m.default_resolution) ? m.default_resolution : resolutions.at(-1) || null;
  const wait = Array.isArray(m.typical_wait_s) ? m.typical_wait_s.filter((n) => typeof n === 'number' && n > 0) : [];
  return {
    id: m.id,
    name: typeof m.name === 'string' && m.name ? m.name : m.id,
    // Neither of Venice's two labels fits: the request goes to OpenUncensored, which hands it to `upstream`.
    privacy: 'relayed',
    upstream: Array.isArray(m.providers) ? m.providers.filter((p) => typeof p === 'string').slice(0, 5) : [],
    model_type: 'image-to-video',
    durations: secs.map((s) => `${s}s`),
    resolutions,
    aspect_ratios: [],
    audio: !!m.audio,
    audio_configurable: false,
    prompt_character_limit: PROMPT_LIMIT,
    min_short_side: null,
    default_duration: `${defaultSecs}s`,
    default_resolution,
    quote5: prices[priceKey(defaultSecs, default_resolution)] ?? null,
    typical_wait_ms: wait.length ? Math.max(...wait) * 1000 : null,
    prices,
  };
}

export function sortModels(models) {
  return [...models].sort((a, b) => (a.quote5 ?? Infinity) - (b.quote5 ?? Infinity) || a.id.localeCompare(b.id));
}

/**
 * The first frame goes inline, as the JPEG this app made from a picture in its own library. The API
 * also takes an https link and would fetch it; a link is never sent (design §6.3).
 */
export function submitBody(model, { prompt, duration, resolution, image_url }) {
  if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(image_url || '')) throw new ProviderError('bad_request', { detail: 'first frame must be an inline JPEG' });
  const body = { model: model.id, prompt, image: image_url, seconds: seconds(duration) };
  if (model.resolutions.length && resolution) body.resolution = resolution;
  return body;
}

const str = (v) => (typeof v === 'string' ? v : '');

async function readError(res) {
  let body = null;
  try { body = await res.json(); } catch { /* not json: a gateway's page, or nothing */ }
  const e = body?.error;
  if (typeof e === 'string') return { code: '', type: '', message: e };
  if (e && typeof e === 'object') return { code: str(e.code), type: str(e.type), message: str(e.message) };
  // Their framework's own answer to a request it could not read: {"detail": "…"} or {"detail": [{loc, msg}]}.
  const d = body?.detail;
  const message = typeof d === 'string' ? d
    : Array.isArray(d) ? d.map((x) => [Array.isArray(x?.loc) ? x.loc.join('.') : '', str(x?.msg)].filter(Boolean).join(': ')).filter(Boolean).join('; ') : '';
  return { code: '', type: '', message };
}

// Whether a "no" is about the content, as far as their words tell. Kept narrow on purpose: "refused",
// "blocked" or "not allowed" alone say nothing about content. What they said is always shown next to
// our reading of it, and neither reading is ever sent again by itself (design §6.4).
const CONTENT_CODE = /content_?(policy|filter|violation|moderation)|polic|moderat|safety|nsfw|sensitive|flagged/i;
const CONTENT_WORDS = /content[\s_-]*(policy|filter|moderation|violation)|content[^.]{0,24}(flagged|violat|blocked|rejected|refused)|moderat|safety (system|filter|policy|check)|nsfw|violat\w*[^.]{0,30}polic|polic\w*[^.]{0,30}violat|prohibited content|flagged/i;
const aboutContent = (code, words) => CONTENT_CODE.test(code) || CONTENT_WORDS.test(words);

const BY_CODE = {
  invalid_api_key: 'key_invalid',
  insufficient_credit: 'insufficient_balance',
  insufficient_quota: 'insufficient_balance',
  model_not_found: 'model_unavailable',
  // "No video with that id on this account": a clip is only visible to the key that created it, so with
  // another key it looks like this while it is still there. Not the end of it, unlike 410.
  video_not_found: 'not_found',
  video_expired: 'expired',
  video_not_ready: 'pending',
  rate_limit_exceeded: 'overloaded',
  concurrency_limit: 'overloaded',
  // Nothing was queued and they say when to come back.
  billing_unavailable: 'overloaded',
  not_ready: 'overloaded',
  no_provider_available: 'upstream',
  upstream_error: 'upstream',
  all_providers_failed: 'upstream',
  internal_error: 'upstream',
};
// At create, these say that nothing was queued. Any other failure on their side leaves that open.
const NOTHING_QUEUED = new Set(['upstream_error', 'all_providers_failed', 'no_provider_available']);

function retryAfterMs(res) {
  const n = Number(res.headers.get('retry-after'));
  return Number.isFinite(n) && n > 0 ? Math.min(n * 1000, RETRY_AFTER_CAP_MS) : 0;
}

// Their words are shown as they came, except what could be a secret said back to us: a key, a bearer
// token, an inline file, the query of a link (a signed one works for whoever holds it).
const scrub = (s) => String(s)
  .replace(/\bou-[\w-]{6,}/g, '[key]')
  .replace(/\b(bearer)\s+[^\s"',;]+/gi, '$1 [key]')
  .replace(/data:[\w/+.-]*;base64,[\w+/=]*/gi, '[data]')
  .replace(/(https?:\/\/[^\s?"'<>]+)\?[^\s"'<>]*/gi, '$1?…');
/** The same, and the key in use whatever it looks like. */
const withoutKey = (err, key) => {
  if (key && typeof err.detail === 'string') err.detail = err.detail.split(key).join('[key]');
  return err;
};

function errorFor(res, info, phase) {
  const { status } = res;
  const detail = scrub([info.code, info.message].filter(Boolean).join(': ')).slice(0, 200) || null;
  // Their upstream said no to the request itself, and the status is relayed as it came: it is not
  // about this key or its credit. Neither kind is ever sent again or reworded (design §6.4).
  if (info.code === 'upstream_rejected_request') {
    // 422 is how the upstream says "this content"; otherwise only their words can tell.
    const refusal = status === 422 || aboutContent(info.type, info.message);
    return new ProviderError(refusal ? 'content_rejected' : 'upstream_rejected', { status, refunded: false, detail });
  }
  let code = BY_CODE[info.code];
  if (!code) {
    // No code of theirs: the status alone. A bare 422 is their framework refusing a malformed request,
    // not a judgement of the content.
    if (status === 401) code = 'key_invalid';
    else if (status === 402) code = 'insufficient_balance';
    else if (status === 409 && phase === 'content') code = 'pending';
    else if (status === 410) code = 'expired';
    else if (status === 404 && phase !== 'submit') code = 'not_found';
    else if (status === 429) code = 'overloaded';
    else if (status >= 400 && status < 500) code = 'bad_request';
    else code = 'upstream';
  }
  // A create that failed on their side without saying that nothing was queued (a bug of theirs, or a
  // gateway's page in front of them) may have been taken all the same: not "press retry", which would
  // make a second clip (design §5.4).
  if (phase === 'submit' && code === 'upstream' && !NOTHING_QUEUED.has(info.code)) code = 'submit_unknown';
  const extra = { status };
  if (code === 'overloaded') extra.retry_after_ms = retryAfterMs(res);
  if (code === 'bad_request' || code === 'model_unavailable') extra.detail = detail;
  // There was an answer, only not one that settles it: what it was goes next to "may have been taken".
  if (code === 'submit_unknown') extra.detail = detail || `HTTP ${status}`;
  // While a clip is being collected these are asked again. If the wait runs out on them, the tile says
  // what the last answer was instead of only "no result".
  if (STEP[phase] && (code === 'upstream' || code === 'overloaded')) extra.detail = `${STEP[phase]}时 HTTP ${status}`;
  return new ProviderError(code, extra);
}

const STEP = { retrieve: '查询', content: '下载', list: '查列表' };

// The connection never opened, so the request cannot have arrived.
const NEVER_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL', 'UND_ERR_CONNECT_TIMEOUT']);
const neverSent = (e) => NEVER_SENT.has(e?.cause?.code) || /^(CERT_|ERR_TLS_|DEPTH_ZERO_|UNABLE_TO_|SELF_SIGNED_)/.test(e?.cause?.code || '');

/** A clip that ended as `failed`. Nothing is charged for it. */
function failure(video) {
  const e = video.error;
  const text = typeof e === 'string';
  const code = text ? '' : `${str(e?.code)} ${str(e?.type)}`;
  const message = text ? e : str(e?.message);
  const words = text ? e : [str(e?.code), str(e?.type), str(e?.message)].filter(Boolean).join(': ');
  return new ProviderError(aboutContent(code, message) ? 'content_rejected' : 'generation_failed', { refunded: true, detail: scrub(words).slice(0, 200) || null });
}

const isMp4 = (head) => head.length >= 8 && String.fromCharCode(...head.subarray(4, 8)) === 'ftyp';

// For saying what an answer looked like when it was not what the reference describes, without
// repeating anything that was in it: the names of its fields, or one short word of theirs.
const fieldNames = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.keys(o).filter((k) => /^[\w.-]{1,32}$/.test(k)).slice(0, 12).join(', ') : '');
const word = (x) => {
  const m = typeof x === 'string' ? /^[\w./+-]{1,40}/.exec(x) : null;
  return m ? (m[0].length < x.length ? `${m[0]}…` : m[0]) : null;
};
const KNOWN_STATES = new Set(['queued', 'in_progress', 'completed']);

/**
 * A request that ended without an answer, or with one that broke off after its first line (`status` is
 * set then). Only the kind of failure is kept: nothing of the request is in it.
 */
function noAnswer(e, phase, timeout, status) {
  const code = word(e?.cause?.code);
  const how = neverSent(e) ? '没有连上' : e?.name === 'TimeoutError' ? `${Math.round(timeout / 1000)} 秒没有答复` : `连接中断${code ? `（${code}）` : ''}`;
  // A create request that got no answer may still have been taken: say so instead of "not sent".
  if (phase === 'submit' && !neverSent(e)) return new ProviderError('submit_unknown', { detail: status ? `答复没有收全（HTTP ${status}）：${how}` : `没有等到答复：${how}` });
  return new ProviderError('network', STEP[phase] ? { detail: `${STEP[phase]}时${how}` } : {});
}

/** The first bytes of a body, and the body again with them put back. */
async function peek(body, want = 12) {
  const reader = body.getReader();
  const chunks = [];
  let have = 0;
  while (have < want) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    have += value.length;
  }
  const head = new Uint8Array(have);
  let at = 0;
  for (const c of chunks) { head.set(c, at); at += c.length; }
  const stream = new ReadableStream({
    start(ctl) { if (have) ctl.enqueue(head); },
    async pull(ctl) { const { done, value } = await reader.read(); if (done) ctl.close(); else ctl.enqueue(value); },
    cancel(reason) { return reader.cancel(reason); },
  });
  return { head, stream };
}

/**
 * opts: { baseUrl, getKey: () => string|null, fetch? }
 */
export function createOpenUncensored({ baseUrl, getKey, fetch: fetchImpl = globalThis.fetch }) {
  let cache = null;
  let inflight = null;

  async function call(path, { method = 'GET', body, auth = false, key, phase, timeout = 60_000 } = {}) {
    const headers = {};
    if (body) headers['Content-Type'] = 'application/json';
    if (auth) {
      const k = key ?? getKey();
      if (!k) throw new ProviderError('no_key');
      headers.Authorization = `Bearer ${k}`;
    }
    let res;
    try {
      res = await fetchImpl(baseUrl + path, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeout) });
    } catch (e) {
      throw noAnswer(e, phase, timeout);
    }
    if (!res.ok) throw withoutKey(errorFor(res, await readError(res), phase), headers.Authorization?.slice('Bearer '.length));
    return res;
  }

  /** What an answer says, or null when it is not JSON. One that broke off part-way is a failed request, and says so. */
  async function said(res, phase, timeout) {
    let text;
    try { text = await res.text(); } catch (e) { throw noAnswer(e, phase, timeout, res.status); }
    try { return JSON.parse(text); } catch { return null; }
  }

  async function fetchModels() {
    const res = await call('/videos/models');
    const raw = (await said(res))?.data;
    if (!Array.isArray(raw)) throw new ProviderError('upstream');
    return { fetched_at: Date.now(), models: sortModels(raw.filter(isSelectable).map(normalizeModel)) };
  }

  async function listModels({ force = false } = {}) {
    if (!force && cache && Date.now() - cache.fetched_at < HOUR) return cache;
    inflight ||= fetchModels().then((c) => { cache = c; return c; }).finally(() => { inflight = null; });
    try { return await inflight; } catch (e) { if (cache) return cache; throw e; }
  }

  /** From the catalog's price table. A combination that is not in it has no price: never guessed. */
  async function quote({ model, duration, resolution }) {
    const m = (await listModels()).models.find((x) => x.id === model);
    const price = m?.prices[priceKey(seconds(duration), m.resolutions.length ? resolution || m.default_resolution : null)];
    if (typeof price !== 'number') throw new ProviderError('upstream');
    return price;
  }

  return {
    id: OPENUNCENSORED.id,
    info: OPENUNCENSORED,
    listModels,
    quote,

    async submit(model, params) {
      const res = await call('/videos', { method: 'POST', body: submitBody(model, params), auth: true, phase: 'submit', timeout: 120_000 });
      const v = await said(res, 'submit', 120_000);
      // Accepted, but with no id to ask about: it may be running all the same.
      if (typeof v?.id !== 'string' || !v.id) {
        const fields = fieldNames(v);
        throw new ProviderError('submit_unknown', { detail: `答复里没有视频编号（HTTP ${res.status}${fields ? `，字段：${fields}` : v === null ? '，不是 JSON' : ''}）` });
      }
      return { queue_id: v.id, download_url: null };
    },

    async poll({ queue_id, model }) {
      const id = encodeURIComponent(queue_id);
      const v = await said(await call(`/videos/${id}`, { auth: true, phase: 'retrieve' }), 'retrieve', 60_000);
      if (v?.status === 'failed') throw withoutKey(failure(v), getKey());
      const waiting = {
        state: 'processing', execution_ms: null,
        average_ms: cache?.models.find((m) => m.id === model)?.typical_wait_ms ?? null,
        percent: Number.isFinite(v?.progress) ? Math.max(0, Math.min(100, v.progress)) : null,
        // A state the reference does not name is waited for like any other. If the wait runs out on it,
        // this is what the tile says, so that it is not just "no result" (design §5.4).
        note: KNOWN_STATES.has(v?.status) ? null : v === null ? '查询的答复不是 JSON'
          : `状态不在文档里：${typeof v.status === 'string' && v.status ? word(v.status) ?? '…' : '没有 status 字段'}`,
      };
      if (v?.status !== 'completed') return waiting;
      // Through the API with the key, never `ou.download_url`: that link works for anyone who holds it.
      let res;
      try {
        res = await call(`/videos/${id}/content`, { auth: true, phase: 'content', timeout: 300_000 });
      } catch (e) {
        if (e.code === 'pending') return waiting;
        throw e;
      }
      // The clip is charged by now, so it is not turned away over a header: `video/*` is taken as it is,
      // an error page or a JSON answer is not the clip, and anything else has to start like an MP4.
      const type = (res.headers.get('content-type') || '').toLowerCase();
      let body = res.body;
      if (!type.includes('video/')) {
        const notVideo = () => new ProviderError('upstream', { detail: `成片已完成，但下载到的不是视频（${word(type.split(';')[0].trim()) ?? '没有 Content-Type'}）` });
        if (!body || /^(text\/|application\/(json|xml|problem\+json))/.test(type)) throw notVideo();
        // Its first bytes may never come: that is a download that broke, like any other.
        const { head, stream } = await peek(body).catch((e) => { throw noAnswer(e, 'content', 300_000); });
        if (!isMp4(head)) { await stream.cancel().catch(() => {}); throw notVideo(); }
        body = stream;
      }
      const price = v.ou?.price_usd;
      return {
        state: 'video',
        body,
        price_usd: typeof price === 'number' && price >= 0 ? price : null,
        expires_at: Number.isFinite(v.expires_at) && v.expires_at > 0 ? v.expires_at * 1000 : Date.now() + OPENUNCENSORED.retention_days * DAY,
      };
    },

    /**
     * What this key made lately. This is how a create that got no clear answer is looked for (design §5.4),
     * so it is read strictly: an entry that does not say what it is might be the one that is looked for.
     * `oldest` is null when the list holds everything there is.
     */
    async recent() {
      const rows = (await said(await call(`/videos?limit=${LIST_LIMIT}`, { auth: true, phase: 'list' }), 'list', 60_000))?.data;
      const videos = Array.isArray(rows) ? rows.map((v) => ({ queue_id: str(v?.id), model: str(v?.model), seconds: Number(v?.seconds), created_at: Number(v?.created_at) * 1000, failed: v?.status === 'failed' })) : [null];
      if (!videos.every((v) => v?.queue_id && v.model && v.seconds > 0 && v.created_at > 0)) throw new ProviderError('upstream', { detail: '它的列表和文档写的不一样' });
      return { videos, oldest: videos.length < LIST_LIMIT ? null : Math.min(...videos.map((v) => v.created_at)) };
    },

    // poll() hands over the MP4 itself; there is no separate link to fetch.
    async download() { throw new ProviderError('upstream'); },

    /** There is nothing to call: the clip stays until it expires. false = a copy is still there. */
    async cleanup() { return false; },

    async testKey(key) {
      try {
        const j = await said(await call('/credits', { auth: true, key }));
        const left = j?.data?.remaining_usd;
        return typeof left === 'number' ? { ok: true, remaining_usd: left } : { ok: true };
      } catch (e) {
        return { ok: false, code: e.code || 'network' };
      }
    },

    clearCache() { cache = null; },
  };
}
