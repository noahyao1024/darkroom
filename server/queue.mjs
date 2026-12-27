// Two independent job queues, persisted in SQLite (design §4).
//   local  concurrency 1: chat, draft, image. Text before not-yet-started images, no preemption.
//   cloud  concurrency 2: video.
// Status: queued → running → done | failed | cancelled. Everything survives a restart.
import { log } from './log.mjs';
import { now } from './util.mjs';

export const LANES = { local: 1, cloud: 2 };
const TEXT_KINDS = new Set(['chat', 'draft']);

export class JobError extends Error {
  constructor(code, extra = {}) {
    super(code);
    this.code = code;
    this.extra = extra;
  }
}

// Earliest queued text job if there is one, otherwise the earliest image (design §4).
export function pickLocal(queued) {
  const byAge = [...queued].sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
  return byAge.find((j) => TEXT_KINDS.has(j.kind)) || byAge[0] || null;
}

export class Queues {
  /**
   * @param {object} o
   * @param {import('./db.mjs').Store} o.store
   * @param {Record<string, {run: Function, recover?: Function, onCancelQueued?: Function, canRetry?: Function, resetForRetry?: Function}>} o.handlers
   * @param {(job) => void} o.onJob   called with the fresh row after every change
   */
  constructor({ store, handlers, onJob = () => {} }) {
    this.store = store;
    this.handlers = handlers;
    this.onJob = onJob;
    this.running = new Map(); // id → { controller, promise, lane }
    this.stopping = false;
    this.pumpScheduled = false;
  }

  /** Put state left by a previous process back into a runnable shape. */
  recover() {
    for (const job of this.store.jobsByStatus('local', ['running'])) {
      try { this.handlers[job.kind]?.recover?.(job); } catch (e) { log('recover_error', { job: job.id, code: e.code || 'error' }); }
      this.store.updateJob(job.id, { status: 'queued', started_at: null, progress: {} });
      log('job_requeued', { job: job.id, kind: job.kind, lane: 'local' });
    }
    for (const job of this.store.jobsByStatus('cloud', ['running'])) {
      if (job.remote_id) {
        // Already paid for: resume polling.
        this.store.updateJob(job.id, { status: 'queued' });
        log('job_resumed', { job: job.id, kind: job.kind, lane: 'cloud' });
      } else if (['submitting', 'checking'].includes(job.progress?.phase)) {
        // The submit request may or may not have reached the provider. Never resubmit blindly.
        this.store.updateJob(job.id, { status: 'failed', error_code: 'submit_unknown', finished_at: now() });
        log('job_failed', { job: job.id, kind: job.kind, code: 'submit_unknown' });
      } else {
        this.store.updateJob(job.id, { status: 'queued', started_at: null, progress: {} });
      }
    }
  }

  start() {
    this.stopping = false;
    this.kick();
  }

  async stop(timeoutMs = 8000) {
    this.stopping = true;
    for (const r of this.running.values()) r.controller.abort('shutdown');
    const all = Promise.allSettled([...this.running.values()].map((r) => r.promise));
    let timer;
    await Promise.race([all, new Promise((res) => { timer = setTimeout(res, timeoutMs); })]);
    clearTimeout(timer);
  }

  enqueue({ lane, kind, params, message_id, asset_id, quote_usd }) {
    const job = this.store.createJob({ lane, kind, params, message_id, asset_id, quote_usd });
    log('job_queued', { job: job.id, kind, lane });
    this.onJob(job);
    this.kick();
    return job;
  }

  kick() {
    if (this.pumpScheduled || this.stopping) return;
    this.pumpScheduled = true;
    queueMicrotask(() => { this.pumpScheduled = false; this.pump(); });
  }

  runningIn(lane) {
    let n = 0;
    for (const r of this.running.values()) if (r.lane === lane) n++;
    return n;
  }

  pump() {
    if (this.stopping) return;
    for (const lane of Object.keys(LANES)) {
      while (this.runningIn(lane) < LANES[lane]) {
        const queued = this.store.jobsByStatus(lane, ['queued']);
        const next = lane === 'local' ? pickLocal(queued) : queued[0];
        if (!next) break;
        this.launch(next);
      }
    }
  }

