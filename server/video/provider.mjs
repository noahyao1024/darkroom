// The video provider interface (design §5.3 "可替换", §5.4). Two implementations: Venice, the default,
// and OpenUncensored (DARKROOM_VIDEO_PROVIDER=openuncensored). One is active at a time: new videos
// go to it. A job remembers which one it was sent to, and is polled there whatever is active now.
//
//   id, info               what the service is and what it can do (see `publicInfo`)
//   listModels({ force })  → { fetched_at, models: VideoModel[] }   filtered and sorted, cached 1 h, no key needed
//   quote({ model, duration, resolution, audio })  → number (USD), no key needed
//   submit(model, { prompt, duration, resolution, image_url, audio, aspect_ratio }) → { queue_id, download_url? }
//   poll({ queue_id, model })  → { state: 'processing', execution_ms, average_ms, percent? }
//                              | { state: 'video', body, price_usd?, expires_at? }   body: web ReadableStream of the MP4
//                              | { state: 'completed', download_url }
//   download(url)  → web ReadableStream
//   recent()  → { videos: [{ queue_id, model, seconds, created_at, failed }], oldest }   only where the service can list
//               what it made: a create without a clear answer is then looked for there instead of being left open
//   cleanup({ queue_id, model, download_url })  → removes the remote copy; false when the service keeps one
//   testKey(key)  → { ok: true, remaining_usd? } | { ok: false, code }
//
// Errors are thrown as ProviderError with a stable `code`:
//   key_invalid (401) · insufficient_balance (402) · content_rejected (422, `refunded`, `suggested_prompt`)
//   overloaded (429, `retry_after_ms`) · expired (the result is gone) · bad_request (400) · upstream (5xx)
//   network · no_key · model_unavailable · upstream_rejected (their upstream refused the request)
//   generation_failed (the clip ended as failed, nothing charged) · submit_unknown (no answer to a create)
//
// VideoModel: { id, name, privacy: 'private'|'anonymized'|'relayed', model_type: 'image-to-video'|'text-to-video',
//   durations[], resolutions[], aspect_ratios[], audio, audio_configurable, prompt_character_limit,
//   min_short_side, default_duration, default_resolution, quote5 }

import { createVenice, VENICE } from './venice.mjs';
import { createOpenUncensored, OPENUNCENSORED } from './openuncensored.mjs';

export { ProviderError } from './error.mjs';

export const PROVIDER_IDS = [VENICE.id, OPENUNCENSORED.id];

/** The facts the pages need. Not where the key is kept. */
export function publicInfo(info) {
  const { id, name, key_prefix, text_to_video, remote_delete, retention_days, charge } = info;
  return { id, name, key_prefix, text_to_video, remote_delete, retention_days, charge };
}

/** Venice alone, as before there was a choice. */
export function createProvider(opts) {
  return createVenice(opts);
}

/**
 * opts: { active: 'venice'|'openuncensored', venice: { baseUrl, getKey }, openuncensored: { baseUrl, getKey } }
 * Each service only ever gets its own key.
 */
export function createProviders({ active = VENICE.id, venice, openuncensored }) {
  const all = { [VENICE.id]: createVenice(venice), [OPENUNCENSORED.id]: createOpenUncensored(openuncensored) };
  if (!all[active]) throw new Error(`unknown video provider: ${active}`);
  return {
    active: all[active],
    list: Object.values(all),
    /** The one a job was sent to. Jobs from before there was a choice carry no name: they are Venice's. */
    of: (id) => all[id || VENICE.id] || null,
  };
}
