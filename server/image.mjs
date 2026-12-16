// Local images: one mflux process per picture, progress from its tqdm output (design §5.2).
import fs from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { JobError } from './queue.mjs';
import { makeThumb, mediaFile, pngSize, thumbPath } from './media.mjs';
import { newId, now } from './util.mjs';
import { remoteErrorCode, sseEvents } from './remote.mjs';

export const SIZES = [
  { key: 'portrait', label: '竖', width: 832, height: 1216 },
  { key: 'square', label: '方', width: 1024, height: 1024 },
  { key: 'landscape', label: '横', width: 1216, height: 832 },
  { key: 'draft', label: '草稿', width: 512, height: 768 },
];
export const STEPS = { min: 4, max: 12, default: 9 };
const LOAD_MS = 15000;

/** Parse one tqdm line or the final INFO line from mflux. */
export function parseProgressLine(line) {
  const saved = /Image saved successfully at:\s*(.+?)\s*$/.exec(line);
  if (saved) return { saved: saved[1] };
  const m = /(\d+)\/(\d+) \[([\d:]+)(?:<([\d:?]+))?/.exec(line);
  if (!m) return null;
  return { step: Number(m[1]), total: Number(m[2]), elapsedSec: clock(m[3]), remainingSec: clock(m[4]) };
}

function clock(s) {
  if (!s || s.includes('?')) return null;
  return s.split(':').reduce((acc, p) => acc * 60 + Number(p), 0);
}

/** Feed raw stderr/stdout chunks; tqdm redraws with \r, so split on both \r and \n. */
export function progressParser(onEvent) {
  let buf = '';
  return (chunk) => {
    buf += chunk.toString('utf8');
    const parts = buf.split(/[\r\n]/);
    buf = parts.pop();
    // A redraw is complete once it ends with "]" even before the next \r arrives.
    if (/\]\s*$/.test(buf)) { parts.push(buf); buf = ''; }
    for (const p of parts) {
      const ev = parseProgressLine(p);
      if (ev) onEvent(ev);
    }
  };
}

const timingKey = (w, h, steps) => `${w * h}x${steps}`;

/**
 * Initial table from the measurements (512×768: 75 s, others: 180 s at 9 steps; other step counts
 * scale the generation part and add 15 s of loading), then the mean of the last 5 real runs.
 */
export function estimateImageMs(store, width, height, steps = 9) {
  const recent = store?.recentImageTimings(timingKey(width, height, steps), 5) || [];
  if (recent.length) return Math.round(recent.reduce((a, b) => a + b, 0) / recent.length);
  const base = width === 512 && height === 768 ? 75000 : 180000;
  if (steps === 9) return base;
  return Math.round(((base - LOAD_MS) * steps) / 9 + LOAD_MS);
}

const tailKey = (w, h) => `${w * h}:tail`;

/**
 * mflux's own "time left" ends at the last step; decoding and saving the picture come after it.
 * To begin with 3.9 s plus 4.1 s per megapixel (measured: 8.0 s at 832×1216, 5.5 s at 512×768), then
 * the mean of the last 5 measured for this size.
 */
export function estimateTailMs(store, width, height) {
  const recent = store?.recentImageTimings(tailKey(width, height), 5) || [];
  if (recent.length) return Math.round(recent.reduce((a, b) => a + b, 0) / recent.length);
  return Math.round(3900 + width * height * 0.0041);
}

export function mfluxArgs({ model, baseModel = 'z-image-turbo', prompt, width, height, steps, seed, output }) {
  return [
    '--model', model, '--base-model', baseModel,
    '--steps', String(steps), '--width', String(width), '--height', String(height),
    '--seed', String(seed), '--no-exif',
    '--prompt', prompt, '--output', output,
  ];
}

export function isMflux(pid) {
  try {
    return /mflux/.test(execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }));
  } catch { return false; }
}

/**
 * deps: { store, ollama, cfg, onAsset(asset) }
 */
