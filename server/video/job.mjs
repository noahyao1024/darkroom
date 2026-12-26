// The cloud lane's `video` job: submit → poll every 5 s → download → save → delete remote (design §4, §5.3, §5.4).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { JobError } from '../queue.mjs';
import { isMp4, jpegDataUrl, makeVideoThumb, mediaFile, mp4Size, mp4Whole, thumbPath } from '../media.mjs';
import { log } from '../log.mjs';
import { newId, now, sleep } from '../util.mjs';


/** Poll limit: max(10 minutes, 4 × average_execution_time) (design §5.3). */
export const pollLimitMs = (averageMs, minMs = 10 * 60_000) => Math.max(minMs, 4 * (Number(averageMs) || 0));

export const durationSeconds = (d) => Number(String(d).replace(/s$/, '')) || null;

// A provider that says when to come back is believed, up to this long.
const RETRY_AFTER_CAP_MS = 60_000;
const DAY = 24 * 3600_000;

/**
 * deps: { store, provider, cfg, onAsset(asset), providerOf?, activeId? }
 * `provider` takes every job. With `providerOf(name)` instead, each job goes to the provider it was
 * submitted to (`params.provider`), so a video already paid for is collected where it was made
 * even after the active provider changes (design §5.4). `activeId` names the one provider that takes
 * new submissions.
 */
