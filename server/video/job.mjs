// The cloud lane's `video` job: submit → poll every 5 s → download → save → delete remote (design §4, §5.3).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { JobError } from '../queue.mjs';
import { jpegDataUrl, makeVideoThumb, mediaFile, mp4Size, thumbPath } from '../media.mjs';
import { log } from '../log.mjs';
import { newId, now, sleep } from '../util.mjs';


/** Poll limit: max(10 minutes, 4 × average_execution_time) (design §5.3). */
export const pollLimitMs = (averageMs, minMs = 10 * 60_000) => Math.max(minMs, 4 * (Number(averageMs) || 0));

export const durationSeconds = (d) => Number(String(d).replace(/s$/, '')) || null;

/**
 * deps: { store, provider, cfg, onAsset(asset) }
 */
export function videoHandler({ store, provider, cfg, onAsset = () => {} }) {
  const toJobError = (e, extra = {}) => new JobError(e.code || 'network', extra);

  async function submit(ctx) {
    const p = ctx.job.params;
    const { models } = await provider.listModels().catch(() => ({ models: [] }));
    const model = models.find((m) => m.id === p.model) || p.model_snapshot;
    if (!model) throw new JobError('model_unavailable');
    let image_url;
    if (model.model_type === 'image-to-video') {
      const frame = p.asset_id ? store.getAsset(p.asset_id) : null;
      if (!frame || !fs.existsSync(frame.file)) throw new JobError('frame_missing');
      image_url = await jpegDataUrl(frame.file, path.join(cfg.dataDir, 'tmp'));
    }
    ctx.progress({ phase: 'submitting', at: now() });
    const backoff = cfg.veniceBackoffMs;
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await provider.submit(model, { prompt: p.prompt, duration: p.duration, resolution: p.resolution, image_url, audio: p.audio, aspect_ratio: p.aspect_ratio });
        // Money is spent from here on. Recording the queue_id comes before anything else.
        ctx.update({ remote_id: r.queue_id, progress: { ...ctx.job.progress, phase: 'processing', download_url: r.download_url, submitted_at: now(), poll_started: now() } });
        log('video_submitted', { job: ctx.job.id });
        return;
      } catch (e) {
        if (e.code === 'overloaded' && attempt < backoff.length) {
          ctx.progress({ phase: 'submitting', retry_in_ms: backoff[attempt] });
          await sleep(backoff[attempt], ctx.signal);
          continue;
        }
        if (e.code === 'content_rejected') {
          throw toJobError(e, { refunded: e.refunded ? 1 : 0, progress: { ...ctx.job.progress, phase: 'failed', suggested_prompt: e.suggested_prompt || null } });
        }
        throw toJobError(e, { progress: { ...ctx.job.progress, phase: 'failed', detail: e.detail || null } });
      }
    }
  }

  async function save(ctx, body) {
    const p = ctx.job.params;
    const assetId = newId();
    const file = mediaFile(cfg.mediaDir, assetId, 'mp4');
    const part = `${file}.part`;
    ctx.progress({ phase: 'saving' });
    await pipeline(Readable.fromWeb(body), fs.createWriteStream(part, { mode: 0o600 }));
    await fsp.rename(part, file);
    const buf = await fsp.readFile(file);
    const frame = p.asset_id ? store.getAsset(p.asset_id) : null;
    const size = mp4Size(buf) || (frame ? { width: frame.width, height: frame.height } : {});
    // Cover: the first frame's thumbnail; for text-to-video, Quick Look in the background.
    const thumb = thumbPath(cfg.dataDir, assetId);
    const frameThumb = frame ? thumbPath(cfg.dataDir, frame.id) : null;
    let needsQuickLook = false;
    if (frameThumb && fs.existsSync(frameThumb)) await fsp.copyFile(frameThumb, thumb).catch(() => {});
    else needsQuickLook = true;
    const progress = ctx.job.progress;
    const asset = store.createAsset({
      id: assetId, kind: 'video', file, width: size.width, height: size.height, duration_s: durationSeconds(p.duration),
      prompt: p.prompt, parent_asset_id: p.asset_id || null, cost_usd: ctx.job.refunded ? null : ctx.job.quote_usd,
      params: {
        provider: 'venice', model: p.model, model_name: p.model_name, privacy: p.privacy, duration: p.duration,
        resolution: p.resolution, audio: p.audio ?? null, aspect_ratio: p.aspect_ratio || null,
        elapsed_ms: now() - (progress.submitted_at || ctx.job.started_at), average_ms: progress.average_ms || null,
      },
    });
    if (needsQuickLook) {
      makeVideoThumb(file, thumb).then(() => onAsset(store.getAsset(assetId), { updated: true })).catch(() => {});
    }
    return asset;
  }

  return {
    async run(ctx) {
      if (!ctx.job.remote_id) await submit(ctx);
      const { model } = ctx.job.params;
      const queue_id = ctx.job.remote_id;
      if (!ctx.job.progress.poll_started) ctx.progress({ phase: 'processing', poll_started: now() });

      let body = null;
      for (;;) {
        await sleep(cfg.venicePollMs, ctx.signal);
        let r;
        try {
          r = await provider.poll({ queue_id, model });
        } catch (e) {
          if (['overloaded', 'network', 'upstream'].includes(e.code)) r = null; // try again next round
          else if (e.code === 'content_rejected') {
            throw toJobError(e, { refunded: e.refunded ? 1 : 0, progress: { ...ctx.job.progress, phase: 'failed', suggested_prompt: e.suggested_prompt || null } });
          } else throw toJobError(e, { progress: { ...ctx.job.progress, phase: 'failed' } });
        }
        if (r?.state === 'video') { body = r.body; break; }
        if (r?.state === 'completed') {
          const url = r.download_url || ctx.job.progress.download_url;
          if (!url) throw new JobError('upstream');
          body = await provider.download(url).catch((e) => { throw toJobError(e); });
          ctx.progress({ download_url: url });
          break;
        }
        if (r?.state === 'processing') {
          ctx.progress({ phase: 'processing', execution_ms: r.execution_ms, average_ms: r.average_ms ?? ctx.job.progress.average_ms ?? null, at: now() });
        }
        if (now() - ctx.job.progress.poll_started > pollLimitMs(ctx.job.progress.average_ms, cfg.videoMinWaitMs)) {
          // Keep the queue_id: the money is spent and "再查一次" polls again.
          throw new JobError('timeout', { progress: { ...ctx.job.progress, phase: 'failed' } });
        }
      }

      const asset = await save(ctx, body);
      try {
        await provider.cleanup({ queue_id, model, download_url: ctx.job.progress.download_url });
      } catch (e) {
        log('video_cleanup_failed', { job: ctx.job.id, code: e.code || 'error' });
      }
      onAsset(asset);
      return { asset_id: asset.id, progress: { ...ctx.job.progress, phase: 'done', remote_deleted: true } };
    },

    // A rejection stays rejected (no rewording, no resubmitting), an expired clip is gone.
    // Everything else: with a queue_id poll again, without one submit again.
    canRetry(job) {
      return job.error_code !== 'content_rejected' && job.error_code !== 'expired';
    },
  };
}
