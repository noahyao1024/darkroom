// Live state from the SSE stream, plus the derived numbers every view shows (design §3.1, §4).
import { clock, leftText } from './util.js';

export const S = {
  state: null,
  settings: {},
  jobs: new Map(),
  skew: 0,
  connected: false,
};

const subs = new Map();
export function on(type, fn) {
  if (!subs.has(type)) subs.set(type, new Set());
  subs.get(type).add(fn);
  return () => subs.get(type).delete(fn);
}
export function fire(type, data) {
  for (const fn of subs.get(type) || []) {
    try { fn(data); } catch (e) { console.error(e); }
  }
}

export const now = () => Date.now() + S.skew;
const TEXT = new Set(['chat', 'draft']);
const TEXT_EST = 20000;

export function upsertJob(j) {
  S.jobs.set(j.id, j);
}

export const jobs = () => [...S.jobs.values()];
export const active = () => jobs().filter((j) => j.status === 'queued' || j.status === 'running');
export const recent = (n = 20) => jobs().filter((j) => ['done', 'failed', 'cancelled'].includes(j.status))
  .sort((a, b) => (b.finished_at || 0) - (a.finished_at || 0)).slice(0, n);
export const localRunning = () => active().find((j) => j.lane === 'local' && j.status === 'running') || null;
export const cloudRunning = () => active().filter((j) => j.lane === 'cloud' && j.status === 'running');

/** Queued local jobs in the order they will run: text first, then images (design §4). */
export function localQueue() {
  const q = active().filter((j) => j.lane === 'local' && j.status === 'queued').sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
  return [...q.filter((j) => TEXT.has(j.kind)), ...q.filter((j) => !TEXT.has(j.kind))];
}

const LEAD_MS = 15000; // unloading and loading before the first step, as the server's own table has it

/**
 * ms until a picture is finished. Two numbers to go by: the usual total for this size, counted from
 * the start; and mflux's own estimate for the steps it has left, plus what comes after the last one
 * (`tail_ms`: decoding, saving, the way back from the model machine). Neither goes below what the
 * steps not yet begun will take: a slow step holds the number there instead of running it down to 0.
 */
export function imageRemaining(job, t = now()) {
  const p = job.progress || {};
  const est = p.est_ms || job.params?.est_ms || 180000;
  // Not started, here or on the model machine: nothing to count down yet.
  if (job.status === 'queued' || p.phase === 'remote_queued') return est;
  const tail = p.tail_ms || 0;
  const steps = p.total || job.params?.steps || 9;
  const step = p.phase === 'generating' ? p.step || 0 : 0;
  const started = job.started_at || t;
  const perStep = (est - LEAD_MS - tail) / steps;
  const usual = Math.max(0, est - (t - started), (steps - step - 1) * perStep + tail);
  if (!step || p.remaining_ms === null || p.remaining_ms === undefined) return usual;
  const left = steps - step;
  const at = p.at || t;
  const since = Math.max(0, t - at);
  if (left <= 0) return Math.max(0, tail - since);
  const byMflux = Math.max(p.remaining_ms - since, (p.remaining_ms * (left - 1)) / left) + tail;
  // After one step mflux has only its slowest step to go by, and comes out some 10 s long. If that step
  // arrived when the usual total says it should, the total is the better number until the next one.
  const onTime = est - (at - started) >= left * perStep + tail;
  return step === 1 && onTime ? usual : byMflux;
}

export function imageFraction(job, t = now()) {
  const p = job.progress || {};
  if (p.phase === 'generating' && p.total) {
    // Between tqdm redraws, creep towards the next step so the ring keeps moving.
    const perStep = p.remaining_ms && p.total > p.step ? p.remaining_ms / (p.total - p.step) : 0;
    const extra = perStep ? Math.min(0.95, (t - p.at) / perStep) : 0;
    return Math.min(1, (p.step + extra) / p.total);
  }
  return 0;
}

export function runningRemaining(job) {
  if (!job) return 0;
  if (job.kind === 'image') return imageRemaining(job);
  return 15000;
}

/** ms until each queued local job starts. */
export function queueEtas() {
  const etas = new Map();
  let t = runningRemaining(localRunning());
  for (const j of localQueue()) {
    etas.set(j.id, t);
    t += j.kind === 'image' ? (j.params?.est_ms || 180000) : TEXT_EST;
  }
  return etas;
}

/** "马上开始" / "约 45 秒后开始" / "约 3 分钟后开始" */
export function startsIn(ms) {
  if (ms < 20000) return '马上开始';
  if (ms < 90000) return `约 ${Math.round(ms / 5000) * 5} 秒后开始`;
  return `约 ${Math.round(ms / 60000)} 分钟后开始`;
}

export const videoElapsed = (job) => now() - (job.progress?.submitted_at || job.started_at || now());

/** Remote model mode (design §14.3): where text and pictures run, and whether it answers. */
export const isRemote = () => !!S.state?.local?.remote;
/** Signed in by Cloudflare Access: no password, no lock, 「退出」 instead (design §14.8). */
export const accessMode = () => S.state?.auth?.mode === 'cloudflare-access';
export const localWord = () => (isRemote() ? '模型机' : '本机');
export function remoteInfo() {
  const l = S.state?.local;
  if (!l?.remote) return null;
  if (l.text_online && l.image_online) return { text: '模型机 在线', online: true };
  if (l.text_online || l.image_online) return { text: `模型机 在线 · ${l.text_online ? '图片' : '文字'}不可用`, online: true };
  return { text: '模型机 离线', online: false };
}

/** The status pill: first matching row of design §3.1. */
export function statusInfo() {
  const lr = localRunning();
  if (lr?.kind === 'image') {
    const p = lr.progress || {};
    if (p.phase === 'generating') return { text: `出图 ${p.step}/${p.total} · ${leftText(imageRemaining(lr))}`, dot: 'local' };
    if (p.phase === 'remote_queued') return { text: '排队中（模型机忙）', dot: 'local' };
    return { text: '正在加载图片模型…', dot: 'local' };
  }
  if (lr && TEXT.has(lr.kind)) {
    if (lr.progress?.phase === 'loading') return { text: '正在加载文字模型…', dot: 'local' };
    return { text: '回复中', dot: 'local' };
  }
  const vids = cloudRunning();
  if (vids.length) {
    const oldest = Math.max(...vids.map(videoElapsed));
    return { text: `视频生成中 · ${clock(oldest)}`, dot: 'cloud' };
  }
  if (S.state?.local?.text_loaded) return { text: '文字模型已加载', dot: 'local' };
  // 发布 (design §13.3): a white dot, because green and amber only say where something runs.
  if (S.state?.posts?.due) return { text: `有 ${S.state.posts.due} 条该发了`, dot: 'post', view: 'publish' };
  const r = remoteInfo();
  if (r) return { text: r.text, dot: r.online ? 'local' : 'idle' };
  return { text: '空闲', dot: 'idle' };
}

export const textModelName = () => S.state?.local?.text_model_name || 'Rocinante-X 12B';
export const keySet = () => !!S.state?.cloud?.configured;
export const spend = () => ({ spent: S.state?.cloud?.spent_month ?? 0, budget: S.state?.cloud?.budget ?? 20 });