export function videoHandler({ store, provider: only, providerOf, activeId, cfg, onAsset = () => {} }) {
  // A provider's own code, or "network" for anything else it threw (a DOMException's `code` is a number).
  const toJobError = (e, extra = {}) => new JobError(typeof e?.code === 'string' && e.code ? e.code : 'network', extra);
  const providerFor = (job) => {
    const provider = providerOf ? providerOf(job.params?.provider) : only;
    if (!provider) throw new JobError('provider_unavailable');
    return provider;
  };

  async function submit(ctx, provider) {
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
        // `refunded` starts over: this may be a new submission after a clip that failed for free.
        ctx.update({
          remote_id: r.queue_id, refunded: 0,
          progress: { ...ctx.job.progress, phase: 'processing', download_url: r.download_url, submitted_at: now(), poll_started: now(), ...(model.typical_wait_ms ? { average_ms: model.typical_wait_ms } : {}) },
        });
        log('video_submitted', { job: ctx.job.id });
        return;
      } catch (e) {
        if (e.code === 'overloaded' && attempt < backoff.length) {
          const wait = Math.max(backoff[attempt], Math.min(Number(e.retry_after_ms) || 0, RETRY_AFTER_CAP_MS));
          ctx.progress({ phase: 'submitting', retry_in_ms: wait });
          await sleep(wait, ctx.signal);
          continue;
        }
        if (e.code === 'content_rejected') {
          throw toJobError(e, { refunded: e.refunded ? 1 : 0, progress: { ...ctx.job.progress, phase: 'failed', suggested_prompt: e.suggested_prompt || null, detail: e.detail || null } });
        }
        throw toJobError(e, { progress: { ...ctx.job.progress, phase: 'failed', detail: e.detail || null } });
      }
    }
  }

  async function save(ctx, provider, { body, cost_usd, remote_expires_at }) {
    const p = ctx.job.params;
    const assetId = newId();
    const file = mediaFile(cfg.mediaDir, assetId, 'mp4');
    const part = `${file}.part`;
    ctx.progress({ phase: 'saving' });
    try {
      await pipeline(Readable.fromWeb(body), fs.createWriteStream(part, { mode: 0o600 }));
    } catch (e) {
      // It broke off part-way (the connection, or this disk). Nothing half-written is kept, and the clip
      // is still where it was made: 「再查一次」 fetches it again and costs nothing more.
      await fsp.rm(part, { force: true }).catch(() => {});
      // One word on how: the system's code (ECONNRESET, ENOSPC…) or the error's name. Not a legacy numeric code.
      const how = [e?.cause?.code, e?.code, e?.name].find((x) => typeof x === 'string' && x)?.replace(/[^\w.-]/g, '').slice(0, 40);
      throw new JobError('download_failed', { progress: { ...ctx.job.progress, phase: 'failed', detail: how || null } });
    }
    const buf = await fsp.readFile(part);
    // A transfer can end early and still call itself complete. The file says so itself: nothing at all,
    // or an MP4 whose boxes run past its end. That is not kept either, and above all not taken as the
    // reason to delete the whole one that is still with the provider.
    if (!buf.length || (isMp4(buf) && !mp4Whole(buf))) {
      await fsp.rm(part, { force: true }).catch(() => {});
      throw new JobError('download_failed', { progress: { ...ctx.job.progress, phase: 'failed', detail: '文件不完整' } });
    }
    await fsp.rename(part, file);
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
      prompt: p.prompt, parent_asset_id: p.asset_id || null, cost_usd,
      params: {
        provider: provider.id || 'venice', model: p.model, model_name: p.model_name, privacy: p.privacy, duration: p.duration,
        resolution: p.resolution, audio: p.audio ?? null, aspect_ratio: p.aspect_ratio || null,
        elapsed_ms: now() - (progress.submitted_at || ctx.job.started_at), average_ms: progress.average_ms || null,
        // Set when the provider keeps its own copy: until when (design §5.4).
        ...(remote_expires_at ? { remote_expires_at } : {}),
      },
    });
    if (needsQuickLook) {
      makeVideoThumb(file, thumb).then(() => onAsset(store.getAsset(assetId), { updated: true })).catch(() => {});
    }
    return asset;
  }

  return {
    async run(ctx) {
      const provider = providerFor(ctx.job);
      if (!ctx.job.remote_id) {
        // Collecting goes where the clip is; creating only goes to the active provider. A job that was
        // still waiting (or is retried) after the provider changed is not sent to the old one, and not
        // to the new one either: its model, its price and what the page said belonged to the other.
        if (activeId && provider.id !== activeId) throw new JobError('provider_changed');
        await submit(ctx, provider);
      }
      const { model } = ctx.job.params;
      const queue_id = ctx.job.remote_id;
      // What an earlier failure said is no longer about this attempt.
      if (!ctx.job.progress.poll_started) ctx.progress({ phase: 'processing', poll_started: now(), detail: null });

      let body = null;
      let note = null; // why it is still waiting, when the answers were not the usual "in progress"
      let charged = null; // what the provider says this clip cost, when it says
      let expires = null; // until when the provider keeps its copy, when it says
      for (;;) {
        await sleep(cfg.venicePollMs, ctx.signal);
        let r;
        try {
          r = await provider.poll({ queue_id, model });
        } catch (e) {
          if (['overloaded', 'network', 'upstream'].includes(e.code)) { r = null; note = e.detail || note; } // try again next round
          else if (e.code === 'content_rejected') {
            throw toJobError(e, { refunded: e.refunded ? 1 : 0, progress: { ...ctx.job.progress, phase: 'failed', suggested_prompt: e.suggested_prompt || null, detail: e.detail || null } });
          } else if (e.code === 'generation_failed') {
            // The clip ended as failed and cost nothing. Its id is of no more use: 「重试」 submits a new one.
            throw toJobError(e, { remote_id: null, progress: { ...ctx.job.progress, phase: 'failed', detail: e.detail || null } });
          } else throw toJobError(e, { progress: { ...ctx.job.progress, phase: 'failed', detail: e.detail || null } });
        }
        if (r?.state === 'video') {
          body = r.body;
          if (typeof r.price_usd === 'number') charged = r.price_usd;
          if (typeof r.expires_at === 'number') expires = r.expires_at;
          break;
        }
        if (r?.state === 'completed') {
          const url = r.download_url || ctx.job.progress.download_url;
          if (!url) throw new JobError('upstream');
          body = await provider.download(url).catch((e) => { throw toJobError(e); });
          ctx.progress({ download_url: url });
          break;
        }
        if (r?.state === 'processing') {
          note = r.note || null;
          ctx.progress({
            phase: 'processing', execution_ms: r.execution_ms, average_ms: r.average_ms ?? ctx.job.progress.average_ms ?? null, at: now(),
            ...(typeof r.percent === 'number' ? { percent: r.percent } : {}),
          });
        }
        if (now() - ctx.job.progress.poll_started > pollLimitMs(ctx.job.progress.average_ms, cfg.videoMinWaitMs)) {
          // Keep the queue_id: the money is spent and "再查一次" polls again.
          throw new JobError('timeout', { progress: { ...ctx.job.progress, phase: 'failed', detail: note } });
        }
      }

      // The estimate gives way to the charge when the provider reports one: 「本月已用」 counts quote_usd.
      if (charged !== null && charged !== ctx.job.quote_usd) ctx.update({ quote_usd: charged });
      const keeps = provider.info?.remote_delete === false;
      if (keeps && expires === null && provider.info.retention_days) expires = now() + provider.info.retention_days * DAY;
      const asset = await save(ctx, provider, { body, cost_usd: ctx.job.refunded ? null : ctx.job.quote_usd, remote_expires_at: keeps ? expires : null });
      let removed = false;
      try {
        removed = (await provider.cleanup({ queue_id, model, download_url: ctx.job.progress.download_url })) !== false;
      } catch (e) {
        log('video_cleanup_failed', { job: ctx.job.id, code: e.code || 'error' });
      }
      onAsset(asset);
      return { asset_id: asset.id, progress: { ...ctx.job.progress, phase: 'done', remote_deleted: removed, ...(keeps && expires ? { remote_expires_at: expires } : {}) } };
    },

    // A rejection stays rejected (no rewording, no resubmitting), an expired clip is gone, and a job
    // made for a provider that is no longer the active one is made again from the page.
    // Everything else: with a queue_id poll again, without one submit again.
    canRetry(job) {
      return !['content_rejected', 'upstream_rejected', 'expired', 'provider_changed'].includes(job.error_code);
    },
  };
}