  launch(job) {
    const handler = this.handlers[job.kind];
    const controller = new AbortController();
    const claimed = this.store.updateJob(job.id, { status: 'running', started_at: job.started_at || now(), error_code: null });
    this.onJob(claimed);
    log('job_started', { job: job.id, kind: job.kind, lane: job.lane });
    const ctx = {
      signal: controller.signal,
      job: claimed,
      update: (fields) => {
        const fresh = this.store.updateJob(job.id, fields);
        ctx.job = fresh;
        this.onJob(fresh);
        return fresh;
      },
      progress: (patch) => ctx.update({ progress: { ...ctx.job.progress, ...patch } }),
    };
    const promise = (async () => {
      try {
        if (!handler) throw new JobError('unknown_kind');
        const result = (await handler.run(ctx)) || {};
        if (controller.signal.aborted && controller.signal.reason === 'shutdown') return;
        const status = controller.signal.aborted ? 'cancelled' : 'done';
        ctx.update({ status, finished_at: now(), ...result });
        log(`job_${status}`, { job: job.id, kind: job.kind, ms: now() - claimed.started_at });
      } catch (err) {
        if (controller.signal.aborted && controller.signal.reason === 'shutdown') return;
        if (controller.signal.aborted) {
          ctx.update({ status: 'cancelled', finished_at: now() });
          log('job_cancelled', { job: job.id, kind: job.kind });
        } else {
          const code = err instanceof JobError ? err.code : 'internal';
          const extra = err instanceof JobError ? err.extra : {};
          ctx.update({ status: 'failed', finished_at: now(), error_code: code, ...extra });
          log('job_failed', { job: job.id, kind: job.kind, code, ms: now() - claimed.started_at });
          if (!(err instanceof JobError)) log('internal_error', { job: job.id, code: err?.code || err?.name || 'error' });
        }
      } finally {
        this.running.delete(job.id);
        this.kick();
      }
    })();
    this.running.set(job.id, { controller, promise, lane: job.lane, kind: job.kind });
  }

  /** Cancel a queued job, or abort a running local one. Running cloud jobs are already paid for. */
  cancel(id) {
    const job = this.store.getJob(id);
    if (!job) return { error: 'not_found' };
    if (job.status === 'queued') {
      if (job.lane === 'cloud' && job.remote_id) return { error: 'paid' };
      this.handlers[job.kind]?.onCancelQueued?.(job);
      const fresh = this.store.updateJob(id, { status: 'cancelled', finished_at: now() });
      log('job_cancelled', { job: id, kind: job.kind });
      this.onJob(fresh);
      return { job: fresh };
    }
    if (job.status === 'running') {
      if (job.lane === 'cloud') return { error: 'paid' };
      this.running.get(id)?.controller.abort('cancel');
      return { job };
    }
    return { error: 'finished' };
  }

  /** Re-run a failed job in place; video jobs with a queue_id only poll again ("再查一次"). */
  retry(id) {
    const job = this.store.getJob(id);
    if (!job) return { error: 'not_found' };
    if (job.status !== 'failed' && !(job.status === 'cancelled' && job.lane === 'local')) return { error: 'not_failed' };
    const handler = this.handlers[job.kind];
    if (handler?.canRetry && !handler.canRetry(job)) return { error: 'not_retryable' };
    handler?.resetForRetry?.(job);
    const fresh = this.store.updateJob(id, {
      status: 'queued', error_code: null, finished_at: null,
      started_at: job.lane === 'cloud' && job.remote_id ? job.started_at : null,
      // A paid video keeps its queue_id and polls again with a fresh deadline. One that may have been taken
      // keeps when it was sent: it can be looked for before it is sent again.
      progress: job.lane === 'cloud' && job.remote_id ? { ...job.progress, phase: 'processing', poll_started: null }
        : job.error_code === 'submit_unknown' && job.progress?.at ? { unsure_at: job.progress.at } : {},
    });
    log('job_retry', { job: id, kind: job.kind });
    this.onJob(fresh);
    this.kick();
    return { job: fresh };
  }

  /** Wait until the given job is no longer running (tests, shutdown). */
  async settled(id) {
    await this.running.get(id)?.promise;
  }
}
