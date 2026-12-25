// Venice video API (design §5.3). Catalog and quote need no key; queue/retrieve/complete do.
import { ProviderError } from './error.mjs';

export const VENICE = {
  id: 'venice',
  name: 'Venice',
  secret: 'venice_key',
  key_prefix: null,
  text_to_video: true,
  // The remote copy is deleted once the file is on disk.
  remote_delete: true,
  retention_days: null,
  // Charged when the job is queued; a rejection is refunded.
  charge: 'on_submit',
  defaults: { video_model: 'minimax-h3-max-turbo-image-to-video', video_model_t2v: 'minimax-h3-max-turbo-text-to-video', video_duration: '5s', video_resolution: '768P' },
};

const HOUR = 3600_000;
const EXCLUDE = /reference-to-video|multi-angle/;
const PREFERRED_RES = ['768P', '720p', '720P', '768p'];

const resValue = (r) => (/^(\d+)/.test(r) ? Number(/^(\d+)/.exec(r)[1]) : /(\d+)k/i.test(r) ? Number(/(\d+)k/i.exec(r)[1]) * 1000 : 0);

/** The catalog filter from design §5.3. */
export function isSelectable(m) {
  const spec = m?.model_spec || {};
  return Array.isArray(spec.model_sets) && spec.model_sets.includes('uncensored')
    && ['image-to-video', 'text-to-video'].includes(spec.constraints?.model_type)
    && spec.offline === false
    && !EXCLUDE.test(m.id);
}

export function normalizeModel(m) {
  const c = m.model_spec.constraints || {};
  const resolutions = [...(c.resolutions || [])].sort((a, b) => resValue(a) - resValue(b));
  const durations = c.durations || [];
  return {
    id: m.id,
    name: m.model_spec.name || m.id,
    privacy: m.model_spec.privacy === 'private' ? 'private' : 'anonymized',
    model_type: c.model_type,
    durations,
    resolutions,
    aspect_ratios: c.aspect_ratios || [],
    audio: !!c.audio,
    audio_configurable: !!c.audio_configurable,
    prompt_character_limit: c.prompt_character_limit || null,
    min_short_side: c.reference_image_min_short_side_pixels || null,
    default_duration: durations.includes('5s') ? '5s' : durations[0] || null,
    default_resolution: PREFERRED_RES.find((r) => resolutions.includes(r)) || resolutions[0] || null,
    quote5: null,
  };
}

/** private first, then by 5-second quote, cheapest first. */
export function sortModels(models) {
  return [...models].sort((a, b) => (a.privacy === b.privacy ? 0 : a.privacy === 'private' ? -1 : 1)
    || (a.quote5 ?? Infinity) - (b.quote5 ?? Infinity) || a.id.localeCompare(b.id));
}

/** Only the fields the model accepts: the API answers 400 to unknown ones (design §5.3). */
export function submitBody(model, { prompt, duration, resolution, image_url, audio, aspect_ratio }) {
  const body = { model: model.id, prompt, duration };
  if (model.resolutions.length && resolution) body.resolution = resolution;
  if (model.model_type === 'image-to-video') body.image_url = image_url;
  if (model.model_type === 'text-to-video' && model.aspect_ratios.length && aspect_ratio) body.aspect_ratio = aspect_ratio;
  if (model.audio_configurable && typeof audio === 'boolean') body.audio = audio;
  return body;
}

async function readError(res) {
  let body = {};
  try { body = await res.json(); } catch { /* not json */ }
  const pick = (k) => body?.[k] ?? body?.details?.[k];
  return { message: typeof body?.error === 'string' ? body.error : '', refunded: !!pick('credits_refunded'), suggested_prompt: pick('suggested_prompt') || null };
}

function errorFor(status, info, phase) {
  if (status === 401) return new ProviderError('key_invalid', { status });
  if (status === 402) return new ProviderError('insufficient_balance', { status });
  if (status === 422) return new ProviderError('content_rejected', { status, refunded: info.refunded, suggested_prompt: info.suggested_prompt });
  if (status === 429) return new ProviderError('overloaded', { status });
  if (status === 404 && phase === 'retrieve') return new ProviderError('expired', { status });
  if (status >= 400 && status < 500) return new ProviderError('bad_request', { status, detail: info.message.slice(0, 300) });
  return new ProviderError('upstream', { status });
}

