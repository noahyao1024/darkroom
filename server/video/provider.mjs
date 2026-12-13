// The video provider interface (design §5.3, "可替换"). Venice is the only implementation in v1.
//
//   listModels({ force })  → { fetched_at, models: VideoModel[] }   filtered and sorted, cached 1 h, no key needed
//   quote({ model, duration, resolution, audio })  → number (USD), no key needed
//   submit({ model, prompt, duration, resolution, image_url, audio, aspect_ratio }) → { queue_id, download_url? }
//   poll({ queue_id, model })  → { state: 'processing', execution_ms, average_ms }
//                              | { state: 'video', body }            body: web ReadableStream of the MP4
//                              | { state: 'completed', download_url }
//   download(url)  → web ReadableStream
//   cleanup({ queue_id, model, download_url })  → removes the remote copy
//   testKey(key)  → { ok: true } | { ok: false, code }
//
// Errors are thrown as ProviderError with a stable `code`:
//   key_invalid (401) · insufficient_balance (402) · content_rejected (422, `refunded`, `suggested_prompt`)
//   overloaded (429) · expired (404 on retrieve) · bad_request (400) · upstream (5xx) · network · no_key
//
// VideoModel: { id, name, privacy: 'private'|'anonymized', model_type: 'image-to-video'|'text-to-video',
//   durations[], resolutions[], aspect_ratios[], audio, audio_configurable, prompt_character_limit,
//   min_short_side, default_duration, default_resolution, quote5 }

import { createVenice } from './venice.mjs';

export class ProviderError extends Error {
  constructor(code, extra = {}) {
    super(code);
    this.code = code;
    Object.assign(this, extra);
  }
}

export function createProvider(opts) {
  return createVenice(opts);
}