export function imageHandler({ store, ollama, cfg, onAsset = () => {} }) {
  return {
    async run(ctx) {
      const { prompt, width, height, steps, seed, source_message_id = null, parent_asset_id = null } = ctx.job.params;
      const assetId = newId();
      const output = mediaFile(cfg.mediaDir, assetId, 'png');
      const est = estimateImageMs(store, width, height, steps);
      const tail = estimateTailMs(store, width, height);

      // Only one model fits in memory: unload the text model first (design §4).
      ctx.progress({ phase: 'unloading', est_ms: est, tail_ms: tail, at: now() });
      await ollama.unloadAll({ timeoutMs: cfg.unloadWaitMs, signal: ctx.signal });

      ctx.progress({ phase: 'loading', output, at: now() });
      const started = now();
      const child = spawn(cfg.mfluxBin, mfluxArgs({ model: cfg.mfluxModel, baseModel: cfg.mfluxBaseModel, prompt, width, height, steps, seed, output }), {
        env: { ...process.env, HF_HUB_OFFLINE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      ctx.progress({ pid: child.pid });

      let lastStepAt = null;
      const onEvent = (ev) => {
        if (ev.step === undefined) return;
        const remaining = ev.remainingSec !== null ? ev.remainingSec * 1000 : null;
        const at = now();
        if (ev.step >= ev.total) lastStepAt ??= at;
        ctx.progress({ phase: 'generating', step: ev.step, total: ev.total, remaining_ms: remaining, at });
      };
      child.stderr.on('data', progressParser(onEvent));
      child.stdout.on('data', progressParser(onEvent));

      let killTimer;
      const onAbort = () => {
        child.kill('SIGTERM');
        killTimer = setTimeout(() => child.kill('SIGKILL'), cfg.killGraceMs);
      };
      ctx.signal.addEventListener('abort', onAbort, { once: true });

      const code = await new Promise((resolve) => {
        child.on('error', () => resolve(-1));
        child.on('close', (c, sig) => resolve(sig ? `signal:${sig}` : c));
      });
      clearTimeout(killTimer);
      ctx.signal.removeEventListener('abort', onAbort);

      const ok = code === 0 && fs.existsSync(output);
      if (!ok || ctx.signal.aborted) {
        fs.rmSync(output, { force: true });
        if (ctx.signal.aborted) throw new Error('aborted');
        throw new JobError(code === -1 ? 'mflux_missing' : 'image_crashed');
      }

      const elapsed = now() - started;
      store.addImageTiming(timingKey(width, height, steps), elapsed);
      const size = pngSize(output) || { width, height };
      await makeThumb(output, thumbPath(cfg.dataDir, assetId)).catch(() => {});
      const asset = store.createAsset({
        id: assetId, kind: 'image', file: output, width: size.width, height: size.height, prompt,
        params: { steps, seed, elapsed_ms: elapsed, model: cfg.mfluxModel }, source_message_id, parent_asset_id,
      });
      onAsset(asset);
      if (lastStepAt) store.addImageTiming(tailKey(width, height), now() - lastStepAt);
      return { asset_id: asset.id, progress: { ...ctx.job.progress, phase: 'done', step: steps, total: steps, elapsed_ms: elapsed, pid: null } };
    },

    // A previous process died mid-image: stop its orphaned mflux and drop the half-written file.
    recover(job) {
      const { pid, output } = job.progress || {};
      if (pid && isMflux(pid)) { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
      if (output) fs.rmSync(output, { force: true });
    },
  };
}

// Phases the worker reports (design §14.5) → the ones the page knows. Before the first one arrives
// the picture is waiting for the model machine: 「排队中（模型机忙）」.
const REMOTE_PHASES = { queued: 'remote_queued', unloading: 'unloading', loading: 'loading', generating: 'generating' };
const WORKER_ERRORS = new Set(['unload_failed', 'image_crashed', 'mflux_missing']);

/** The worker's content check said no: carry its message to the page like a local refusal. */
const guardError = (ctx, message) => new JobError('guard', { progress: { ...ctx.job.progress, guard: message || null } });

/**
 * Remote model mode (design §14.3): POST {imageApiUrl}/images/generations with stream: true.
 * No mflux and no unloading here; cancelling aborts the request, and closing the connection is what
 * cancels the picture on the model machine.
 * deps: { store, cfg, onAsset(asset) }
 */
export function remoteImageHandler({ store, cfg, onAsset = () => {} }) {
  return {
    async run(ctx) {
      const { prompt, width, height, steps, seed, source_message_id = null, parent_asset_id = null } = ctx.job.params;
      const assetId = newId();
      const output = mediaFile(cfg.mediaDir, assetId, 'png');
      const est = estimateImageMs(store, width, height, steps);
      const tail = estimateTailMs(store, width, height);
      ctx.progress({ phase: 'remote_queued', est_ms: est, tail_ms: tail, output, at: now() });
      const started = now();

      let res;
      try {
        res = await fetch(`${cfg.imageApiUrl}/images/generations`, {
          method: 'POST',
          signal: ctx.signal,
          headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...(cfg.imageApiKey ? { Authorization: `Bearer ${cfg.imageApiKey}` } : {}) },
          body: JSON.stringify({ model: cfg.imageModel, prompt, size: `${width}x${height}`, n: 1, response_format: 'b64_json', stream: true, steps, seed }),
        });
      } catch (e) {
        if (ctx.signal.aborted) throw e;
        throw new JobError('gateway_down');
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        if (res.status === 422) {
          let body = null;
          try { body = JSON.parse(text); } catch { /* not JSON */ }
          if (body?.error?.code === 'guard') throw guardError(ctx, body.error.message);
        }
        throw new JobError(remoteErrorCode(res.status, text) || 'remote_error', { http: res.status });
      }

      let done = null;
      let lastStepAt = null;
      try {
        for await (const { event, data } of sseEvents(res.body)) {
          if (event === 'image_generation.progress') {
            const phase = REMOTE_PHASES[data?.phase] || 'remote_queued';
            const p = { phase, at: now() };
            if (phase === 'generating') Object.assign(p, { step: Number(data.step) || 0, total: Number(data.total) || steps, remaining_ms: Number.isFinite(data.remaining_ms) ? data.remaining_ms : null });
            if (phase === 'generating' && p.step >= p.total) lastStepAt ??= p.at;
            ctx.progress(p);
          } else if (event === 'image_generation.completed') {
            done = data;
            break;
          } else if (event === 'error') {
            const code = data?.error?.code;
            if (code === 'guard') throw guardError(ctx, data.error.message);
            throw new JobError(WORKER_ERRORS.has(code) ? code : 'remote_error');
          }
        }
      } catch (e) {
        if (ctx.signal.aborted || e instanceof JobError) throw e;
        throw new JobError('image_crashed'); // the connection dropped half-way
      }
      if (ctx.signal.aborted) throw new Error('aborted');
      // The stream ended without a picture: the worker or the link went away mid-image.
      if (typeof done?.b64_json !== 'string' || !done.b64_json) throw new JobError('image_crashed');

      fs.writeFileSync(output, Buffer.from(done.b64_json, 'base64'), { mode: 0o600 });
      const size = pngSize(output);
      if (!size || size.width !== width || size.height !== height) {
        fs.rmSync(output, { force: true });
        throw new JobError('remote_error');
      }
      const elapsed = Number.isFinite(done.elapsed_ms) ? done.elapsed_ms : now() - started;
      store.addImageTiming(timingKey(width, height, steps), elapsed);
      await makeThumb(output, thumbPath(cfg.dataDir, assetId)).catch(() => {});
      const asset = store.createAsset({
        id: assetId, kind: 'image', file: output, width, height, prompt,
        params: { steps, seed, elapsed_ms: elapsed, model: cfg.imageModel }, source_message_id, parent_asset_id,
      });
      onAsset(asset);
      // Here the tail also covers the picture's way back from the model machine.
      if (lastStepAt) store.addImageTiming(tailKey(width, height), now() - lastStepAt);
      return { asset_id: asset.id, progress: { ...ctx.job.progress, phase: 'done', step: steps, total: steps, elapsed_ms: elapsed } };
    },

    // The process died mid-picture: its connection closed with it, so only the half-written file is left.
    recover(job) {
      const { output } = job.progress || {};
      if (output) fs.rmSync(output, { force: true });
    },
  };
}