/**
 * opts: { baseUrl, getKey: () => string|null, fetch? }
 */
export function createVenice({ baseUrl, getKey, fetch: fetchImpl = globalThis.fetch }) {
  let cache = null;
  let inflight = null;

  async function call(path, { method = 'GET', body, auth = false, key, phase } = {}) {
    const headers = {};
    if (body) headers['Content-Type'] = 'application/json';
    if (auth) {
      const k = key ?? getKey();
      if (!k) throw new ProviderError('no_key');
      headers.Authorization = `Bearer ${k}`;
    }
    let res;
    try {
      res = await fetchImpl(baseUrl + path, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(phase === 'retrieve' ? 300_000 : 60_000) });
    } catch {
      throw new ProviderError('network');
    }
    if (!res.ok) throw errorFor(res.status, await readError(res), phase);
    return res;
  }

  async function quote({ model, duration, resolution, audio }) {
    const body = { model, duration };
    if (resolution) body.resolution = resolution;
    if (typeof audio === 'boolean') body.audio = audio;
    const res = await call('/video/quote', { method: 'POST', body });
    const j = await res.json();
    if (typeof j.quote !== 'number') throw new ProviderError('upstream');
    return j.quote;
  }

  async function fetchModels() {
    const res = await call('/models?type=video');
    const raw = (await res.json()).data || [];
    const models = raw.filter(isSelectable).map(normalizeModel);
    // 5-second quotes for the list and its sort order; a few at a time.
    let i = 0;
    const worker = async () => {
      while (i < models.length) {
        const m = models[i++];
        try { m.quote5 = await quote({ model: m.id, duration: m.default_duration, resolution: m.default_resolution }); } catch { m.quote5 = null; }
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    return { fetched_at: Date.now(), models: sortModels(models) };
  }

  return {
    id: VENICE.id,
    info: VENICE,

    async listModels({ force = false } = {}) {
      if (!force && cache && Date.now() - cache.fetched_at < HOUR) return cache;
      inflight ||= fetchModels().then((c) => { cache = c; return c; }).finally(() => { inflight = null; });
      try { return await inflight; } catch (e) { if (cache) return cache; throw e; }
    },

    quote,

    async submit(model, params) {
      const res = await call('/video/queue', { method: 'POST', body: submitBody(model, params), auth: true, phase: 'submit' });
      const j = await res.json();
      if (!j.queue_id) throw new ProviderError('upstream');
      return { queue_id: j.queue_id, download_url: j.download_url || null };
    },

    async poll({ queue_id, model }) {
      const res = await call('/video/retrieve', {
        method: 'POST', auth: true, phase: 'retrieve',
        // The file is removed by cleanup() only after it is safely on disk (see README, deviations).
        body: { queue_id, model, delete_media_on_completion: false },
      });
      const type = res.headers.get('content-type') || '';
      if (type.includes('video/')) return { state: 'video', body: res.body };
      const j = await res.json();
      if (j.status === 'COMPLETED') return { state: 'completed', download_url: j.download_url || null };
      return { state: 'processing', execution_ms: j.execution_duration ?? null, average_ms: j.average_execution_time ?? null };
    },

    async download(url) {
      let res;
      try { res = await fetchImpl(url, { signal: AbortSignal.timeout(300_000) }); } catch { throw new ProviderError('network'); }
      if (!res.ok) throw errorFor(res.status, {}, 'retrieve');
      return res.body;
    },

    async cleanup({ queue_id, model, download_url }) {
      if (download_url) {
        const res = await fetchImpl(download_url, { method: 'DELETE', signal: AbortSignal.timeout(30_000) }).catch(() => null);
        if (res?.ok) return;
      }
      await call('/video/complete', { method: 'POST', body: { queue_id, model }, auth: true });
    },

    async testKey(key) {
      try {
        await call('/api_keys/rate_limits', { auth: true, key });
        return { ok: true };
      } catch (e) {
        return { ok: false, code: e.code || 'network' };
      }
    },

    clearCache() { cache = null; },
  };
}
